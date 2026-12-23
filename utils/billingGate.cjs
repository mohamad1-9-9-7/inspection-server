/* ============================================================
   Read-only when unpaid — "keep the data readable".

   A company whose paid period ended more than its grace days ago
   (companies.grace_days: 7 once it pays by card, 0 otherwise) — or whose
   status is "expired" — may still log in and READ everything, but every
   write (POST/PUT/PATCH/DELETE) is refused with 402 subscription_read_only,
   except what it needs to pay and to sign in/out.

   Never applies to: the super-admin, billing-exempt companies (AL MAWASHI),
   requests with no company token (public pages, kiosks — their own routes
   decide), and suspended/disabled companies (already blocked at login and by
   utils/companyGate.cjs).

   The answer per company is cached for 60 s; a payment clears it at once.
============================================================ */
const { verifyToken, tokenFromReq } = require("./token.cjs");

const TTL_MS = 60_000;
const cache = new Map(); // companyId → { at, readOnly }

/* The SQL rule, shared with the routes that report a company's state. */
const READ_ONLY_SQL = `(NOT c.billing_exempt AND c.disabled_at IS NULL AND (
    c.status = 'expired'
    OR (c.end_date IS NOT NULL AND c.end_date < (now() AT TIME ZONE 'Asia/Dubai')::date - COALESCE(c.grace_days, 0))
  ))`;

const ALLOWED_PREFIXES = [
  "/api/auth/",          // login / logout
  "/api/billing/",       // checkout, status, webhook
  "/api/my-billing",     // bank-transfer proofs
  "/api/alerts",         // acknowledging the billing bell
];

function clearAccessCache(companyId) {
  if (companyId == null) cache.clear();
  else cache.delete(Number(companyId));
}

async function isReadOnly(pool, companyId) {
  const hit = cache.get(companyId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.readOnly;
  const q = await pool.query(`SELECT ${READ_ONLY_SQL} AS ro FROM companies c WHERE c.id = $1`, [companyId]);
  const readOnly = !!q.rows[0]?.ro;
  cache.set(companyId, { at: Date.now(), readOnly });
  return readOnly;
}

function billingGate(pool) {
  return async function (req, res, next) {
    const m = req.method;
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return next();
    const path = req.path || req.originalUrl || "";
    if (!path.startsWith("/api/") || ALLOWED_PREFIXES.some((p) => path.startsWith(p))) return next();
    const raw = tokenFromReq(req);
    const u = raw ? verifyToken(raw) : null;
    const id = Number(u?.companyId);
    if (!u || u.isSuperAdmin || !(Number.isInteger(id) && id > 0)) return next();
    try {
      if (await isReadOnly(pool, id)) {
        return res.status(402).json({ ok: false, error: "subscription_read_only" });
      }
    } catch (e) {
      // Fail OPEN: a database hiccup must not freeze every customer's work.
      console.warn("[billing-gate] check failed:", e?.message || e);
    }
    return next();
  };
}

module.exports = { billingGate, clearAccessCache, isReadOnly, READ_ONLY_SQL };
