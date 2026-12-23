/* ============================================================
   Card subscriptions through Mamo — routes. Rules: utils/mamoBilling.cjs.

   Webhook (Mamo → us; registered BEFORE express.json — needs the raw body):
     POST /api/billing/webhook

   Company (its own company only — the token's companyId):
     GET  /api/billing/status         any account: package, state, next payment, payments
     POST /api/billing/checkout       admin: { term: "12" | "6" | "custom", lang } → { url }
     POST /api/billing/cancel         admin: drop an UNPAID checkout (a running commitment cannot be cancelled here)

   Platform owner (super-admin):
     GET  /api/billing/mamo/overview                    every company's card subscription
     GET  /api/billing/mamo/subscriptions/:id           one, with its payments
     POST /api/billing/mamo/subscriptions/:id/reconcile pull its payments from Mamo now
     POST /api/billing/mamo/subscriptions/:id/cancel    { reason } — cancels at Mamo
     PUT  /api/billing/mamo/companies/:id               { billing_exempt, custom_monthly, custom_months }
     GET  /api/billing/mamo/settings · PUT              { feePayer: owner|customer, feePct }
     GET  /api/billing/mamo/health                      key check (GET /me) + webhook config
     GET  /api/billing/mamo/webhooks · POST · DELETE /:id   registration (POST returns the signing secret ONCE)
     GET  /api/billing/mamo/webhook-log                 the last deliveries
============================================================ */
const express = require("express");
const { mamo, verifySignature, safeEqual } = require("../utils/mamoClient.cjs");
const mb = require("../utils/mamoBilling.cjs");
const { clearAccessCache, READ_ONLY_SQL } = require("../utils/billingGate.cjs");

