/* Card subscriptions (Mamo) — end-to-end against a REAL Postgres with Mamo
   faked at the fetch() level. Never run against Neon:
     $env:TEST_DATABASE_URL = "postgres://tester@localhost:55432/ip_test"; node --test test/
   The suite refuses any URL that is not on localhost. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const URL_ = process.env.TEST_DATABASE_URL || "";
const LOCAL = /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(URL_);

process.env.MAMO_API_KEY = "sk-test-key";
process.env.MAMO_BASE_URL = "https://sandbox.dev.business.mamopay.com/manage_api/v1";
process.env.MAMO_WEBHOOK_SECRET = "a".repeat(64);
process.env.MAMO_WEBHOOK_AUTH = "Bearer hook-token-123";
process.env.DATABASE_URL = URL_; // never the real one

const { verifySignature, mamoDay } = require("../utils/mamoClient.cjs");
const mb = require("../utils/mamoBilling.cjs");

/* ---------- pure rules (no database) ---------- */

test("signature: HMAC-SHA256 of the raw body, hex", () => {
  const body = Buffer.from('{"id":"PAY-1","status":"captured"}');
  const sig = crypto.createHmac("sha256", "s3cret").update(body).digest("hex");
  assert.equal(verifySignature(body, sig, "s3cret"), true);
  assert.equal(verifySignature(body, sig.toUpperCase(), "s3cret"), true);
  assert.equal(verifySignature(Buffer.from('{"id":"PAY-1","status":"failed"}'), sig, "s3cret"), false);
  assert.equal(verifySignature(body, "", "s3cret"), false);
  assert.equal(verifySignature(body, sig, ""), false);
});

