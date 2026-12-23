/* ============================================================
   Mamo Business API — the only file that talks to Mamo.

   Env:
     MAMO_API_KEY   Bearer key (sandbox keys start with "sk-"). Never in code.
     MAMO_BASE_URL  sandbox (default) https://sandbox.dev.business.mamopay.com/manage_api/v1
                    production        https://business.mamopay.com/manage_api/v1
   Sandbox and production are separate accounts with separate keys: a
   sandbox key sent to the production URL answers 403, like a wrong key.

   Docs read 23 Dec 2026 (docs.mamopay.com):
     POST   /subscriptions                         billing schedule (no price)
     POST   /links                                  the payment link (price + subscription_id, link_type inline)
     DELETE /subscriptions/{id}                     cancel: deactivates the link, unsubscribes everyone
     GET    /subscriptions/{id}/payments            every payment on it (failed included)
     GET    /subscriptions/{id}/subscribers         subscriber ids (webhooks never carry them)
     GET    /payments/{id}                          one payment, current state
     GET/POST/DELETE /webhooks                      webhook registration
     GET    /me                                     key check
============================================================ */
const crypto = require("crypto");

const SANDBOX_URL = "https://sandbox.dev.business.mamopay.com/manage_api/v1";
const PRODUCTION_URL = "https://business.mamopay.com/manage_api/v1";

const baseUrl = () => String(process.env.MAMO_BASE_URL || SANDBOX_URL).trim().replace(/\/+$/, "");
const configured = () => !!String(process.env.MAMO_API_KEY || "").trim();
const isProduction = () => baseUrl() === PRODUCTION_URL;

function refusal(status, code, extra = {}) {
  return Object.assign(new Error(code), { status, code, ...extra });
}

async function call(method, path, body, { idempotencyKey, timeoutMs = 20000 } = {}) {
  if (!configured()) throw refusal(503, "mamo_not_configured");
  const headers = { Authorization: `Bearer ${String(process.env.MAMO_API_KEY).trim()}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey);
  let res;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw refusal(502, "mamo_unreachable", { detail: e?.message || String(e) });
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    // Branch on error_code, never on the message text (Mamo's own advice).
    const mamoCode = (json && json.error_code) || `HTTP_${res.status}`;
    const msg = (json && (Array.isArray(json.messages) ? json.messages.join("; ") : json.message)) || text.slice(0, 300);
    throw refusal(res.status === 429 ? 429 : 502, "mamo_error", {
      mamoStatus: res.status, mamoCode, detail: `${method} ${path} → ${res.status} ${mamoCode}: ${msg}`,
    });
  }
  return json;
}

const enc = encodeURIComponent;

const mamo = {
  configured,
  isProduction,
  baseUrl,
  me: () => call("GET", "/me"),
  createSubscription: (body, key) => call("POST", "/subscriptions", body, { idempotencyKey: key }),
  createLink: (body, key) => call("POST", "/links", body, { idempotencyKey: key }),
  cancelSubscription: (id) => call("DELETE", `/subscriptions/${enc(id)}`),
  subscriptionPayments: (id) => call("GET", `/subscriptions/${enc(id)}/payments`),
  subscribers: (id) => call("GET", `/subscriptions/${enc(id)}/subscribers`),
  getPayment: (id) => call("GET", `/payments/${enc(id)}`),
  listWebhooks: () => call("GET", "/webhooks"),
  createWebhook: (body) => call("POST", "/webhooks", body),
  deleteWebhook: (id) => call("DELETE", `/webhooks/${enc(id)}`),
};

/* Mamo-Signature = hex HMAC-SHA256(signing_secret, raw body). Raw BYTES —
   a re-serialised JSON body would not match. Constant-time compare. */
function verifySignature(rawBody, header, secret) {
  if (!secret || !header || !Buffer.isBuffer(rawBody)) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header).trim().toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* Same-length constant-time string compare (the Authorization header). */
function safeEqual(x, y) {
  const a = Buffer.from(String(x || ""));
  const b = Buffer.from(String(y || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* Mamo dates come in three shapes: "YYYY-MM-DD-HH-MM-SS" (UAE time),
   "DD/MM/YYYY" (next_payment_date on webhooks) and "YYYY-MM-DD". → ISO day. */
function mamoDay(v) {
  const s = String(v || "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

/* "2023-12-25-14-38-53" (UAE, +04:00) → ISO timestamp. */
function mamoTimestamp(v) {
  const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+04:00`;
}

module.exports = { mamo, verifySignature, safeEqual, mamoDay, mamoTimestamp, SANDBOX_URL, PRODUCTION_URL };
