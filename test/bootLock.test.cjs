/* Boot lock (utils/bootLock.cjs) against a real Postgres, localhost only:
     $env:TEST_DATABASE_URL = "postgres://tester@localhost:55432/ip_test"; node --test test/bootLock.test.cjs
   Uses its own lock name, so it never touches the real "schema" lock row. */
const test = require("node:test");
const assert = require("node:assert/strict");

const URL_ = process.env.TEST_DATABASE_URL || "";
const LOCAL = /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(URL_);
process.env.DATABASE_URL = URL_; // never the real one

const SKIP = !LOCAL && "TEST_DATABASE_URL (localhost) not set";

test("boot lock: one holder at a time, released after fn", { skip: SKIP }, async (t) => {
  const { Pool } = require("pg");
  const { withBootLock } = require("../utils/bootLock.cjs");
  const pool = new Pool({ connectionString: URL_, max: 4 });
  t.after(() => pool.end());
  const name = `test-${Date.now()}`;

  let active = 0;
  let maxActive = 0;
  const step = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 300));
    active--;
    return "done";
  };
  const results = await Promise.all([
    withBootLock(pool, name, step),
    withBootLock(pool, name, step),
    withBootLock(pool, name, step),
  ]);
  assert.deepEqual(results, ["done", "done", "done"]);
  assert.equal(maxActive, 1, "two holders overlapped");

  const left = await pool.query(`SELECT 1 FROM boot_locks WHERE name = $1`, [name]);
  assert.equal(left.rowCount, 0, "lock row not released");
});

test("boot lock: a failing step still releases and rethrows", { skip: SKIP }, async (t) => {
  const { Pool } = require("pg");
  const { withBootLock } = require("../utils/bootLock.cjs");
  const pool = new Pool({ connectionString: URL_, max: 2 });
  t.after(() => pool.end());
  const name = `test-fail-${Date.now()}`;

  await assert.rejects(
    withBootLock(pool, name, async () => { throw new Error("boom"); }),
    /boom/
  );
  const left = await pool.query(`SELECT 1 FROM boot_locks WHERE name = $1`, [name]);
  assert.equal(left.rowCount, 0, "lock row kept after a failure");
});

test("boot lock: an expired lease is taken over", { skip: SKIP }, async (t) => {
  const { Pool } = require("pg");
  const { withBootLock, ensureLockTable } = require("../utils/bootLock.cjs");
  const pool = new Pool({ connectionString: URL_, max: 2 });
  t.after(() => pool.end());
  const name = `test-expired-${Date.now()}`;
  await ensureLockTable(pool);
  // A crashed holder: its lease ended a minute ago.
  await pool.query(
    `INSERT INTO boot_locks (name, holder, expires_at) VALUES ($1, 'crashed', now() - interval '1 minute')`,
    [name]
  );
  const started = Date.now();
  const out = await withBootLock(pool, name, async () => "ran");
  assert.equal(out, "ran");
  assert.ok(Date.now() - started < 5000, "waited on an expired lease");
});

test("boot lock: a live lease is respected until it ends", { skip: SKIP }, async (t) => {
  const { Pool } = require("pg");
  const { withBootLock, ensureLockTable } = require("../utils/bootLock.cjs");
  const pool = new Pool({ connectionString: URL_, max: 2 });
  t.after(() => pool.end());
  const name = `test-live-${Date.now()}`;
  await ensureLockTable(pool);
  // Another instance holds it for 2 more seconds.
  await pool.query(
    `INSERT INTO boot_locks (name, holder, expires_at) VALUES ($1, 'other', now() + interval '2 seconds')`,
    [name]
  );
  const started = Date.now();
  await withBootLock(pool, name, async () => "ran");
  const waited = Date.now() - started;
  assert.ok(waited >= 1500, `did not wait for the live holder (waited ${waited} ms)`);
  // Cleanup only: our own release already removed the row we took over.
  await pool.query(`DELETE FROM boot_locks WHERE name = $1`, [name]);
});
