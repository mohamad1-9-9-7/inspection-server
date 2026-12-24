/* ============================================================
   Food tasting — public answer page (the QR on the day's tasting sheet)

   GET  /api/tasting-public/link/:site/:date        staff  → { path } the QR encodes
   GET  /api/public/tasting/:site/:date/:k          anyone with the link → the products
   POST /api/public/tasting/:site/:date/:k/vote     anyone with the link → one taster's ratings

   Security
   • The link carries a signature (k) = HMAC-SHA256(AUTH_SECRET, site|date),
     cut to 32 base64url chars. Only a signed-in staff member can ask for it
     (the QR panel on the tasting sheet), so the QR sticker is the key: nobody
     can guess a day's link, and nobody can vote on a day without the sticker.
     Changing AUTH_SECRET invalidates every printed sticker (reprint them).
   • Without AUTH_SECRET no link can be made and the public routes refuse
     everything (fail closed) — unlike the staff routes, which stay open.
   • Unknown site, bad date, wrong signature and "no sheet that day" all
     answer the same 404, so the endpoint says nothing about which days exist.
   • GET answers only the product list (code + name). Never ratings, other
     tasters, receiving log, checks, staff directory or any other payload field.
   • POST rebuilds the record from scratch: products must be exactly the sheet's
     products, each with all five senses scored 1–5 (integers), comments
     capped. Client-sent reporter, reportDate, averages and flags are ignored.
   • The taster's own employee number is self-declared, so an existing rating
     for that number and day can only be replaced when the name matches the one
     already on file — a number alone cannot overwrite somebody else's ratings.
   • Company comes from the sheet row itself, never from the request.
   • Rate-limited per IP; every answer is no-store / noindex.
============================================================ */
const crypto = require("crypto");