test("dates: Mamo's three shapes", () => {
  assert.equal(mamoDay("2026-12-25-14-38-53"), "2026-12-25");
  assert.equal(mamoDay("03/02/2026"), "2026-02-03");
  assert.equal(mamoDay("2026-04-19"), "2026-04-19");
  assert.equal(mamoDay("-"), null);
  assert.equal(mb.addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(mb.addDays(mb.addMonths("2026-01-15", 12), -1), "2027-01-14");
});

test("offer: one branch = the two packages, more = contact, custom wins, exempt = nothing", () => {
  assert.deepEqual(mb.offerFor({ branches: 1 }).packages.map((p) => [p.term, p.months, p.monthly]), [["12", 12, 300], ["6", 6, 350]]);
  assert.equal(mb.offerFor({ branches: 3 }).kind, "contact");
  const c = mb.offerFor({ branches: 3, custom_monthly: 900, custom_months: 12 });
  assert.equal(c.kind, "custom");
  assert.equal(c.packages[0].monthly, 900);
  assert.equal(mb.offerFor({ branches: 1, billing_exempt: true }).kind, "exempt");
  assert.equal(mb.packageFor({ branches: 3 }, "12"), null);
});

test("state of a payment", () => {
  assert.equal(mb.stateOf({ status: "captured", refund_status: "No refund" }), "captured");
  assert.equal(mb.stateOf({ status: "captured", refund_status: "success", refund_amount: 300, amount: 300 }), "refunded");
  assert.equal(mb.stateOf({ status: "captured", refund_status: "success", refund_amount: 50, amount: 300 }), "partially_refunded");
  assert.equal(mb.stateOf({ status: "failed" }), "failed");
  assert.equal(mb.stateOf({ status: "card_verified" }), "card_verified");
  assert.equal(mb.stateOf({ status: "authorized" }), null);
});

/* ---------- with a database ---------- */

test("database flow", { skip: !LOCAL && "TEST_DATABASE_URL (localhost) not set" }, async (t) => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: URL_ });
  t.after(() => pool.end());

  /* Fake Mamo: every call recorded; payments served from `payments`. */
  const calls = [];
  const payments = new Map();
  let failNextCancel = false;
  let n = 0;
  global.fetch = async (url, opt = {}) => {
    const path = String(url).replace(process.env.MAMO_BASE_URL, "");
    const body = opt.body ? JSON.parse(opt.body) : null;
    calls.push({ method: opt.method, path, body, headers: opt.headers });
    const reply = (status, obj) => ({ ok: status < 300, status, text: async () => (obj == null ? "" : JSON.stringify(obj)) });
    if (opt.method === "POST" && path === "/subscriptions") {
      n += 1;
      return reply(201, { identifier: `MPB-SUB-T${n}`, frequency: "month", frequency_interval: 1, payment_quantity: body.payment_quantity, monthly_start_date: body.monthly_start_date ?? null });
    }
    if (opt.method === "POST" && path === "/links") {
      return reply(201, { id: `MB-LINK-T${n}`, payment_url: `https://sandbox.dev.business.mamopay.com/pay/x-${n}`, subscription: { identifier: body.subscription_id } });
    }
    if (opt.method === "DELETE" && path.startsWith("/subscriptions/")) {
      if (failNextCancel) { failNextCancel = false; return reply(500, { error_code: "SERVER_ERROR", messages: ["boom"] }); }
      return reply(200, { success: true });
    }
    if (opt.method === "GET" && path.startsWith("/payments/")) {
      const p = payments.get(decodeURIComponent(path.slice(10)));
      return p ? reply(200, p) : reply(404, { error_code: "NOT_FOUND" });
    }
    if (opt.method === "GET" && /^\/subscriptions\/[^/]+\/payments$/.test(path)) {
      const id = decodeURIComponent(path.split("/")[2]);
      return reply(200, [...payments.values()].filter((p) => p.subscription_id === id));
    }
    return reply(404, { error_code: "NOT_FOUND" });
  };

  // Fresh schema: the real migrations.
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const password = require("../utils/password.cjs");
  await require("../db/schema.cjs")({ pool, genSalt: password.genSalt, hashPw: password.hashPw });
  await require("../db/mamoSchema.cjs")(pool);

  // Routes into a fake app, so the real handlers run.
  const routes = {};
  const fakeApp = {};
  for (const m of ["get", "post", "put", "patch", "delete"]) {
    fakeApp[m] = (path, ...h) => { routes[`${m.toUpperCase()} ${path}`] = h.flat(); };
  }
  fakeApp.use = () => {};
  const { requireAuthStrict, requireSuperAdmin } = require("../utils/requireAuth.cjs");
  const billing = require("../routes/billing.cjs")(fakeApp, { pool, requireAuthStrict, requireSuperAdmin });
  const { clearAccessCache, isReadOnly } = require("../utils/billingGate.cjs");
  const alerts = [];
  const ctx = { pool, issueInvoice: billing.issueInvoice, clearAccessCache, raiseAlert: async (_p, a) => alerts.push(a) };
  const { registerMamoWebhook, registerMamoBillingRoutes } = require("../routes/mamoBilling.cjs");
  registerMamoWebhook(fakeApp, { pool, billingCtx: ctx });
  registerMamoBillingRoutes(fakeApp, { pool, requireAuthStrict, requireSuperAdmin, billingCtx: ctx });

  async function run(key, { user = null, body = {}, headers = {}, rawBody = null } = {}) {
    const handlers = routes[key];
    assert.ok(handlers, `route ${key}`);
    const req = { method: key.split(" ")[0], user, body: rawBody ?? body, headers, query: {}, params: {}, socket: {} };
    const res = {
      statusCode: 200, payload: undefined, headers: {},
      status(c) { this.statusCode = c; return this; },
      json(o) { this.payload = o; return this; },
      set(k, v) { this.headers[k] = v; return this; },
    };
    for (const h of handlers) {
      let advanced = false;
      await h(req, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return res;
  }
  const deliver = (payload, { sign = true, auth = process.env.MAMO_WEBHOOK_AUTH } = {}) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const headers = { authorization: auth };
    if (sign) headers["mamo-signature"] = crypto.createHmac("sha256", process.env.MAMO_WEBHOOK_SECRET).update(raw).digest("hex");
    return run("POST /api/billing/webhook", { rawBody: raw, headers });
  };
  const sql = async (q, v) => (await pool.query(q, v)).rows;
  const today = mb.uaeToday();

  // Company 1 = exempt (first run of the column). Company 2 = a trial, one branch, lapsed.
  const [c1] = await sql(`SELECT id, billing_exempt FROM companies ORDER BY id LIMIT 1`);
  assert.equal(c1.id, 1);
  assert.equal(c1.billing_exempt, true);
  const [{ id: cid }] = await sql(
    `INSERT INTO companies (name, status, is_trial, branches, start_date, end_date, contact_email)
     VALUES ('Test Bakery', 'trial', true, 1, $1::date - 40, $1::date - 10, 'owner@bakery.test') RETURNING id`, [today]);
  const admin = { companyId: cid, isAdmin: true, username: "bakery-admin" };

  await t.test("lapsed trial is read-only; exempt company never is", async () => {
    assert.equal(await isReadOnly(pool, cid), true);
    await pool.query(`UPDATE companies SET end_date = $1::date - 400, status='expired' WHERE id = 1`, [today]);
    assert.equal(await isReadOnly(pool, 1), false);
  });

  await t.test("exempt company: no checkout", async () => {
    const r = await run("POST /api/billing/checkout", { user: { companyId: 1, isAdmin: true }, body: { term: "12" } });
    assert.equal(r.statusCode, 409);
    assert.equal(r.payload.error, "billing_exempt");
    const s = await run("GET /api/billing/status", { user: { companyId: 1 } });
    assert.equal(s.payload.exempt, true);
  });

  await t.test("non-admin cannot check out; bad term refused", async () => {
    assert.equal((await run("POST /api/billing/checkout", { user: { companyId: cid }, body: { term: "12" } })).statusCode, 403);
    assert.equal((await run("POST /api/billing/checkout", { user: admin, body: { term: "24" } })).statusCode, 400);
  });

  let subRow;
  await t.test("checkout: subscription (monthly × 12) + inline link at 300", async () => {
    const r = await run("POST /api/billing/checkout", { user: admin, body: { term: "12", lang: "ar" } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
    assert.match(r.payload.url, /mamopay\.com\/pay\//);
    const sub = calls.find((c) => c.path === "/subscriptions");
    assert.deepEqual(sub.body, { frequency: "monthly", frequency_interval: 1, payment_quantity: 12 });
    const link = calls.find((c) => c.path === "/links");
    assert.equal(link.body.amount, 300);
    assert.equal(link.body.link_type, "inline");
    assert.equal(link.body.subscription_id, "MPB-SUB-T1");
    assert.equal(link.body.lang, "ar");
    assert.equal(link.body.processing_fee_percentage, undefined); // owner pays the fee by default
    assert.ok(link.headers["Idempotency-Key"]);
    [subRow] = await sql(`SELECT * FROM mamo_subscriptions WHERE company_id=$1`, [cid]);
    assert.equal(subRow.status, "pending");
    // Same checkout again: same link, no second subscription.
    const again = await run("POST /api/billing/checkout", { user: admin, body: { term: "12" } });
    assert.equal(again.payload.reused, true);
    assert.equal(calls.filter((c) => c.path === "/subscriptions").length, 1);
  });

  const pay1 = {
    id: "PAY-A1", status: "captured", amount: 300, amount_currency: "AED", refund_status: "No refund", refund_amount: 0,
    created_date: `${today}-10-00-00`, subscription_id: "MPB-SUB-T1", payment_link_id: "MB-LINK-T1",
    customer_details: { email: "owner@bakery.test" }, custom_data: {}, event_type: "payment.succeeded", next_payment_date: null,
  };

  await t.test("webhook: unsigned / wrong auth refused, ping answered", async () => {
    payments.set(pay1.id, pay1);
    assert.equal((await deliver(pay1, { sign: false })).statusCode, 401);
    assert.equal((await deliver(pay1, { auth: "Bearer wrong" })).statusCode, 401);
    assert.equal((await deliver({ ping: "pong" })).statusCode, 200);
    const [{ n: none }] = await sql(`SELECT COUNT(*)::int AS n FROM mamo_payments`);
    assert.equal(none, 0);
  });

  await t.test("first payment: active, month 1 invoiced + paid, company paying with 7 days grace", async () => {
    const r = await deliver(pay1);
    assert.equal(r.statusCode, 200);
    const [s] = await sql(`SELECT *, to_char(current_period_end,'YYYY-MM-DD') pe, to_char(commitment_end,'YYYY-MM-DD') ce FROM mamo_subscriptions WHERE id=$1`, [subRow.id]);
    assert.equal(s.status, "active");
    assert.equal(s.payments_count, 1);
    assert.equal(s.pe, mb.addDays(mb.addMonths(today, 1), -1));
    assert.equal(s.ce, mb.addDays(mb.addMonths(today, 12), -1));
    const [c] = await sql(`SELECT is_trial, grace_days, status, to_char(end_date,'YYYY-MM-DD') e FROM companies WHERE id=$1`, [cid]);
    assert.equal(c.is_trial, false);
    assert.equal(c.grace_days, 7);
    assert.equal(c.e, s.pe);
    assert.equal(c.status, "active");
    const inv = await sql(`SELECT status, amount::float, kind, payment_ref FROM invoices WHERE company_id=$1`, [cid]);
    assert.equal(inv.length, 1);
    assert.deepEqual(inv[0], { status: "paid", amount: 300, kind: "mamo", payment_ref: "mamo:PAY-A1" });
    assert.equal(await isReadOnly(pool, cid), false);
  });

  await t.test("the same delivery again (Mamo retry) changes nothing", async () => {
    await deliver(pay1);
    await deliver({ ...pay1, event_type: "subscription.succeeded" });
    const [{ n }] = await sql(`SELECT COUNT(*)::int n FROM invoices WHERE company_id=$1`, [cid]);
    assert.equal(n, 1);
    const [s] = await sql(`SELECT payments_count FROM mamo_subscriptions WHERE id=$1`, [subRow.id]);
    assert.equal(s.payments_count, 1);
  });

  await t.test("a running commitment cannot be cancelled by the customer, nor re-bought", async () => {
    const r = await run("POST /api/billing/cancel", { user: admin });
    assert.equal(r.payload.error, "commitment_active");
    const b = await run("POST /api/billing/checkout", { user: admin, body: { term: "6" } });
    assert.equal(b.payload.error, "renewal_not_open_yet");
  });

  await t.test("renewal failed → past_due; a later success clears it and pays the NEXT month", async () => {
    const failed = { ...pay1, id: "PAY-A2", status: "failed", error_code: "DECLINED", error_message: "Insufficient funds", created_date: `${mb.addMonths(today, 1)}-09-00-00`, event_type: "subscription.failed" };
    payments.set(failed.id, failed);
    await deliver(failed);
    let [s] = await sql(`SELECT status, past_due_since, last_error FROM mamo_subscriptions WHERE id=$1`, [subRow.id]);
    assert.equal(s.status, "past_due");
    assert.ok(s.past_due_since);
    const st = await run("GET /api/billing/status", { user: { companyId: cid } });
    assert.equal(st.payload.current.status, "past_due");
    assert.equal(st.payload.current.lastError, "Insufficient funds");
    const ok2 = { ...pay1, id: "PAY-A3", created_date: `${mb.addMonths(today, 1)}-15-00-00`, event_type: "subscription.succeeded", next_payment_date: "01/01/2030" };
    payments.set(ok2.id, ok2);
    await deliver(ok2);
    [s] = await sql(`SELECT status, payments_count, past_due_since, to_char(current_period_end,'YYYY-MM-DD') pe FROM mamo_subscriptions WHERE id=$1`, [subRow.id]);
    assert.equal(s.status, "active");
    assert.equal(s.payments_count, 2);
    assert.equal(s.past_due_since, null);
    assert.equal(s.pe, mb.addDays(mb.addMonths(today, 2), -1));
    // A stale failure delivered late does not put it back.
    await deliver({ ...failed, id: "PAY-A0", created_date: `${today}-09-00-00` });
    [s] = await sql(`SELECT status FROM mamo_subscriptions WHERE id=$1`, [subRow.id]);
    assert.equal(s.status, "active");
  });

  await t.test("refund: that month's invoice is reversed and voided, end date back", async () => {
    const [before] = await sql(`SELECT to_char(end_date,'YYYY-MM-DD') e FROM companies WHERE id=$1`, [cid]);
    const ref = { ...pay1, id: "PAY-A3", created_date: `${mb.addMonths(today, 1)}-15-00-00`, refund_status: "success", refund_amount: 300, event_type: "payment.refunded" };
    payments.set(ref.id, ref);
    await deliver(ref);
    const inv = await sql(
      `SELECT i.status, i.notes FROM invoices i JOIN mamo_payments p ON p.invoice_id = i.id
        WHERE p.mamo_payment_id='PAY-A3' AND p.state='captured'`);
    assert.equal(inv[0].status, "void");
    assert.match(inv[0].notes, /Refunded through Mamo \(PAY-A3\)/);
    const [after] = await sql(`SELECT to_char(end_date,'YYYY-MM-DD') e FROM companies WHERE id=$1`, [cid]);
    assert.equal(before.e, mb.addDays(mb.addMonths(today, 2), -1));
    assert.equal(after.e, mb.addDays(mb.addMonths(today, 1), -1));
  });

  await t.test("reconcile: a payment whose webhook was lost is picked up", async () => {
    const lost = { ...pay1, id: "PAY-A4", created_date: `${mb.addMonths(today, 2)}-08-00-00`, event_type: "subscription.succeeded" };
    payments.set(lost.id, lost);
    const out = await mb.reconcileSubscription(ctx, subRow.id);
    assert.equal(out.ok, true);
    assert.ok(out.applied >= 1);
    const [{ n }] = await sql(`SELECT COUNT(*)::int n FROM invoices WHERE company_id=$1 AND payment_ref='mamo:PAY-A4' AND status='paid'`, [cid]);
    assert.equal(n, 1);
    const again = await mb.reconcileSubscription(ctx, subRow.id);
    assert.equal(again.applied, 0);
  });

  await t.test("renewal window: 20 days left → checkout opens, first charge on the day after the end", async () => {
    const end = mb.addDays(today, 20);
    await pool.query(`UPDATE mamo_subscriptions SET commitment_end=$2 WHERE id=$1`, [subRow.id, end]);
    const st = await run("GET /api/billing/status", { user: { companyId: cid } });
    assert.equal(st.payload.renew.open, true);
    assert.equal(st.payload.renew.notice, true);
    const r = await run("POST /api/billing/checkout", { user: admin, body: { term: "6" } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
    const sub = calls.filter((c) => c.path === "/subscriptions").pop();
    assert.equal(sub.body.payment_quantity, 6);
    assert.equal(sub.body.monthly_start_date, Number(mb.addDays(end, 1).slice(8, 10)));
    const [ren] = await sql(`SELECT status, renews_id, to_char(commitment_start,'YYYY-MM-DD') cs FROM mamo_subscriptions WHERE renews_id=$1`, [subRow.id]);
    assert.equal(ren.cs, mb.addDays(end, 1));
    await mb.raiseNotices(pool, ctx.raiseAlert);
    assert.ok(alerts.some((a) => a.dedupeKey === `billing:renew:${subRow.id}`));
  });

  await t.test("commitment just ended (grace days): a fresh checkout starts today, not a scheduled renewal", async () => {
    const [{ id: c4 }] = await sql(`INSERT INTO companies (name, status, branches) VALUES ('Lapsed Co', 'active', 1) RETURNING id`);
    await pool.query(
      `INSERT INTO mamo_subscriptions (company_id, term, months, monthly_amount, status, payments_count, commitment_start, commitment_end, current_period_end)
       VALUES ($1,'6',6,350,'completed',6,$2,$3,$3)`, [c4, mb.addMonths(today, -6), mb.addDays(today, -2)]
    );
    const st = await run("GET /api/billing/status", { user: { companyId: c4 } });
    assert.equal(st.payload.renew.open, true);
    assert.equal(st.payload.renew.lapsed, true);
    const r = await run("POST /api/billing/checkout", { user: { companyId: c4, isAdmin: true }, body: { term: "12" } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.payload));
    assert.equal(calls.filter((c) => c.path === "/subscriptions").pop().body.monthly_start_date, undefined);
    const [n] = await sql(`SELECT renews_id, commitment_start FROM mamo_subscriptions WHERE company_id=$1 AND status='pending'`, [c4]);
    assert.equal(n.renews_id, null);
  });

  await t.test("multi-branch company: contact us, then the owner's custom package", async () => {
    const [{ id: big }] = await sql(`INSERT INTO companies (name, status, branches) VALUES ('Big Chain', 'active', 4) RETURNING id`);
    const u = { companyId: big, isAdmin: true };
    assert.equal((await run("POST /api/billing/checkout", { user: u, body: { term: "12" } })).payload.error, "custom_package_required");
    await pool.query(`UPDATE companies SET custom_monthly=1100, custom_months=12 WHERE id=$1`, [big]);
    const r = await run("POST /api/billing/checkout", { user: u, body: { term: "custom" } });
    assert.equal(r.statusCode, 200);
    assert.equal(calls.filter((c) => c.path === "/links").pop().body.amount, 1100);
  });

  await t.test("fee on the customer: processing_fee_percentage sent, fee line on the invoice", async () => {
    await mb.saveSettings(pool, { feePayer: "customer", feePct: 2.5 }, "owner");
    const [{ id: c3 }] = await sql(`INSERT INTO companies (name, status, branches) VALUES ('Cafe', 'active', 1) RETURNING id`);
    const r = await run("POST /api/billing/checkout", { user: { companyId: c3, isAdmin: true }, body: { term: "6" } });
    assert.equal(r.statusCode, 200);
    const link = calls.filter((c) => c.path === "/links").pop();
    assert.equal(link.body.processing_fee_percentage, 2.5);
    const [s3] = await sql(`SELECT mamo_subscription_id, mamo_link_id FROM mamo_subscriptions WHERE company_id=$1`, [c3]);
    const p = { ...pay1, id: "PAY-C1", amount: 358.75, subscription_id: s3.mamo_subscription_id, payment_link_id: s3.mamo_link_id };
    payments.set(p.id, p);
    await deliver(p);
    const [inv] = await sql(`SELECT amount::float, lines FROM invoices WHERE company_id=$1`, [c3]);
    assert.equal(inv.amount, 358.75);
    assert.equal(inv.lines.length, 2);
    await mb.saveSettings(pool, { feePayer: "owner", feePct: 0 }, "owner");
  });

  await t.test("erasing a company cancels at Mamo first; if Mamo fails nothing is deleted", async () => {
    const { eraseCompany } = require("../utils/deleteCompany.cjs");
    failNextCancel = true;
    await assert.rejects(() => eraseCompany(pool, cid), /mamo cancel/);
    const [{ n: still }] = await sql(`SELECT COUNT(*)::int n FROM companies WHERE id=$1`, [cid]);
    assert.equal(still, 1);
    const before = calls.filter((c) => c.method === "DELETE").length;
    const out = await eraseCompany(pool, cid);
    assert.ok(out);
    assert.ok(calls.filter((c) => c.method === "DELETE").length > before);
    const [{ n: gone }] = await sql(`SELECT COUNT(*)::int n FROM mamo_subscriptions WHERE company_id=$1`, [cid]);
    assert.equal(gone, 0);
  });

  await t.test("trial sweep never erases a trial that has a card subscription", async () => {
    const [{ id: tr }] = await sql(
      `INSERT INTO companies (name, status, is_trial, branches, end_date) VALUES ('Old Trial', 'trial', true, 1, $1::date - 30) RETURNING id`, [today]);
    await pool.query(`INSERT INTO mamo_subscriptions (company_id, term, months, monthly_amount, status) VALUES ($1,'12',12,300,'pending')`, [tr]);
    const due = await sql(
      `SELECT id FROM companies WHERE is_trial AND id > 1 AND end_date IS NOT NULL AND NOT billing_exempt
          AND end_date < CURRENT_DATE - 3
          AND NOT EXISTS (SELECT 1 FROM mamo_subscriptions s WHERE s.company_id = companies.id
                           AND (s.status IN ('pending','scheduled','active','past_due','completed') OR s.payments_count > 0))`);
    assert.equal(due.some((r) => r.id === tr), false);
  });
});