const WEBHOOK_EVENTS = [
  "payment.succeeded", "payment.failed", "payment.card_verified",
  "subscription.succeeded", "subscription.failed", "payment.refunded",
];
const HANDLED = new Set(WEBHOOK_EVENTS);
const PUBLIC_APP = () => String(process.env.APP_PUBLIC_URL || "https://inspectpro-ae.netlify.app").trim().replace(/\/+$/, "");
const PUBLIC_API = () => String(process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");

function fail(res, e, where) {
  if (e?.status && e?.code) {
    if (e.detail) console.warn(`${where}: ${e.detail}`);
    return res.status(e.status).json({ ok: false, error: e.code, ...(e.mamoCode ? { mamoCode: e.mamoCode } : {}) });
  }
  console.error(`${where} ERROR:`, e?.message || e);
  return res.status(500).json({ ok: false, error: "server_error" });
}
const refusal = (status, code) => Object.assign(new Error(code), { status, code });

/* ---------------- webhook ---------------- */

/* Called from index.cjs BEFORE app.use(express.json()). */
function registerMamoWebhook(app, { pool, billingCtx }) {
  app.post("/api/billing/webhook", express.raw({ type: () => true, limit: "1mb" }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").slice(0, 200);
    let body = null;
    try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { body = null; }
    const log = (verified, outcome, companyId = null) =>
      pool.query(
        `INSERT INTO mamo_webhook_log (company_id, event_type, mamo_payment_id, verified, outcome, ip, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [companyId, String(body?.event_type || (body?.ping ? "ping" : "")).slice(0, 60), String(body?.id || "").slice(0, 80),
          verified, String(outcome).slice(0, 200), ip, JSON.stringify(body || { unparsed: raw.toString("utf8").slice(0, 2000) })]
      ).catch((e) => console.warn("[mamo] webhook log:", e.message));

    const authWanted = String(process.env.MAMO_WEBHOOK_AUTH || "").trim();
    const secret = String(process.env.MAMO_WEBHOOK_SECRET || "").trim();
    const authOk = !authWanted || safeEqual(String(req.headers.authorization || "").trim(), authWanted);

    // Registration test: {"ping":"pong"}, never signed.
    if (body && body.ping === "pong" && Object.keys(body).length === 1) {
      await log(authOk, authOk ? "ping" : "ping_bad_auth");
      return authOk ? res.json({ ok: true }) : res.status(401).json({ ok: false });
    }
    if (!body) { await log(false, "bad_json"); return res.status(400).json({ ok: false, error: "bad_json" }); }
    if (!authWanted && !secret) {
      await log(false, "not_configured");
      return res.status(503).json({ ok: false, error: "webhook_not_configured" });
    }
    const sigOk = !secret || verifySignature(raw, req.headers["mamo-signature"], secret);
    if (!authOk || !sigOk) {
      await log(false, !authOk ? "bad_auth" : "bad_signature");
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    const eventType = String(body.event_type || "");
    if (!HANDLED.has(eventType)) { await log(true, "ignored_event"); return res.json({ ok: true, ignored: true }); }
    try {
      // The delivery says WHICH payment; Mamo says what state it is in now.
      let p = body;
      if (body.id) {
        try { p = { ...(await mamo.getPayment(body.id)), event_type: eventType }; } catch (e) {
          console.warn("[mamo] webhook re-fetch failed, using the signed payload:", e.detail || e.message);
        }
      }
      const r = await mb.applyPayment(billingCtx, p, { source: "webhook", eventType });
      await log(true, r.outcome, r.companyId || null);
      return res.json({ ok: true });
    } catch (e) {
      console.error("[mamo] webhook processing failed:", e?.message || e);
      await log(true, `error: ${e?.message || e}`);
      return res.status(500).json({ ok: false }); // Mamo retries (5 times, ~30 min apart)
    }
  });
}

/* ---------------- the rest ---------------- */

function registerMamoBillingRoutes(app, deps) {
  const { pool, requireAuthStrict, requireSuperAdmin, billingCtx } = deps;
  const refuse = (_req, res) => res.status(403).json({ ok: false, error: "forbidden" });
  const strict = typeof requireAuthStrict === "function" ? requireAuthStrict : refuse;
  const superOnly = typeof requireSuperAdmin === "function" ? requireSuperAdmin : refuse;

  function companyAccount(req, res, next) {
    const id = Number(req.user?.companyId);
    if (!(Number.isInteger(id) && id > 0)) return res.status(403).json({ ok: false, error: "company_account_required" });
    req.companyId = id;
    return next();
  }
  const adminOnly = (req, res, next) => (req.user?.isAdmin ? next() : res.status(403).json({ ok: false, error: "admin_required" }));
  const owner = [strict, superOnly];

  async function loadCompany(db, id) {
    const q = await db.query(
      `SELECT c.id, c.name, c.branches, c.is_trial, c.status, c.billing_exempt, c.contact_name, c.contact_email, c.contact_phone,
              c.custom_monthly::float AS custom_monthly, c.custom_months, c.grace_days, c.disabled_at,
              to_char(c.end_date, 'YYYY-MM-DD') AS end_date, ${READ_ONLY_SQL} AS read_only
         FROM companies c WHERE c.id = $1`,
      [id]
    );
    return q.rows[0] || null;
  }

  const subsOf = (db, companyId) => db.query(
    `SELECT ${mb.SUB_COLS} FROM mamo_subscriptions s WHERE s.company_id = $1 ORDER BY s.id DESC LIMIT 20`, [companyId]
  ).then((q) => q.rows);

  /* What the customer may see of a subscription row. */
  const publicSub = (s) => s && ({
    id: s.id, term: s.term, months: s.months, monthly: s.monthly_amount, currency: s.currency, status: s.status,
    feePayer: s.fee_payer, feePct: s.fee_pct, paymentsCount: s.payments_count,
    commitmentStart: s.commitment_start, commitmentEnd: s.commitment_end, paidUntil: s.current_period_end,
    nextPaymentDate: s.next_payment_date, pastDueSince: s.past_due_since, renewsId: s.renews_id,
    paymentUrl: s.status === "pending" ? s.payment_url : "", createdAt: s.created_at,
    lastError: s.status === "past_due" ? s.last_error : "",
  });

  /* Where a company stands, for the Billing page and the banner. */
  function summarize(company, subs, today = mb.uaeToday()) {
    const running = subs.find((s) => ["active", "past_due"].includes(s.status))
      || subs.find((s) => s.status === "completed" && s.commitment_end && s.commitment_end >= mb.addDays(today, -mb.GRACE_DAYS));
    const renewal = running ? subs.find((s) => s.renews_id === running.id && ["pending", "scheduled", "active", "past_due"].includes(s.status)) : null;
    const pending = subs.find((s) => s.status === "pending" && !s.renews_id) || null;
    let renew = { open: false };
    if (running && running.commitment_end && !(renewal && renewal.status !== "pending")) {
      const daysLeft = mb.daysBetween(today, running.commitment_end);
      // lapsed: the commitment already ended (inside the grace days) — a new
      // checkout starts a fresh commitment today instead of a scheduled renewal.
      const lapsed = running.status === "completed" && daysLeft < 1;
      renew = {
        notice: daysLeft <= mb.RENEWAL_NOTICE_DAYS, open: lapsed || (daysLeft >= 1 && daysLeft <= mb.RENEWAL_OPEN_DAYS),
        lapsed, daysLeft, opensOn: mb.addDays(running.commitment_end, -mb.RENEWAL_OPEN_DAYS), commitmentEnd: running.commitment_end,
      };
    }
    const pastDueDays = running?.status === "past_due" && running.past_due_since
      ? Math.floor((Date.now() - new Date(running.past_due_since).getTime()) / 86400000) : 0;
    return { running, renewal, pending, renew, pastDueDays };
  }

  app.get("/api/billing/status", strict, companyAccount, async (req, res) => {
    try {
      const company = await loadCompany(pool, req.companyId);
      if (!company) return res.status(404).json({ ok: false, error: "company_not_found" });
      res.set("Cache-Control", "no-store");
      if (company.billing_exempt) return res.json({ ok: true, exempt: true });
      const [subs, settings] = await Promise.all([subsOf(pool, req.companyId), mb.getSettings(pool)]);
      const sum = summarize(company, subs);
      const payments = (await pool.query(
        `SELECT p.id, p.state, p.amount::float AS amount, p.currency, p.paid_at, p.error_message,
                to_char(p.period_start, 'YYYY-MM-DD') AS period_start, to_char(p.period_end, 'YYYY-MM-DD') AS period_end,
                p.invoice_id, i.invoice_number, p.created_at
           FROM mamo_payments p LEFT JOIN invoices i ON i.id = p.invoice_id
          WHERE p.company_id = $1 AND p.state IN ('captured','failed','refunded')
          ORDER BY p.created_at DESC LIMIT 36`,
        [req.companyId]
      )).rows;
      return res.json({
        ok: true, exempt: false, configured: mamo.configured(), sandbox: !mamo.isProduction(),
        company: { name: company.name, branches: company.branches, isTrial: company.is_trial, endDate: company.end_date, readOnly: company.read_only },
        offer: mb.offerFor(company), fee: settings, graceDays: mb.GRACE_DAYS,
        current: publicSub(sum.running), renewal: publicSub(sum.renewal), pending: publicSub(sum.pending),
        renew: sum.renew, pastDueDays: sum.pastDueDays, payments,
      });
    } catch (e) { return fail(res, e, "GET /api/billing/status"); }
  });

  /* Open (or reuse) a checkout. A company with a running commitment may only
     RENEW, inside the renewal window; the new subscription starts charging
     the day after the old commitment ends. */
  app.post("/api/billing/checkout", strict, companyAccount, adminOnly, async (req, res) => {
    try {
      if (!mamo.configured()) throw refusal(503, "mamo_not_configured");
      const company = await loadCompany(pool, req.companyId);
      if (!company) throw refusal(404, "company_not_found");
      if (company.billing_exempt) throw refusal(409, "billing_exempt");
      if (company.disabled_at) throw refusal(403, "company_disabled");
      const offer = mb.offerFor(company);
      if (offer.kind === "contact") throw refusal(409, "custom_package_required");
      const pkg = mb.packageFor(company, req.body?.term);
      if (!pkg) throw refusal(400, "term_invalid");
      const lang = req.body?.lang === "ar" ? "ar" : "en";

      const subs = await subsOf(pool, req.companyId);
      const sum = summarize(company, subs);
      let renewsId = null;
      let startDay = null;
      if (sum.running) {
        if (sum.running.status === "past_due") throw refusal(409, "past_due");
        if (sum.renewal && sum.renewal.status !== "pending") throw refusal(409, "renewal_already_scheduled");
        if (!sum.renew.open) throw refusal(409, sum.renew.daysLeft > mb.RENEWAL_OPEN_DAYS ? "renewal_not_open_yet" : "already_subscribed");
        if (!sum.renew.lapsed) {
          renewsId = sum.running.id;
          startDay = mb.addDays(sum.running.commitment_end, 1);
        }
      }
      // The same checkout asked again (double tap, back button): hand back the open link.
      const reuse = subs.find((s) => s.status === "pending" && s.payment_url && s.term === pkg.term
        && (s.renews_id || null) === renewsId && Date.now() - new Date(s.created_at).getTime() < 24 * 3600 * 1000);
      if (reuse) return res.json({ ok: true, url: reuse.payment_url, reused: true });
      // Any other unpaid checkout of this company is closed first.
      for (const s of subs.filter((x) => x.status === "pending")) {
        await mb.cancelAtMamo(s).catch(() => {});
        await pool.query(`UPDATE mamo_subscriptions SET status='cancelled', cancelled_at=now(), cancelled_by='replaced', cancel_reason='replaced by a new checkout', updated_at=now() WHERE id=$1`, [s.id]);
      }

      const fee = await mb.getSettings(pool);
      const row = (await pool.query(
        `INSERT INTO mamo_subscriptions (company_id, term, months, monthly_amount, fee_payer, fee_pct, renews_id, commitment_start, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [req.companyId, pkg.term, pkg.months, pkg.monthly, fee.feePayer, fee.feePayer === "customer" ? fee.feePct : 0,
          renewsId, startDay, String(req.user?.username || "")]
      )).rows[0];

      try {
        const subBody = { frequency: "monthly", frequency_interval: 1, payment_quantity: pkg.months };
        if (startDay) subBody.monthly_start_date = Number(startDay.slice(8, 10));
        const msub = await mamo.createSubscription(subBody, `ip-sub-${row.id}`);
        const app = PUBLIC_APP();
        const linkBody = {
          title: `INSPECT PRO — ${pkg.months}-month plan`.slice(0, 50),
          description: `${pkg.monthly} AED / month · ${pkg.months} months · ${company.name}`.slice(0, 75),
          amount: pkg.monthly,
          amount_currency: "AED",
          link_type: "inline",
          subscription_id: msub.identifier,
          return_url: `${app}/my-billing?mamo=success&sub=${row.id}`,
          failure_return_url: `${app}/my-billing?mamo=failed&sub=${row.id}`,
          terms_and_conditions_url: `${app}/terms`,
          lang,
          send_customer_comms: true,
          external_id: `ip-sub-${row.id}`,
          custom_data: { sub: String(row.id), company: String(req.companyId) },
          payment_methods: ["card", "wallet"],
          internal_note: `company #${req.companyId} ${company.name}`.slice(0, 200),
        };
        if (fee.feePayer === "customer" && fee.feePct > 0) linkBody.processing_fee_percentage = fee.feePct;
        if (company.contact_email) linkBody.email = company.contact_email;
        const link = await mamo.createLink(linkBody, `ip-link-${row.id}`);
        if (!link?.payment_url || !link?.id) throw Object.assign(new Error("no payment_url"), { status: 502, code: "mamo_error" });
        // An unknown subscription_id would silently give a ONE-OFF link: refuse that.
        if (link.subscription && link.subscription.identifier && link.subscription.identifier !== msub.identifier) {
          throw Object.assign(new Error("subscription mismatch"), { status: 502, code: "mamo_error" });
        }
        await pool.query(
          `UPDATE mamo_subscriptions SET mamo_subscription_id=$2, mamo_link_id=$3, payment_url=$4, updated_at=now() WHERE id=$1`,
          [row.id, msub.identifier, link.id, link.payment_url]
        );
        return res.json({ ok: true, url: link.payment_url });
      } catch (e) {
        await pool.query(
          `UPDATE mamo_subscriptions SET status='cancelled', cancelled_at=now(), cancelled_by='system', cancel_reason=$2, last_error=$2, updated_at=now() WHERE id=$1`,
          [row.id, String(e.detail || e.message || e).slice(0, 500)]
        );
        throw e;
      }
    } catch (e) { return fail(res, e, "POST /api/billing/checkout"); }
  });

  /* The customer drops a checkout it never paid. A running commitment is
     NOT cancellable here — that is the contract (the owner can). */
  app.post("/api/billing/cancel", strict, companyAccount, adminOnly, async (req, res) => {
    try {
      const subs = await subsOf(pool, req.companyId);
      const pending = subs.filter((s) => s.status === "pending");
      if (!pending.length) {
        const running = subs.find((s) => ["active", "past_due", "scheduled"].includes(s.status));
        throw refusal(409, running ? "commitment_active" : "nothing_to_cancel");
      }
      for (const s of pending) {
        await mb.cancelAtMamo(s);
        await pool.query(
          `UPDATE mamo_subscriptions SET status='cancelled', cancelled_at=now(), cancelled_by=$2, cancel_reason='checkout dropped by the customer', updated_at=now() WHERE id=$1`,
          [s.id, String(req.user?.username || "")]
        );
      }
      return res.json({ ok: true, cancelled: pending.length });
    } catch (e) { return fail(res, e, "POST /api/billing/cancel"); }
  });

  /* ---------------- owner ---------------- */

  app.get("/api/billing/mamo/overview", ...owner, async (req, res) => {
    try {
      const companies = (await pool.query(
        `SELECT c.id, c.name, c.branches, c.is_trial, c.status, c.billing_exempt, c.custom_monthly::float AS custom_monthly,
                c.custom_months, c.grace_days, to_char(c.end_date, 'YYYY-MM-DD') AS end_date, ${READ_ONLY_SQL} AS read_only
           FROM companies c ORDER BY c.id`
      )).rows;
      const subs = (await pool.query(`SELECT ${mb.SUB_COLS} FROM mamo_subscriptions s ORDER BY s.id DESC`)).rows;
      const byCompany = new Map();
      for (const s of subs) {
        if (!byCompany.has(s.company_id)) byCompany.set(s.company_id, []);
        byCompany.get(s.company_id).push(s);
      }
      const out = companies.map((c) => {
        const list = byCompany.get(c.id) || [];
        const sum = summarize(c, list);
        return { ...c, offer: mb.offerFor(c).kind, current: sum.running || null, renewal: sum.renewal || null,
          pending: sum.pending || null, renew: sum.renew, pastDueDays: sum.pastDueDays, subscriptions: list.length };
      });
      return res.json({ ok: true, configured: mamo.configured(), sandbox: !mamo.isProduction(), companies: out, settings: await mb.getSettings(pool) });
    } catch (e) { return fail(res, e, "GET /api/billing/mamo/overview"); }
  });

  app.get("/api/billing/mamo/subscriptions/:id", ...owner, async (req, res) => {
    try {
      const s = (await pool.query(`SELECT ${mb.SUB_COLS} FROM mamo_subscriptions s WHERE s.id=$1`, [Number(req.params.id)])).rows[0];
      if (!s) throw refusal(404, "not_found");
      const payments = (await pool.query(
        `SELECT id, mamo_payment_id, state, event_type, amount::float AS amount, currency, paid_at, invoice_id, error_code, error_message,
                to_char(period_start,'YYYY-MM-DD') AS period_start, to_char(period_end,'YYYY-MM-DD') AS period_end, source, created_at
           FROM mamo_payments WHERE subscription_id=$1 ORDER BY created_at DESC`, [s.id]
      )).rows;
      return res.json({ ok: true, subscription: s, payments });
    } catch (e) { return fail(res, e, "GET /api/billing/mamo/subscriptions/:id"); }
  });

  app.post("/api/billing/mamo/subscriptions/:id/reconcile", ...owner, async (req, res) => {
    try {
      const out = await mb.reconcileSubscription(billingCtx, Number(req.params.id));
      if (!out.ok) throw refusal(404, out.error);
      return res.json(out);
    } catch (e) { return fail(res, e, "POST reconcile"); }
  });

  app.post("/api/billing/mamo/subscriptions/:id/cancel", ...owner, async (req, res) => {
    try {
      const s = (await pool.query(`SELECT ${mb.SUB_COLS} FROM mamo_subscriptions s WHERE s.id=$1`, [Number(req.params.id)])).rows[0];
      if (!s) throw refusal(404, "not_found");
      if (!mb.OPEN_STATUSES.includes(s.status)) throw refusal(409, "not_open");
      await mb.cancelAtMamo(s);
      await pool.query(
        `UPDATE mamo_subscriptions SET status='cancelled', cancelled_at=now(), cancelled_by=$2, cancel_reason=$3, updated_at=now() WHERE id=$1`,
        [s.id, String(req.user?.username || "owner"), String(req.body?.reason || "cancelled by the owner").slice(0, 300)]
      );
      clearAccessCache(s.company_id);
      return res.json({ ok: true });
    } catch (e) { return fail(res, e, "POST cancel (owner)"); }
  });

  app.put("/api/billing/mamo/companies/:id", ...owner, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const b = req.body || {};
      const sets = [];
      const vals = [id];
      if (Object.prototype.hasOwnProperty.call(b, "billing_exempt")) { vals.push(!!b.billing_exempt); sets.push(`billing_exempt=$${vals.length}`); }
      if (Object.prototype.hasOwnProperty.call(b, "custom_monthly") || Object.prototype.hasOwnProperty.call(b, "custom_months")) {
        const m = b.custom_monthly === "" || b.custom_monthly == null ? null : Number(b.custom_monthly);
        const n = b.custom_months === "" || b.custom_months == null ? null : Number(b.custom_months);
        if ((m == null) !== (n == null)) throw refusal(400, "custom_both_or_neither");
        if (m != null && !(Number.isFinite(m) && m >= 2 && m <= 1000000)) throw refusal(400, "custom_monthly_invalid");
        if (n != null && !(Number.isInteger(n) && n >= 1 && n <= 36)) throw refusal(400, "custom_months_invalid");
        vals.push(m == null ? null : mb.round2(m)); sets.push(`custom_monthly=$${vals.length}`);
        vals.push(n); sets.push(`custom_months=$${vals.length}`);
      }
      if (!sets.length) throw refusal(400, "nothing_to_change");
      const q = await pool.query(`UPDATE companies SET ${sets.join(", ")}, updated_at=now() WHERE id=$1 RETURNING id`, vals);
      if (!q.rowCount) throw refusal(404, "company_not_found");
      clearAccessCache(id);
      return res.json({ ok: true });
    } catch (e) { return fail(res, e, "PUT /api/billing/mamo/companies/:id"); }
  });

  app.get("/api/billing/mamo/settings", ...owner, async (_req, res) => {
    try { return res.json({ ok: true, settings: await mb.getSettings(pool) }); } catch (e) { return fail(res, e, "GET mamo settings"); }
  });
  app.put("/api/billing/mamo/settings", ...owner, async (req, res) => {
    try { return res.json({ ok: true, settings: await mb.saveSettings(pool, req.body, req.user?.username) }); } catch (e) { return fail(res, e, "PUT mamo settings"); }
  });

  app.get("/api/billing/mamo/health", ...owner, async (_req, res) => {
    const out = {
      ok: true, configured: mamo.configured(), baseUrl: mamo.baseUrl(), production: mamo.isProduction(),
      webhookAuthSet: !!String(process.env.MAMO_WEBHOOK_AUTH || "").trim(),
      webhookSecretSet: !!String(process.env.MAMO_WEBHOOK_SECRET || "").trim(),
      webhookUrl: PUBLIC_API() ? `${PUBLIC_API()}/api/billing/webhook` : "",
    };
    if (out.configured) {
      try { out.account = await mamo.me(); } catch (e) { out.account = null; out.error = e.mamoCode || e.code; }
    }
    return res.json(out);
  });

  app.get("/api/billing/mamo/webhooks", ...owner, async (_req, res) => {
    try { return res.json({ ok: true, webhooks: await mamo.listWebhooks() }); } catch (e) { return fail(res, e, "GET mamo webhooks"); }
  });

  /* Registers our webhook. The signing secret comes back ONCE: it is shown
     to the owner here and must be put in MAMO_WEBHOOK_SECRET (Render). */
  app.post("/api/billing/mamo/webhooks", ...owner, async (req, res) => {
    try {
      const url = String(req.body?.url || (PUBLIC_API() ? `${PUBLIC_API()}/api/billing/webhook` : "")).trim();
      if (!/^https:\/\/[^\s]+\/api\/billing\/webhook$/.test(url)) throw refusal(400, "webhook_url_invalid");
      const auth = String(process.env.MAMO_WEBHOOK_AUTH || "").trim();
      const body = { url, enabled_events: WEBHOOK_EVENTS };
      if (auth) body.auth_header = auth;
      const wh = await mamo.createWebhook(body);
      return res.json({ ok: true, webhook: { id: wh.id, url: wh.url, enabled_events: wh.enabled_events }, signing_secret: wh.signing_secret || null });
    } catch (e) { return fail(res, e, "POST mamo webhooks"); }
  });

  app.delete("/api/billing/mamo/webhooks/:id", ...owner, async (req, res) => {
    try { await mamo.deleteWebhook(req.params.id); return res.json({ ok: true }); } catch (e) { return fail(res, e, "DELETE mamo webhook"); }
  });

  app.get("/api/billing/mamo/webhook-log", ...owner, async (_req, res) => {
    try {
      const q = await pool.query(
        `SELECT id, company_id, received_at, event_type, mamo_payment_id, verified, outcome, ip FROM mamo_webhook_log ORDER BY id DESC LIMIT 200`
      );
      return res.json({ ok: true, log: q.rows });
    } catch (e) { return fail(res, e, "GET webhook log"); }
  });
}

module.exports = { registerMamoWebhook, registerMamoBillingRoutes, WEBHOOK_EVENTS };
