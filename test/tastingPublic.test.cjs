// Food tasting public answer page — signed link, product list, vote rules.
// Runs with a fake app and a fake pool: no database, no network.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.AUTH_SECRET = "test-secret-for-tasting";
const register = require("../routes/tastingPublic.cjs");

const DATE = "2026-12-24";
const SHEET = {
  id: 7,
  company_id: 1,
  payload: {
    reportDate: DATE,
    entries: [
      { itemCode: "ab-1", productName: "Beef Burger" },
      { itemCode: "AB-1", productName: "Beef Burger (dup)" }, // same code → dropped
      { itemCode: "", productName: "Chicken Wrap" },
      { itemCode: "", productName: "" }, // no name → dropped
    ],
    secretChecks: { note: "must never leave the server" },
  },
};

function makeHarness({ sheet = SHEET, priorName = null, insertFails = false } = {}) {
  const routes = {};
  const app = {
    get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); },
    post: (p, ...h) => { routes[`POST ${p}`] = h.at(-1); },
  };
  const calls = [];
  const pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM reports\s+WHERE type = \$1 AND payload->>'reportDate' = \$2\s+ORDER BY/.test(sql)) {
        return { rowCount: sheet ? 1 : 0, rows: sheet ? [sheet] : [] };
      }
      if (/^\s*SELECT payload FROM reports/.test(sql)) {
        const has = priorName !== null;
        return { rowCount: has ? 1 : 0, rows: has ? [{ payload: { name: priorName } }] : [] };
      }
      if (/^\s*UPDATE reports/.test(sql)) {
        const has = priorName !== null;
        return has ? { rowCount: 1, rows: [{ id: 5, payload: JSON.parse(params[1]) }] } : { rowCount: 0, rows: [] };
      }
      if (/^\s*INSERT INTO reports/.test(sql)) {
        if (insertFails) throw Object.assign(new Error("dup"), { code: "23505" });
        return { rowCount: 1, rows: [{ id: 99, type: params[1], payload: JSON.parse(params[2]), company_id: params[3] }] };
      }
      throw new Error("unexpected SQL: " + sql.slice(0, 60));
    },
  };
  register(app, {
    pool,
    makeLimiter: () => (_q, _s, n) => n(),
    requireAuthStrict: (_q, _s, n) => n(),
    stampRef: async (_q, _t, p) => p,
    stampEntry: (_req, p, reporter) => ({ ...p, _entry: { by: reporter } }),
    KEEP_REF: (p) => p,
    auditWrite: () => {},
    auditCreate: () => {},
  });
  return { routes, calls };
}

function fakeRes() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; };
  return res;
}

async function call(handler, { params = {}, body } = {}) {
  const res = fakeRes();
  await handler({ params, body, headers: {} }, res);
  return res;
}

function tokenFor(site, date) {
  const crypto = require("crypto");
  return crypto.createHmac("sha256", process.env.AUTH_SECRET)
    .update(`tasting-link|${site}|${date}`).digest("base64url").slice(0, 32);
}

const goodRatings = (products) => products.map((p) => ({
  key: p.key,
  scores: { appearance: 4, colour: 4, odour: 5, taste: 3, texture: 4 },
  comment: "ok",
}));

test("staff link: signed path; bad site and bad date are refused", async () => {
  const { routes } = makeHarness();
  const h = routes["GET /api/tasting-public/link/:site/:date"];
  const ok = await call(h, { params: { site: "ftr1", date: DATE } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.path, `/tasting/ftr1/${DATE}/${tokenFor("ftr1", DATE)}`);
  assert.equal((await call(h, { params: { site: "ftr9", date: DATE } })).statusCode, 400);
  assert.equal((await call(h, { params: { site: "constructor", date: DATE } })).statusCode, 400);
  assert.equal((await call(h, { params: { site: "ftr1", date: "2026-02-31" } })).statusCode, 400);
});

test("no AUTH_SECRET: no link is made and public routes refuse everything", async () => {
  const saved = process.env.AUTH_SECRET;
  delete process.env.AUTH_SECRET;
  try {
    const { routes } = makeHarness();
    const link = await call(routes["GET /api/tasting-public/link/:site/:date"], { params: { site: "ftr1", date: DATE } });
    assert.equal(link.statusCode, 503);
    const get = await call(routes["GET /api/public/tasting/:site/:date/:k"], { params: { site: "ftr1", date: DATE, k: "x".repeat(32) } });
    assert.equal(get.statusCode, 404);
  } finally {
    process.env.AUTH_SECRET = saved;
  }
});

test("public GET: wrong signature and missing sheet look identical (404)", async () => {
  const { routes } = makeHarness();
  const h = routes["GET /api/public/tasting/:site/:date/:k"];
  const bad = await call(h, { params: { site: "ftr1", date: DATE, k: "A".repeat(32) } });
  const noSheet = makeHarness({ sheet: null }).routes["GET /api/public/tasting/:site/:date/:k"];
  const missing = await call(noSheet, { params: { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) } });
  assert.equal(bad.statusCode, 404);
  assert.deepEqual(bad.body, missing.body);
  assert.equal(bad.headers["Cache-Control"], "no-store");
});

