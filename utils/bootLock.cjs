/* Boot-time lock: only one instance runs a given startup step at a time.

   Two instances starting together both run ensureSchema(). Its statements are
   CREATE … IF NOT EXISTS / ALTER, which are not safe to race: one instance
   fails with a unique violation on pg_type or on an index name.

   A session advisory lock would be the usual tool, but DATABASE_URL goes
   through Neon's pooler in transaction mode, where consecutive statements may
   run on different backends, so a session lock is not reliable there. This
   lock is a row in boot_locks instead:
     - acquiring = INSERT, or taking over a row whose lease has expired, in one
       atomic statement (ON CONFLICT … WHERE expires_at < now());
     - releasing = DELETE of our own row;
     - a holder that crashes frees the lock when its lease runs out.
   The lease is longer than any real schema pass, so it does not expire mid-run. */
const { randomBytes } = require("crypto");

const LEASE_S = 180; // a schema pass takes seconds; a crashed holder frees the lock after this
const WAIT_MS = 5 * 60_000; // give up waiting and run anyway (behaviour before this lock)
const POLL_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureLockTable(pool) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS boot_locks (
           name       TEXT PRIMARY KEY,
           holder     TEXT NOT NULL,
           expires_at TIMESTAMPTZ NOT NULL
         )`
      );
      return;
    } catch (e) {
      // Two instances creating the table in the same instant can both fail
      // (unique violation on pg_type, or duplicate relation). If the table is
      // there now, the race is over: carry on whatever the error code was.
      const exists = await pool
        .query(`SELECT to_regclass('boot_locks') IS NOT NULL AS ok`)
        .then((r) => r.rows[0].ok)
        .catch(() => false);
      if (exists) return;
      if (attempt >= 3) throw e;
      await sleep(200 * attempt);
    }
  }
}

async function tryAcquire(pool, name, holder) {
  const r = await pool.query(
    `INSERT INTO boot_locks (name, holder, expires_at)
     VALUES ($1, $2, now() + ($3::int * interval '1 second'))
     ON CONFLICT (name) DO UPDATE
       SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE boot_locks.expires_at < now()
     RETURNING holder`,
    [name, holder, LEASE_S]
  );
  return r.rowCount > 0 && r.rows[0].holder === holder;
}

/* Runs fn() while holding the named lock. Resolves/rejects with fn's result.
   If the lock stays held past WAIT_MS, runs fn() anyway and says so: a stuck
   lock must not stop the server from starting. */
async function withBootLock(pool, name, fn) {
  const holder = `${process.pid}-${randomBytes(6).toString("hex")}`;
  await ensureLockTable(pool);

  let acquired = false;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    acquired = await tryAcquire(pool, name, holder);
    if (acquired) break;
    if (Date.now() >= deadline) {
      console.warn(`[boot-lock] ${name}: still held after ${WAIT_MS / 1000}s — starting without it`);
      break;
    }
    await sleep(POLL_MS);
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      await pool
        .query(`DELETE FROM boot_locks WHERE name = $1 AND holder = $2`, [name, holder])
        .catch((e) => console.warn(`[boot-lock] ${name}: release failed:`, e?.message || e));
    }
  }
}

module.exports = { withBootLock, tryAcquire, ensureLockTable, LEASE_S };
