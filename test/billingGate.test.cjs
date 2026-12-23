/* Read-only gate (utils/billingGate.cjs) with real signed tokens.
     $env:TEST_DATABASE_URL = "postgres://tester@localhost:55432/ip_test"; node --test test/billingGate.test.cjs
   Run AFTER test/mamo.test.cjs (it builds the schema). Localhost only. */
const test = require("node:test");
const assert = require("node:assert/strict");

const URL_ = process.env.TEST_DATABASE_URL || "";
const LOCAL = /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(URL_);
process.env.AUTH_SECRET = "test-secret-for-gate";
process.env.DATABASE_URL = process.env.DATABASE_URL || URL_;

test("billing gate", { skip: !LOCAL && "TEST_DATABASE_URL (localhost) not set" }, async (t) => {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: URL_ });
  t.after(() => pool.end());
  const { signToken } = require("../utils/token.cjs");
  const { billingGate, clearAccessCache } = require("../utils/billingGate.cjs");
  const gate = billingGate(pool);

  const [{ id: lapsed }] = (await pool.query(
    `INSERT INTO companies (name, status, branches, end_date, grace_days) VALUES ('Lapsed', 'active', 1, CURRENT_DATE - 10, 7) RETURNING id`)).rows;
  const [{ id: grace }] = (await pool.query(
    `INSERT INTO companies (name, status, branches, end_date, grace_days) VALUES ('In grace', 'active', 1, CURRENT_DATE - 3, 7) RETURNING id`)).rows;
  clearAccessCache();

  async function hit(method, path, payload) {
    const req = { method, path, headers: payload ? { authorization: `Bearer ${signToken(payload)}` } : {} };
    let status = 200;
    let passed = false;
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    await gate(req, res, () => { passed = true; });
    return passed ? "next" : status;
  }

  await t.test("lapsed company: writes refused 402, reads pass, paying routes pass", async () => {
    const u = { uid: 1, companyId: lapsed };
    assert.equal(await hit("POST", "/api/reports", u), 402);
    assert.equal(await hit("DELETE", "/api/reports/5", u), 402);
    assert.equal(await hit("GET", "/api/reports", u), "next");
    assert.equal(await hit("POST", "/api/billing/checkout", u), "next");
    assert.equal(await hit("POST", "/api/my-billing/proofs", u), "next");
    assert.equal(await hit("POST", "/api/auth/logout", u), "next");
  });

  await t.test("within the grace days: writes still allowed", async () => {
    assert.equal(await hit("POST", "/api/reports", { uid: 2, companyId: grace }), "next");
  });

  await t.test("super-admin, company 1 (exempt) and no token are never gated here", async () => {
    assert.equal(await hit("POST", "/api/reports", { uid: 3, companyId: lapsed, isSuperAdmin: true }), "next");
    await pool.query(`UPDATE companies SET end_date = CURRENT_DATE - 100 WHERE id = 1`);
    clearAccessCache(1);
    assert.equal(await hit("POST", "/api/reports", { uid: 4, companyId: 1 }), "next");
    assert.equal(await hit("POST", "/api/reports", null), "next");
  });
});