test("public GET: returns only the de-duplicated product list, nothing else", async () => {
  const { routes } = makeHarness();
  const res = await call(routes["GET /api/public/tasting/:site/:date/:k"], {
    params: { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ["date", "ok", "products", "site"]);
  assert.deepEqual(res.body.products, [
    { key: "c:AB-1", code: "ab-1", name: "Beef Burger" },
    { key: "n:chicken wrap", code: "", name: "Chicken Wrap" },
  ]);
  assert.equal(JSON.stringify(res.body).includes("secretChecks"), false);
});

test("vote: a valid answer is written as one record for that taster, server-built", async () => {
  const { routes, calls } = makeHarness();
  const products = [
    { key: "c:AB-1" },
    { key: "n:chicken wrap" },
  ];
  const res = await call(routes["POST /api/public/tasting/:site/:date/:k/vote"], {
    params: { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) },
    body: {
      empNo: "1042", name: "Ali Hassan", lang: "en", reporter: "evil", reportDate: "1999-01-01",
      ratings: goodRatings(products),
    },
  });
  assert.equal(res.statusCode, 201);
  const insert = calls.find((c) => /^\s*INSERT INTO reports/.test(c.sql));
  assert.equal(insert.params[0], "ftr1");                       // reporter = site, not the client's
  assert.equal(insert.params[1], "ftr1_food_tasting_vote");     // type = the site's vote type
  const saved = JSON.parse(insert.params[2]);
  assert.equal(saved.reportDate, `${DATE}#1042`);
  assert.equal(saved.empNo, "1042");
  assert.equal(saved.nameFromDirectory, false);
  assert.equal(saved.ratings[0].average, 4);                    // (4+4+5+3+4)/5
  assert.equal(saved.ratings.length, 2);
  assert.equal(res.body.ok, true);
  assert.equal(JSON.stringify(res.body).includes("Ali"), false); // response carries no vote data
});

test("vote: refused when a product is missing, duplicated, unknown, or a score is out of range", async () => {
  const { routes } = makeHarness();
  const h = routes["POST /api/public/tasting/:site/:date/:k/vote"];
  const params = { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) };
  const base = [{ key: "c:AB-1" }, { key: "n:chicken wrap" }];
  const cases = [
    goodRatings(base).slice(0, 1),                                   // one product missing
    [...goodRatings(base), goodRatings(base)[0]],                    // duplicate key
    [...goodRatings(base), { key: "c:ZZ-9", scores: goodRatings(base)[0].scores }], // unknown product
    goodRatings(base).map((r) => ({ ...r, scores: { ...r.scores, taste: 6 } })),    // score 6
    goodRatings(base).map((r) => ({ ...r, scores: { ...r.scores, taste: 3.5 } })),  // non-integer
    goodRatings(base).map((r) => ({ ...r, scores: { appearance: 4 } })),            // senses missing
  ];
  for (const ratings of cases) {
    const res = await call(h, { params, body: { empNo: "1042", name: "Ali Hassan", ratings } });
    assert.equal(res.statusCode, 400, JSON.stringify(ratings).slice(0, 120));
  }
});

test("vote: a number alone cannot replace someone else's ratings", async () => {
  const { routes, calls } = makeHarness({ priorName: "Sara Khalid" });
  const res = await call(routes["POST /api/public/tasting/:site/:date/:k/vote"], {
    params: { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) },
    body: { empNo: "1042", name: "Ali Hassan", ratings: goodRatings([{ key: "c:AB-1" }, { key: "n:chicken wrap" }]) },
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, "EMPLOYEE_ALREADY_RATED");
  assert.equal(calls.some((c) => /^\s*UPDATE reports/.test(c.sql)), false);
});

test("vote: the same taster again (same name, spacing and case) updates their own row", async () => {
  const { routes, calls } = makeHarness({ priorName: "Ali  Hassan" });
  const res = await call(routes["POST /api/public/tasting/:site/:date/:k/vote"], {
    params: { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) },
    body: { empNo: "1042", name: "ali hassan", ratings: goodRatings([{ key: "c:AB-1" }, { key: "n:chicken wrap" }]) },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.method, "update");
  assert.equal(calls.some((c) => /^\s*INSERT INTO reports/.test(c.sql)), false);
});

test("vote: bad employee number and bad name are refused before the database is touched", async () => {
  const { routes, calls } = makeHarness();
  const h = routes["POST /api/public/tasting/:site/:date/:k/vote"];
  const params = { site: "ftr1", date: DATE, k: tokenFor("ftr1", DATE) };
  const ratings = goodRatings([{ key: "c:AB-1" }, { key: "n:chicken wrap" }]);
  assert.equal((await call(h, { params, body: { empNo: "10 42; drop", name: "Ali", ratings } })).statusCode, 400);
  assert.equal((await call(h, { params, body: { empNo: "1042", name: "A", ratings } })).statusCode, 400);
  assert.equal(calls.length, 0);
});
