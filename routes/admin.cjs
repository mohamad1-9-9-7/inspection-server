const { forgetGrants } = require("../utils/reportGrants.cjs");
const zlib = require("zlib");
const { dumpDatabase } = require("../utils/dbDump.cjs");
const { READ_ONLY_SQL } = require("../utils/billingGate.cjs");

module.exports = function registerAdminRoutes(app, deps = {}) {
  const { pool, clampInt, normText, rlCheck, rlReset, genSalt, hashPw, verifyPw, signToken,
          requireAuthStrict, requireSuperAdmin, verifyToken, tokenFromReq,
          userLocked = () => 0, userFailed = () => {}, userReset = () => {} } = deps;
  /* The real client IP, spoof-resistant behind Render (see utils/rateLimit.cjs).
     Used as the login throttle key, so it must NOT be a header the caller can
     forge; fall back to the socket only if the helper wasn't wired in. */
  const clientIp = typeof deps.clientIp === "function"
    ? deps.clientIp
    : (req) => req.socket?.remoteAddress || "unknown";
  const SCRYPT_PFX = "scrypt:";
  const DUMMY_SALT = typeof genSalt === "function" ? genSalt() : SCRYPT_PFX + "00";

  const noLimit = (_req, _res, next) => next();
  /* Account/audit surfaces are admin-only. They were previously guarded by
     nothing but the client-side isAdmin flag, which anyone can skip by
     calling the URL directly. */
  const strict = typeof requireAuthStrict === "function" ? requireAuthStrict : noLimit;
  /* Accounts are created, edited and deleted by the platform super-admin
     ONLY — from the Platform Center, never from inside a company. A company
     admin used to be able to call these URLs directly (the only check was
     the client-side isAdmin flag), and so could any signed-in account. */
  const superOnly = typeof requireSuperAdmin === "function" ? requireSuperAdmin : noLimit;

/* REMOVED (Nov 2026): POST /api/auth/verify-role — no screen called it, it
   answered success:true for any role not listed in ROLE_PASSWORDS_JSON, and
   compared plain-text passwords with no real throttle. Sign-in is
   POST /api/auth/login only. */

/* ============================================================
   Reports summary — one query returns count + latest per type.
   Used by the KPI dashboard so it doesn't have to fan out N fetches.
============================================================ */
/* Company-scoped: it used to be open and count every company's reports.
   Super-admin: all, or ?company_id; an account: its own company; no valid
   token: nothing. */
app.get("/api/reports/summary", async (req, res) => {
  try {
    const raw = typeof tokenFromReq === "function" ? tokenFromReq(req) : null;
    const u = raw && typeof verifyToken === "function" ? verifyToken(raw) : null;
    let scope = null; // null = all companies (super-admin only)
    if (!u) {
      if (process.env.AUTH_SECRET) return res.json({ ok: true, data: [] });
    } else if (u.isSuperAdmin) {
      const q = Number(req.query?.company_id);
      if (Number.isFinite(q) && q > 0) scope = q;
    } else {
      const own = Number(u.companyId);
      if (!(Number.isFinite(own) && own > 0)) return res.json({ ok: true, data: [] });
      scope = own;
    }
    const { rows } = await pool.query(`
      SELECT
        type,
        COUNT(*)::int                                      AS count,
        MAX(COALESCE(
          NULLIF(payload->>'reportDate', ''),
          to_char(created_at AT TIME ZONE 'Asia/Dubai', 'YYYY-MM-DD')
        ))                                                 AS latest_date,
        MAX(created_at)                                    AS last_created_at
      FROM reports
      ${scope != null ? "WHERE company_id = $1" : ""}
      GROUP BY type
      ORDER BY count DESC
    `, scope != null ? [scope] : []);
    res.json({ ok: true, data: rows });
  } catch (e) {
    console.error("reports/summary error:", e);
    res.status(500).json({ ok: false, error: "summary_failed" });
  }
});

/* ============================================================
   Presence / Visitor Analytics
   - POST /api/presence/ping  body:{ visitorId }  → { ok:true }
   - POST /api/presence/bye   body:{ visitorId }  → { ok:true }
   - GET  /api/presence/stats → { online, todayVisits, totalVisits }
   Online window = 60 seconds. Daily date uses Asia/Dubai timezone.
============================================================ */
const PRESENCE_ONLINE_SECONDS = 60;

app.post("/api/presence/ping", async (req, res) => {
  const visitorId = String(req.body?.visitorId || "").slice(0, 128);
  if (!visitorId) return res.status(400).json({ ok: false, error: "missingVisitorId" });

  try {
    await pool.query(
      `INSERT INTO presence (visitor_id, last_seen)
       VALUES ($1, now())
       ON CONFLICT (visitor_id) DO UPDATE SET last_seen = EXCLUDED.last_seen`,
      [visitorId]
    );
    await pool.query(
      `INSERT INTO daily_visits (day, visitor_id)
       VALUES ((now() AT TIME ZONE 'Asia/Dubai')::date, $1)
       ON CONFLICT DO NOTHING`,
      [visitorId]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("presence/ping error:", e);
    res.status(500).json({ ok: false, error: "presence_ping_failed" });
  }
});

app.post("/api/presence/bye", async (req, res) => {
  const visitorId = String(req.body?.visitorId || "").slice(0, 128);
  if (!visitorId) return res.json({ ok: true });
  try {
    await pool.query(`DELETE FROM presence WHERE visitor_id = $1`, [visitorId]);
  } catch (e) {
    console.error("presence/bye error:", e);
  }
  res.json({ ok: true });
});

app.get("/api/presence/stats", async (_req, res) => {
  try {
    const online = await pool.query(
      `SELECT COUNT(*)::int AS c
         FROM presence
        WHERE last_seen > now() - ($1 || ' seconds')::interval`,
      [String(PRESENCE_ONLINE_SECONDS)]
    );
    const today = await pool.query(
      `SELECT COUNT(*)::int AS c
         FROM daily_visits
        WHERE day = (now() AT TIME ZONE 'Asia/Dubai')::date`
    );
    const total = await pool.query(`SELECT COUNT(*)::int AS c FROM daily_visits`);
    res.json({
      online:       online.rows[0]?.c || 0,
      todayVisits:  today.rows[0]?.c  || 0,
      totalVisits:  total.rows[0]?.c  || 0,
    });
  } catch (e) {
    console.error("presence/stats error:", e);
    res.status(500).json({ ok: false, error: "presence_stats_failed" });
  }
});

/* ============================================================
   AUTH — Named Account Login / Logout
============================================================ */

/* POST /api/auth/login  { username, password } */
app.post("/api/auth/login", async (req, res) => {
  try {
    const ip       = clientIp(req);
    const username = normText(req.body?.username);
    const password = normText(req.body?.password);

    /* ── Rate limiting ── */
    if (!rlCheck(ip)) {
      return res.status(429).json({
        ok: false,
        error: "too_many_attempts",
        message: "Too many login attempts. Please wait 1 minute.",
      });
    }

    if (!username || !password)
      return res.status(400).json({ ok: false, error: "username and password required" });

    const lockedFor = userLocked(username);
    if (lockedFor) {
      res.setHeader("Retry-After", String(lockedFor));
      return res.status(429).json({
        ok: false,
        error: "too_many_attempts",
        message: `Too many wrong passwords for this account. Try again in ${Math.ceil(lockedFor / 60)} minute(s).`,
      });
    }

    const q = await pool.query(
      `SELECT id, username, display_name, password_hash, salt,
              permissions, crud_perms, employees, allowed_branches, is_active, is_admin, is_super_admin, last_login,
              company_id, ui_lang, ui_prefs
         FROM app_users WHERE username = $1 LIMIT 1`,
      [username]
    );
    /* Helper: log a failed login attempt for the security monitor */
    const logFailed = async (reason) => {
      try {
        await pool.query(
          `INSERT INTO activity_log (user_id, username, action, detail, ip_addr)
           VALUES ($1, $2, 'login_failed', $3::jsonb, $4)`,
          [null, username, JSON.stringify({ reason }), ip]
        );
      } catch { /* don't break login on logging error */ }
    };

    if (!q.rowCount) {
      /* Burn the same scrypt time as a real account, so the response time
         doesn't tell an unknown name from a wrong password. */
      verifyPw(password, DUMMY_SALT, "");
      await logFailed("unknown_user");
      return res.status(401).json({ ok: false, error: "invalid_credentials" });
    }

    const user = q.rows[0];

    /* Password FIRST: answering "account_disabled" before it told anyone
       guessing names which accounts exist (and which are switched off). */
    if (!verifyPw(password, user.salt, user.password_hash)) {
      userFailed(username);
      await logFailed("wrong_password");
      return res.status(401).json({ ok: false, error: "invalid_credentials" });
    }

    if (!user.is_active) {
      await logFailed("account_disabled");
      return res.status(403).json({ ok: false, error: "account_disabled" });
    }

    /* ── A company's own site signs in only that company's accounts ──
       Each company gets its own frontend app, which sends its company id
       with the login. An account of another company is refused with the
       same answer as a wrong password (no hint that the account exists).
       The platform super-admin may sign in anywhere. No companyId in the
       body = the shared app of today: unchanged. */
    const appCompany = Number(req.body?.companyId);
    if (Number.isInteger(appCompany) && appCompany > 0 && !user.is_super_admin
        && Number(user.company_id) !== appCompany) {
      await logFailed("wrong_company_site");
      return res.status(401).json({ ok: false, error: "invalid_credentials" });
    }

    /* ── On success: reset rate limit + auto-upgrade legacy HMAC hash → scrypt ── */
    rlReset(ip);
    userReset(username);
    if (!user.salt.startsWith(SCRYPT_PFX)) {
      const newSalt = genSalt();
      const newHash = hashPw(password, newSalt);
      await pool.query(
        `UPDATE app_users SET password_hash=$1, salt=$2 WHERE id=$3`,
        [newHash, newSalt, user.id]
      ).catch(() => {}); // non-fatal
    }

    /* ── Multi-tenant: resolve the user's company (NULL = platform/super-admin) ── */
    let company = null;
    if (user.company_id) {
      const cq = await pool.query(
        `SELECT c.id, c.name, c.status, c.start_date, c.end_date, c.industry, c.module, c.disabled_at, c.is_trial,
                c.billing_exempt, ${READ_ONLY_SQL} AS read_only,
                p.name AS plan_name
           FROM companies c
           LEFT JOIN plans p ON p.id = c.plan_id
          WHERE c.id = $1 LIMIT 1`,
        [user.company_id]
      );
      company = cq.rows[0] || null;
      /* The account points at a company that is gone or DISABLED: refuse,
         never fall through to the primary company's data. Only the
         super-admin may still enter a disabled company. */
      if (!user.is_super_admin && (!company || company.disabled_at)) {
        await logFailed("company_disabled");
        return res.status(403).json({
          ok: false,
          error: "company_disabled",
          company: company ? { name: company.name, status: "disabled", end_date: company.end_date } : null,
        });
      }
    }

    /* A SUSPENDED company cannot log in (super-admins bypass). One whose paid
       period has lapsed (past its grace days) logs in READ-ONLY instead — its
       data stays readable, writes are refused by utils/billingGate.cjs, and
       the app shows the way to pay (company.readOnly below). */
    if (!user.is_super_admin && company) {
      if (company.status === "suspended" && !company.billing_exempt) {
        await logFailed("company_subscription_lapsed");
        return res.status(403).json({
          ok: false,
          error: "subscription_lapsed",
          company: { name: company.name, status: company.status, end_date: company.end_date, isTrial: !!company.is_trial },
        });
      }
    }

    /* Update last_login */
    await pool.query(`UPDATE app_users SET last_login=now() WHERE id=$1`, [user.id]);

    /* Log activity */
    await pool.query(
      `INSERT INTO activity_log (user_id, username, action, detail, ip_addr)
       VALUES ($1, $2, 'login', $3::jsonb, $4)`,
      [user.id, user.username, JSON.stringify({ displayName: user.display_name }), ip]
    );

    /* ── Issue a stateless session token (empty string if AUTH_SECRET unset) ──
       The client (authFetch) attaches it as `Authorization: Bearer <token>`
       on every API call; the reports routes verify it. */
    const authToken = typeof signToken === "function"
      ? signToken({
          uid:          user.id,
          username:     user.username,
          isAdmin:      !!user.is_admin,
          isSuperAdmin: !!user.is_super_admin,
          companyId:    user.company_id || null,
        })
      : "";

    res.json({
      ok: true,
      token: authToken,
      user: {
        id:              user.id,
        username:        user.username,
        displayName:     user.display_name,
        permissions:     user.permissions,        // array of role IDs or ["*"]
        crudPerms:       user.crud_perms,         // { sectionId: ["view","write","edit","delete"] }
        employees:       user.employees,          // ["Name1", "Name2", ...]
        allowedBranches: user.allowed_branches || [], // [] = all, [...] = restricted
        isAdmin:         user.is_admin,
        isSuperAdmin:    user.is_super_admin,
        lastLogin:       user.last_login,
        uiLang:          user.ui_lang || null,       // 'ar' | 'en' — the account's own language
        uiPrefs:         user.ui_prefs || null,      // { favs, recent } — the account's dashboard pins
        companyId:       user.company_id || null,  // NULL = platform-level (super-admin)
        company:         company ? {               // resolved company snapshot (null for platform users)
          id:        company.id,
          name:      company.name,
          status:    company.status,
          startDate: company.start_date,
          endDate:   company.end_date,
          industry:  company.industry || "meat",
          module:    company.module || "",        // code module: src/companies/<module>/
          planName:  company.plan_name || null,
          isTrial:   !!company.is_trial,              // self-service trial (routes/trial.cjs)
          readOnly:  !!company.read_only,             // unpaid past grace: view only (utils/billingGate.cjs)
          billingExempt: !!company.billing_exempt,
        } : null,
      },
    });
  } catch (e) {
    console.error("POST /api/auth/login ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* PUT /api/auth/me/lang  { lang: "ar" | "en" }
   The signed-in account saves its own interface language, so it follows the
   account to any device. Only the caller's own row; no other field. */
app.put("/api/auth/me/lang", strict, async (req, res) => {
  try {
    const uid = req.user?.uid;
    const lang = req.body?.lang === "ar" ? "ar" : req.body?.lang === "en" ? "en" : null;
    if (!uid) return res.status(401).json({ ok: false, error: "auth_required" });
    if (!lang) return res.status(400).json({ ok: false, error: "lang must be ar or en" });
    await pool.query(`UPDATE app_users SET ui_lang = $1 WHERE id = $2`, [lang, uid]);
    res.json({ ok: true, lang });
  } catch (e) {
    console.error("PUT /api/auth/me/lang ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* PUT /api/auth/me/prefs  { prefs: { favs: [cardId…], recent: [{ k, l, r }…] } }
   The signed-in account saves its own dashboard choices (pinned cards and
   the last few things it opened), so they follow the account to any device.
   Only the caller's own row; only these two short lists, cleaned here. */
app.put("/api/auth/me/prefs", strict, async (req, res) => {
  try {
    const uid = req.user?.uid;
    if (!uid) return res.status(401).json({ ok: false, error: "auth_required" });
    const src = req.body?.prefs && typeof req.body.prefs === "object" ? req.body.prefs : {};
    const str = (v, max) => String(v == null ? "" : v).slice(0, max);
    const prefs = {
      favs: (Array.isArray(src.favs) ? src.favs : [])
        .map((x) => str(x, 40)).filter(Boolean).slice(0, 12),
      recent: (Array.isArray(src.recent) ? src.recent : [])
        .filter((x) => x && typeof x === "object")
        .map((x) => ({ k: str(x.k, 80), l: str(x.l, 120), r: str(x.r, 200) }))
        // in-app paths only — never a stored external address
        .filter((x) => x.k && x.r.startsWith("/") && !x.r.startsWith("//"))
        .slice(0, 6),
    };
    await pool.query(`UPDATE app_users SET ui_prefs = $1::jsonb WHERE id = $2`, [JSON.stringify(prefs), uid]);
    res.json({ ok: true, prefs });
  } catch (e) {
    console.error("PUT /api/auth/me/prefs ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* POST /api/auth/logout  { username } */
app.post("/api/auth/logout", async (req, res) => {
  try {
    /* Who logged out comes from the session token, never from the body —
       anyone could POST { username: "admin" } and write fake logout lines
       into the security log. No valid token = nothing to record. */
    const raw = typeof tokenFromReq === "function" ? tokenFromReq(req) : null;
    const tok = raw && typeof verifyToken === "function" ? verifyToken(raw) : null;
    const username = tok ? normText(tok.username) : "";
    if (username) {
      const uid = tok.uid || null;
      const ip = clientIp(req);
      await pool.query(
        `INSERT INTO activity_log (user_id, username, action, ip_addr)
         VALUES ($1, $2, 'logout', $3)`,
        [uid, username, ip]
      );
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("POST /api/auth/logout ERROR:", e);
    res.json({ ok: true }); // always succeed
  }
});

/* ============================================================
   APP USERS — CRUD. Writes: super-admin only. Reads: super-admin sees every
   company (or one via ?company_id); anyone else sees their OWN company's
   accounts only (Workforce links people to them), never a super-admin row.
============================================================ */

/* GET /api/app-users */
app.get("/api/app-users", strict, async (req, res) => {
  try {
    const u = req.user || {};
    const seesAll = !!u.isSuperAdmin || !process.env.AUTH_SECRET;
    const params = [];
    let where = "";
    if (seesAll) {
      const companyId = req.query.company_id ? parseInt(req.query.company_id) : null;
      if (companyId) { params.push(companyId); where = `WHERE u.company_id = $1`; }
    } else {
      const own = Number(u.companyId);
      if (!(Number.isFinite(own) && own > 0)) return res.json({ ok: true, users: [] });
      params.push(own);
      where = `WHERE u.company_id = $1 AND u.is_super_admin = false`;
    }

    const q = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.permissions, u.crud_perms, u.employees, u.allowed_branches,
              u.is_active, u.is_admin, u.is_super_admin, u.created_at, u.last_login,
              u.company_id, c.name AS company_name
         FROM app_users u
         LEFT JOIN companies c ON c.id = u.company_id
         ${where}
         ORDER BY u.created_at ASC`,
      params
    );
    res.json({ ok: true, users: q.rows });
  } catch (e) {
    console.error("GET /api/app-users ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* POST /api/app-users  { username, displayName, password, permissions, crudPerms, employees, isAdmin } */
app.post("/api/app-users", strict, superOnly, async (req, res) => {
  try {
    const username       = normText(req.body?.username);
    const displayName    = normText(req.body?.displayName || req.body?.display_name || username);
    const password       = normText(req.body?.password);
    const permissions    = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
    const crudPerms      = (req.body?.crudPerms && typeof req.body.crudPerms === "object") ? req.body.crudPerms : {};
    const employees      = Array.isArray(req.body?.employees) ? req.body.employees : [];
    /* Accept either array (legacy) OR object { sectionId: [items...] } (new per-section format) */
    const _ab = req.body?.allowedBranches;
    const allowedBranches = (_ab && typeof _ab === "object") ? _ab : [];
    const isAdmin        = !!req.body?.isAdmin;
    /* Multi-tenant: which company this account belongs to (NULL = platform-level). */
    const companyId      = req.body?.companyId != null ? parseInt(req.body.companyId) : null;

    if (!username || !password)
      return res.status(400).json({ ok: false, error: "username and password required" });

    const salt = genSalt();
    const hash = hashPw(password, salt);

    const q = await pool.query(
      `INSERT INTO app_users (username, display_name, password_hash, salt, permissions, crud_perms, employees, allowed_branches, is_admin, company_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10)
       RETURNING id, username, display_name, permissions, crud_perms, employees, allowed_branches, is_active, is_admin, created_at, company_id`,
      [username, displayName, hash, salt,
       JSON.stringify(permissions), JSON.stringify(crudPerms), JSON.stringify(employees),
       JSON.stringify(allowedBranches), isAdmin, Number.isFinite(companyId) ? companyId : null]
    );

    res.json({ ok: true, user: q.rows[0] });
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ ok: false, error: "username_taken" });
    console.error("POST /api/app-users ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* PUT /api/app-users/:id  { displayName?, password?, permissions?, isAdmin?, isActive? } */
app.put("/api/app-users/:id", strict, superOnly, async (req, res) => {
  try {
    // app_users.id is a UUID (parseInt broke edit/delete of every account, 26 Sep 2026)
    const id = String(req.params.id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return res.status(400).json({ ok: false, error: "bad_id" });
    const sets = [];
    const vals = [];
    let idx = 1;

    if (req.body?.displayName !== undefined) {
      sets.push(`display_name=$${idx++}`);
      vals.push(normText(req.body.displayName));
    }
    if (req.body?.password) {
      const salt = genSalt();
      const hash = hashPw(normText(req.body.password), salt);
      sets.push(`password_hash=$${idx++}`, `salt=$${idx++}`);
      vals.push(hash, salt);
    }
    if (req.body?.permissions !== undefined) {
      sets.push(`permissions=$${idx++}::jsonb`);
      vals.push(JSON.stringify(Array.isArray(req.body.permissions) ? req.body.permissions : []));
    }
    if (req.body?.crudPerms !== undefined) {
      sets.push(`crud_perms=$${idx++}::jsonb`);
      vals.push(JSON.stringify(typeof req.body.crudPerms === "object" ? req.body.crudPerms : {}));
    }
    if (req.body?.employees !== undefined) {
      sets.push(`employees=$${idx++}::jsonb`);
      vals.push(JSON.stringify(Array.isArray(req.body.employees) ? req.body.employees : []));
    }
    if (req.body?.isAdmin !== undefined) {
      sets.push(`is_admin=$${idx++}`);
      vals.push(!!req.body.isAdmin);
    }
    if (req.body?.isActive !== undefined) {
      sets.push(`is_active=$${idx++}`);
      vals.push(!!req.body.isActive);
    }
    if (req.body?.allowedBranches !== undefined) {
      /* Accept either array (legacy) OR object { sectionId: [items...] } */
      const _ab = req.body.allowedBranches;
      sets.push(`allowed_branches=$${idx++}::jsonb`);
      vals.push(JSON.stringify((_ab && typeof _ab === "object") ? _ab : []));
    }
    if (req.body?.companyId !== undefined) {
      /* Multi-tenant: reassign account to a company (null = platform-level). */
      const cid = req.body.companyId != null ? parseInt(req.body.companyId) : null;
      sets.push(`company_id=$${idx++}`);
      vals.push(Number.isFinite(cid) ? cid : null);
    }

    if (!sets.length)
      return res.status(400).json({ ok: false, error: "nothing to update" });

    vals.push(id);
    const q = await pool.query(
      `UPDATE app_users SET ${sets.join(",")} WHERE id=$${idx}
       RETURNING id, username, display_name, permissions, crud_perms, employees, allowed_branches, is_active, is_admin, created_at, last_login, company_id`,
      vals
    );
    if (!q.rowCount)
      return res.status(404).json({ ok: false, error: "user_not_found" });

    // Per-report grants are cached a minute by the /api/reports gate — drop
    // this account's copy so a change applies to its very next request.
    forgetGrants(id);
    res.json({ ok: true, user: q.rows[0] });
  } catch (e) {
    console.error("PUT /api/app-users/:id ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* DELETE /api/app-users/:id */
app.delete("/api/app-users/:id", strict, superOnly, async (req, res) => {
  try {
    // app_users.id is a UUID (parseInt broke edit/delete of every account, 26 Sep 2026)
    const id = String(req.params.id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return res.status(400).json({ ok: false, error: "bad_id" });
    const q = await pool.query(`DELETE FROM app_users WHERE id=$1 RETURNING username`, [id]);
    if (!q.rowCount)
      return res.status(404).json({ ok: false, error: "user_not_found" });
    res.json({ ok: true, deleted: q.rows[0].username });
  } catch (e) {
    console.error("DELETE /api/app-users/:id ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* ============================================================
   SECURITY CONTROLS — platform-wide (delete switches, read-only mode,
   session timeout, idle lock, who may open Settings).

   Used to live ONLY in each browser's localStorage, so a switch flipped by
   the owner applied to the owner's own browser and nobody else's. Now the
   server row (platform_settings key 'security_controls') is the truth and
   the browser keeps a cache. Every signed-in account READS it (the app
   enforces it everywhere); only the super-admin WRITES it.
============================================================ */
const SECURITY_KEY = "security_controls";

function sanitizeSecurity(v) {
  const b = v && typeof v === "object" && !Array.isArray(v) ? v : {};
  const num = (x, lo, hi, dflt) => {
    const n = Number(x);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  const overrides = {};
  const ov = b.deleteBranchOverrides;
  if (ov && typeof ov === "object" && !Array.isArray(ov)) {
    for (const [k, val] of Object.entries(ov)) {
      if (typeof k === "string" && k.length <= 60) overrides[k] = val === true;
    }
  }
  return {
    allowDeleteRecords:    b.allowDeleteRecords === true,
    deleteBranchOverrides: overrides,
    requireDeleteConfirm:  b.requireDeleteConfirm !== false,
    readOnlyMode:          b.readOnlyMode === true,
    adminOnlySettings:     b.adminOnlySettings !== false,
    sessionTimeoutHours:   num(b.sessionTimeoutHours, 0, 720, 8),
    lockScreenMinutes:     num(b.lockScreenMinutes, 0, 1440, 0),
  };
}

app.get("/api/security-settings", strict, async (_req, res) => {
  try {
    const q = await pool.query(`SELECT value, updated_at FROM platform_settings WHERE key = $1`, [SECURITY_KEY]);
    const row = q.rows[0];
    // null value = never saved on the server: the client keeps its defaults.
    res.json({ ok: true, value: row ? sanitizeSecurity(row.value) : null, updated_at: row?.updated_at || null });
  } catch (e) {
    console.error("GET /api/security-settings ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.put("/api/security-settings", strict, superOnly, async (req, res) => {
  try {
    const value = sanitizeSecurity(req.body?.value);
    const q = await pool.query(
      `INSERT INTO platform_settings (key, value, updated_by, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING value, updated_at`,
      [SECURITY_KEY, value, String(req.user?.username || "")]
    );
    res.json({ ok: true, value: q.rows[0].value, updated_at: q.rows[0].updated_at });
  } catch (e) {
    console.error("PUT /api/security-settings ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* GET /api/activity-log?limit=50&username=xxx */
app.get("/api/activity-log", strict, superOnly, async (req, res) => {
  try {
    const limit = clampInt(req.query?.limit, 100, 1, 500);
    const usernameFilter = normText(req.query?.username || "");

    let q;
    if (usernameFilter) {
      q = await pool.query(
        `SELECT id, user_id, username, action, detail, ip_addr, created_at
           FROM activity_log WHERE username=$1
           ORDER BY created_at DESC LIMIT $2`,
        [usernameFilter, limit]
      );
    } else {
      q = await pool.query(
        `SELECT id, user_id, username, action, detail, ip_addr, created_at
           FROM activity_log ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
    }
    res.json({ ok: true, logs: q.rows });
  } catch (e) {
    console.error("GET /api/activity-log ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* ─── Failed Logins Monitor — security audit ─── */
/* Returns the last N failed login attempts + per-IP aggregation for the past hour. */
app.get("/api/security/failed-logins", strict, superOnly, async (req, res) => {
  try {
    const limit = clampInt(req.query?.limit, 50, 1, 200);
    const recent = await pool.query(
      `SELECT id, username, detail, ip_addr, created_at
         FROM activity_log
        WHERE action='login_failed'
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit]
    );
    /* Aggregate per IP over the last hour to detect brute force */
    const byIp = await pool.query(
      `SELECT ip_addr, COUNT(*)::int AS attempts,
              MAX(created_at) AS last_at,
              ARRAY_AGG(DISTINCT username ORDER BY username) FILTER (WHERE username IS NOT NULL) AS usernames
         FROM activity_log
        WHERE action='login_failed' AND created_at > now() - INTERVAL '1 hour'
        GROUP BY ip_addr
        HAVING COUNT(*) >= 1
        ORDER BY attempts DESC
        LIMIT 50`
    );
    res.json({
      ok: true,
      recent: recent.rows,
      byIpLastHour: byIp.rows,
    });
  } catch (e) {
    console.error("GET /api/security/failed-logins ERROR:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* ============================================================
   Full database backup — GET /api/admin/db-dump
   One gzipped .sql file (schema + every row of every table, all companies),
   restorable with psql into an empty database. See utils/dbDump.cjs.
   It carries password hashes and every tenant's data, so it demands a REAL
   super-admin token — no "no AUTH_SECRET" pass-through like superOnly has.
============================================================ */
let dumpRunning = false;
app.get("/api/admin/db-dump", strict, async (req, res) => {
  if (!req.user || !req.user.isSuperAdmin) {
    return res.status(403).json({ ok: false, error: "super_admin_required" });
  }
  if (dumpRunning) return res.status(429).json({ ok: false, error: "backup_already_running" });
  dumpRunning = true;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const gz = zlib.createGzip({ level: 6 });
  res.setHeader("Content-Type", "application/gzip");
  res.setHeader("Content-Disposition", `attachment; filename="neon-full-${stamp}.sql.gz"`);
  res.setHeader("Cache-Control", "no-store");
  gz.pipe(res);
  const write = (s) => (gz.write(s) ? null : new Promise((r) => gz.once("drain", r)));
  try {
    const summary = await dumpDatabase(pool, write);
    gz.end();
    console.log(`[db-dump] by ${req.user.username || req.user.id}: ${summary.tables.length} tables, ${summary.totalRows} rows`);
  } catch (e) {
    console.error("GET /api/admin/db-dump ERROR:", e);
    // Headers are gone; a truncated file has no "end of backup" line, which is how a restore spots it.
    gz.end(`\n-- BACKUP FAILED: ${String(e.message || e).replace(/\n/g, " ")}\n`);
  } finally {
    dumpRunning = false;
  }
});
};