/* Must match TASTING_SITES in src/pages/monitor/branches/ftr1/ftr1Tasting.js. */
const SITES = {
  ftr1: { code: "FTR 1", type: "ftr1_food_tasting", voteType: "ftr1_food_tasting_vote" },
  ftr2: { code: "FTR 2", type: "ftr2_food_tasting", voteType: "ftr2_food_tasting_vote" },
};
const SENSE_KEYS = ["appearance", "colour", "odour", "taste", "texture"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMP_RE = /^[A-Za-z0-9._-]{1,20}$/;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const clip = (v, n) => String(v ?? "").replace(/\u0000/g, "").trim().slice(0, n);
const hasSite = (s) => Object.prototype.hasOwnProperty.call(SITES, s);
const sameName = (a, b) => {
  const f = (s) => clip(s, 80).replace(/\s+/g, " ").toLowerCase();
  return f(a) === f(b);
};

function isRealDate(s) {
  if (!DATE_RE.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/* The signed link token for one site's day. "" when AUTH_SECRET is unset. */
function linkToken(site, date) {
  const secret = process.env.AUTH_SECRET || "";
  if (!secret) return "";
  return crypto
    .createHmac("sha256", secret)
    .update(`tasting-link|${site}|${date}`)
    .digest("base64url")
    .slice(0, 32);
}

function linkOk(given, site, date) {
  const want = linkToken(site, date);
  const got = String(given || "");
  if (!want || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

/* The sheet's products: one per item code (or name), in sheet order. Same rule
   as the phone page's productKey, so keys agree on both sides. */
function productsOf(payload) {
  const seen = new Set();
  const out = [];
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  for (const e of entries) {
    const code = clip(e?.itemCode, 60);
    const name = clip(e?.productName, 200);
    if (!name) continue;
    const key = code ? `c:${code.toUpperCase()}` : `n:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, code, name });
  }
  return out;
}

module.exports = function registerTastingPublicRoutes(app, deps = {}) {
  const {
    pool, makeLimiter, requireAuthStrict, stampRef, stampEntry, KEEP_REF, auditWrite, auditCreate,
  } = deps;
  const noGate = (_req, _res, next) => next();
  const mk = typeof makeLimiter === "function" ? makeLimiter : () => noGate;
  const strict = typeof requireAuthStrict === "function" ? requireAuthStrict : noGate;
  const readLimiter = mk({ max: 60, windowMs: 60_000, name: "tasting-public-read" });
  const voteLimiter = mk({ max: 20, windowMs: 60_000, name: "tasting-public-vote" });

  const setNoStore = (res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
  };
  const notFound = (res) => res.status(404).json({ ok: false, error: "not_found" });

  /* Staff only: the link the QR on the tasting sheet encodes. */
  app.get("/api/tasting-public/link/:site/:date", strict, (req, res) => {
    const { site, date } = req.params;
    if (!hasSite(site) || !isRealDate(date)) return res.status(400).json({ ok: false, error: "bad_request" });
    const token = linkToken(site, date);
    if (!token) return res.status(503).json({ ok: false, error: "link_secret_missing" });
    return res.json({ ok: true, path: `/tasting/${site}/${date}/${token}` });
  });

  /* The sheet row of one site's day, with the company it belongs to. */
  async function loadSheet(site, date) {
    const q = await pool.query(
      `SELECT id, company_id, payload FROM reports
        WHERE type = $1 AND payload->>'reportDate' = $2
        ORDER BY id DESC LIMIT 1`,
      [SITES[site].type, date]
    );
    return q.rows[0] || null;
  }

  app.get("/api/public/tasting/:site/:date/:k", readLimiter, async (req, res) => {
    setNoStore(res);
    const { site, date, k } = req.params;
    if (!hasSite(site) || !isRealDate(date) || !linkOk(k, site, date)) return notFound(res);
    try {
      const row = await loadSheet(site, date);
      if (!row) return notFound(res);
      return res.json({ ok: true, site: SITES[site].code, date, products: productsOf(row.payload) });
    } catch (e) {
      console.error("GET /api/public/tasting ERROR =", e);
      return res.status(500).json({ ok: false, error: "server_error" });
    }
  });

  app.post("/api/public/tasting/:site/:date/:k/vote", voteLimiter, async (req, res) => {
    setNoStore(res);
    const { site, date, k } = req.params;
    if (!hasSite(site) || !isRealDate(date) || !linkOk(k, site, date)) return notFound(res);

    const body = isObj(req.body) ? req.body : {};
    const empNo = clip(body.empNo, 20);
    const name = clip(body.name, 80);
    const lang = body.lang === "en" ? "en" : "ar";
    if (!EMP_RE.test(empNo)) return res.status(400).json({ ok: false, error: "bad_employee_no" });
    if (name.length < 2) return res.status(400).json({ ok: false, error: "bad_name" });
    if (!Array.isArray(body.ratings)) return res.status(400).json({ ok: false, error: "bad_ratings" });

    try {
      const sheet = await loadSheet(site, date);
      if (!sheet) return notFound(res);
      const products = productsOf(sheet.payload);
      if (!products.length) return res.status(409).json({ ok: false, error: "no_products" });

      const byKey = new Map(products.map((p) => [p.key, p]));
      const seen = new Set();
      const ratings = [];
      for (const r of body.ratings) {
        const key = clip(r?.key, 300);
        const p = byKey.get(key);
        if (!p || seen.has(key)) return res.status(400).json({ ok: false, error: "bad_ratings" });
        seen.add(key);
        if (!isObj(r.scores)) return res.status(400).json({ ok: false, error: "incomplete_scores" });
        const scores = {};
        for (const s of SENSE_KEYS) {
          const v = Number(r.scores[s]);
          if (!Number.isInteger(v) || v < 1 || v > 5) {
            return res.status(400).json({ ok: false, error: "incomplete_scores" });
          }
          scores[s] = v;
        }
        const vals = SENSE_KEYS.map((s) => scores[s]);
        const average = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
        ratings.push({
          key: p.key, itemCode: p.code, productName: p.name,
          scores, average, comment: clip(r.comment, 300),
        });
      }
      if (ratings.length !== products.length) {
        return res.status(400).json({ ok: false, error: "incomplete_scores" });
      }

      const company = sheet.company_id;
      const voteType = SITES[site].voteType;
      const voteDate = `${date}#${empNo}`;

      /* One record per taster per day: a number alone may not replace
         somebody else's ratings. */
      const prior = await pool.query(
        `SELECT payload FROM reports
          WHERE type = $1 AND payload->>'reportDate' = $2 AND company_id = $3
          LIMIT 1`,
        [voteType, voteDate, company]
      );
      if (prior.rowCount && !sameName(prior.rows[0].payload?.name, name)) {
        return res.status(409).json({ ok: false, error: "EMPLOYEE_ALREADY_RATED" });
      }

      const payload = {
        reportDate: voteDate,
        date,
        branch: SITES[site].code,
        empNo,
        name,
        nameFromDirectory: false,
        lang,
        ratings,
        ratedAt: new Date().toISOString(),
        source: "qr-public",
      };

      const runUpdate = () => pool.query(
        `UPDATE reports
            SET reporter = COALESCE($1, reporter),
                payload = ${KEEP_REF("$2")},
                updated_at = now()
          WHERE type = $3 AND payload->>'reportDate' = $4 AND company_id = $5
          RETURNING *`,
        [site, JSON.stringify(payload), voteType, voteDate, company]
      );

      let upd = await runUpdate();
      if (upd.rowCount > 0) {
        if (auditWrite) {
          auditWrite(req, {
            action: "update",
            reportId: upd.rows[0].id,
            reportType: voteType,
            oldPayload: prior.rows[0]?.payload ?? null,
            newPayload: upd.rows[0].payload,
            companyId: company,
          });
        }
        return res.json({ ok: true, saved: true, method: "update" });
      }

      const stamped = stampEntry(req, await stampRef(pool, voteType, payload, company), site);
      let ins;
      try {
        ins = await pool.query(
          `INSERT INTO reports (reporter, type, payload, company_id)
           VALUES ($1, $2, $3::jsonb, $4)
           RETURNING *`,
          [site, voteType, JSON.stringify(stamped), company]
        );
      } catch (e) {
        if (e && e.code === "23505") {
          /* Another phone wrote the same taster a moment ago: update that row. */
          upd = await runUpdate();
          if (upd.rowCount > 0) return res.json({ ok: true, saved: true, method: "update" });
        }
        throw e;
      }
      if (auditCreate) auditCreate(req, ins.rows[0]);
      return res.status(201).json({ ok: true, saved: true, method: "insert" });
    } catch (e) {
      console.error("POST /api/public/tasting vote ERROR =", e);
      return res.status(500).json({ ok: false, error: "server_error" });
    }
  });
};
