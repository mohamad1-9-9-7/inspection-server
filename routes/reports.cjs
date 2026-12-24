const cloudinary = require("cloudinary").v2;
const alertEngine = require("../utils/alertEngine.cjs");
const { purgeDeletedReportImages } = require("../utils/reportImages.cjs");
const { runAsPlatform } = require("../utils/tenantContext.cjs");
const { isMultiPerDay } = require("../utils/multiPerDay.cjs");

/* A date-keyed write (PUT /api/reports, PUT /api/reports/:type) updates EVERY
   row of that type and day — for a type with several records a day that would
   overwrite them all with one payload. Those types are written by id only. */
const MULTI_PER_DAY_REFUSAL = (type) => ({
  ok: false,
  error: "MULTI_PER_DAY_TYPE",
  message: `"${type}" keeps several records per day: create with POST /api/reports, update with PUT /api/reports/:id.`,
});

/* A deleted report's photos go from Cloudinary too (utils/reportImages.cjs).
   After the answer, never awaited by the request; run as the platform so the
   "is this file still used anywhere?" check sees every company's rows even
   when TENANT_RLS confines the request to its own. */
function purgeImagesLater(pool, rows, label) {
  const payloads = (rows || []).map((r) => r.payload).filter(Boolean);
  if (!payloads.length) return;
  setImmediate(() => {
    runAsPlatform(() => purgeDeletedReportImages(pool, payloads, label)).catch((e) =>
      console.warn("[reportImages] purge failed:", e?.message || e)
    );
  });
}

module.exports = function registerReportsRoutes(app, deps = {}) {
  const { pool, clampInt, normText, isObj, requireAuth, requireAuthStrict, makeLimiter } = deps;

  // What each line of business adds on top of the shared core — see industries/index.cjs.
  const industries = require("../industries/index.cjs").forReports(pool);

  // Fallback no-op if the middleware wasn't wired in (keeps routes working
  // on an older deps shape); real enforcement comes from utils/requireAuth.
  const auth = typeof requireAuth === "function" ? requireAuth : (_req, _res, next) => next();

  // Maintenance routes are admin-only regardless of REQUIRE_AUTH.
  const authStrict =
    typeof requireAuthStrict === "function" ? requireAuthStrict : auth;

  /* Maintenance routes rewrite many rows at once, so a valid session is not
     enough: the company's admin (own company only) or the platform owner.
     Same no-AUTH_SECRET escape hatch as requireAuthStrict (local dev only). */
  const adminOnly = (req, res, next) => {
    if (!process.env.AUTH_SECRET) return next();
    const u = req.user || {};
    if (u.isAdmin || u.isSuperAdmin) return next();
    return res.status(403).json({ ok: false, error: "admin_required" });
  };
  const superOnly = (req, res, next) => {
    if (!process.env.AUTH_SECRET) return next();
    if (req.user && req.user.isSuperAdmin) return next();
    return res.status(403).json({ ok: false, error: "super_admin_required" });
  };

  /* A single `?type=X&limit=5000` read can return several MB, so this is by
     far the most expensive route to leave unmetered — one scraper looping it
     is enough to blow through a month of bandwidth. The cap is per IP and
     generous enough that a whole branch office behind one NAT address never
     reaches it during normal use. Note this bounds the damage but does not
     close the hole: until REQUIRE_AUTH=on, these reads are still anonymous. */
  const readLimiter =
    typeof makeLimiter === "function"
      ? makeLimiter({ max: 120, windowMs: 60_000, name: "reports-read" })
      : (_req, _res, next) => next();

  // Liveness probes (server wake-up banner + ServerHealth tool) only care
  // whether the process responds — they must NOT query the DB (would wake
  // Neon out of autosuspend) AND must skip auth (they carry no token).
  const pingBypass = (req, res, next) => {
    const t = req.query?.type;
    if (t === "__ping__" || t === "__health_probe__") return res.json([]);
    next();
  };

/* ============================================================
   Reference numbers
   ------------------------------------------------------------
   One continuous counter per rule, never reset, so a reference
   identifies a record for all time. The counter is bumped with a
   single atomic UPSERT, which means two concurrent saves can never
   be handed the same number.

   WHICH types get a reference, and in what shape, is owned by each
   industry (industries/<name>/refs.cjs) — the core only allocates:
     global  → "<mark>-<prefix>-000087"   one counter per type
     scoped  → "POS 10 — 00001"           one counter per branch
     company → "<prefix>-000001"          one counter per company
============================================================ */
const { REF_RULES } = industries;
const REF_PAD = 6;

function hasRef(payload) {
  return !!(payload && typeof payload.refNo === "string" && payload.refNo.trim());
}

/** Bump the counter for `type` and return the next reference, or null if the
 *  type isn't reference-tracked. `q` is a pool or a transaction client. */
async function bumpCounter(q, key) {
  const { rows } = await q.query(
    `INSERT INTO report_counters (type, last)
     VALUES ($1, 1)
     ON CONFLICT (type) DO UPDATE
       SET last = report_counters.last + 1, updated_at = now()
     RETURNING last`,
    [key]
  );
  return rows[0].last;
}

/* Every counter belongs to ONE company. The primary company (Al Mawashi,
   id 1) keeps the keys it has always used, so none of its running
   sequences restarts or jumps. Any other company counts on its own key
   ("<type>:c<id>", "<type>:c<id>:<branch>") — a second meat company used to
   draw from Al Mawashi's AM-RET-… sequence and carry its "AM" mark. */
const PRIMARY_COMPANY = 1;
const isPrimary = (companyId) => companyId == null || Number(companyId) === PRIMARY_COMPANY;

/** The report_counters key for (type, company[, branch]). Exported for the
 *  backfill route, which must lock the exact row allocRef bumps. */
function counterKeyFor(type, companyId, scope = null) {
  if (REF_RULES.company[type]) return `${type}:c${companyId || "0"}`;
  if (scope != null) return isPrimary(companyId) ? `${type}:${scope}` : `${type}:c${companyId}:${scope}`;
  return isPrimary(companyId) ? type : `${type}:c${companyId}`;
}

async function allocRef(q, type, payload, companyId = null) {
  const companyPrefix = REF_RULES.company[type];
  if (companyPrefix) {
    const n = await bumpCounter(q, counterKeyFor(type, companyId));
    return `${companyPrefix}-${String(n).padStart(REF_PAD, "0")}`;
  }

  // Branch-scoped types count per branch: "POS 10 — 00001".
  const scoped = REF_RULES.scoped[type];
  if (scoped) {
    const scope = scoped.scopeOf(payload);
    if (!scope) return null;                       // no branch → no number
    const n = await bumpCounter(q, counterKeyFor(type, companyId, scope));
    return scoped.format(scope, n, scoped.pad);
  }

  const rule = REF_RULES.global[type];
  if (!rule) return null;

  const n = await bumpCounter(q, counterKeyFor(type, companyId));
  // The industry's mark (e.g. "AM") is the primary company's brand — other
  // companies get the plain "<prefix>-000001".
  const lead = isPrimary(companyId) ? `${rule.mark}-${rule.prefix}` : rule.prefix;
  return `${lead}-${String(n).padStart(REF_PAD, "0")}`;
}

/** Is this type reference-tracked by any industry? */
const isRefTracked = (type) =>
  !!(REF_RULES.global[type] || REF_RULES.scoped[type] || REF_RULES.company[type]);

/** Stamp a reference onto a payload that is about to be INSERTed.
 *  Never overwrites one the caller already supplied (restore / import). */
async function stampRef(q, type, payload, companyId = null) {
  if (!isRefTracked(type) || hasRef(payload)) return payload;
  const refNo = await allocRef(q, type, payload, companyId);
  return refNo ? { ...payload, refNo } : payload;
}

/* An UPDATE replaces the whole payload, and clients happily PUT payloads that
   predate references — so re-merge the stored refNo whenever the row has one.
   Used as the SET expression everywhere payload is overwritten; $N is the
   incoming payload parameter. */
/* Same rule for `_entry` (who saved the record first, and when — see
   stampEntry): written once at INSERT, it must survive every edit whatever
   payload the client sends back. jsonb_strip_nulls drops the keys the stored
   row does not have, so `x || '{}'` leaves x unchanged. */
const KEEP_REF = (p) => `
  (${p}::jsonb || jsonb_strip_nulls(jsonb_build_object(
     'refNo',  payload->'refNo',
     '_entry', payload->'_entry'
  )))`;

/** Stamp who entered a record and when — INSERT only. The account comes from
 *  the token (the client-sent `reporter` is only a fallback), the time from
 *  the server clock. Always overwrites, so a client cannot forge it. Shown to
 *  admins only, on the report view pages. */
function stampEntry(req, payload, reporter) {
  if (!payload || typeof payload !== "object") return payload;
  const u = req?.user || {};
  const by = String(u.username || reporter || "").trim() || "unknown";
  const _entry = { at: new Date().toISOString(), by };
  if (u.uid != null) _entry.uid = u.uid;
  return { ...payload, _entry };
}

/* ============================================================
   Audit trail (report_audit table)
   ------------------------------------------------------------
   Every UPDATE/DELETE on reports is recorded with full before/
   after payloads: who (token username, else reporter), when, and
   what changed. Fire-and-forget — an audit failure must never
   fail or slow down the save itself. No-op saves (identical
   payload) are skipped so autosaves don't flood the log.
============================================================ */

/** JSON.stringify with recursively sorted object keys, so two payloads
 *  compare equal regardless of key order (jsonb from PG is key-sorted,
 *  fresh client objects are not). */
function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  return (
    "{" +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + stableStringify(v[k]))
      .join(",") +
    "}"
  );
}

function samePayload(a, b) {
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}

function auditUser(req) {
  const u = req.user || {};
  const name = String(u.username || req.body?.reporter || "").trim();
  return name || "unknown";
}

function auditIp(req) {
  // Spoof-resistant client IP (see utils/rateLimit.cjs) so the audit trail
  // records the address Render saw, not a forged X-Forwarded-For prefix.
  if (typeof deps.clientIp === "function") return deps.clientIp(req) || null;
  return req.socket?.remoteAddress || null;
}

/* Temperature sheets saved from the computer → alerts (utils/alertEngine.cjs).
   Hooked here because EVERY report write passes through the audit: one place
   covers POST, PUT, PUT /:type, PUT/PATCH /:id and the offline outbox. The
   phone reading routes have their own, richer hook — skipped here. Runs after
   the response; never affects the save. */
function sheetAlertHook(req, type, oldPayload, newPayload, companyId) {
  if (!alertEngine.isTempSheet(type) || /\/reading\b/.test(String(req.originalUrl || req.url || ""))) return;
  const cid = companyId ?? companyIdForWrite(req);
  setImmediate(() => alertEngine.onTemperatureSheetSave(pool, cid, type, oldPayload, newPayload, auditUser(req)));
}

/* CCP monitoring records outside the critical limit → a "ccp" alert
   (closed again when the record is corrected). Same single hook point. */
function ccpAlertHook(req, type, reportId, newPayload, companyId) {
  if (type !== "ccp_monitoring_record" || !reportId) return;
  const cid = companyId ?? companyIdForWrite(req);
  setImmediate(() => alertEngine.onCcpRecordSave(pool, cid, reportId, newPayload, auditUser(req)));
}

/** Fire-and-forget audit insert. `action` is 'update' | 'delete'. */
/** `companyId`: the company the row really belongs to. Routes that know it
 *  (by-id edits, creates) pass it, so a super-admin editing another company's
 *  report is logged under THAT company, not under the one the request names. */
function auditWrite(req, { action, reportId, reportType, oldPayload, newPayload, companyId = null }) {
  if (action === "update" && samePayload(oldPayload, newPayload)) return;
  if (action === "update") {
    sheetAlertHook(req, reportType, oldPayload, newPayload, companyId);
    ccpAlertHook(req, reportType, reportId, newPayload, companyId);
  }
  // a deleted CCP record closes its deviation alert
  if (action === "delete") ccpAlertHook(req, reportType, reportId, { autoEval: { withinLimit: true } }, companyId);
  pool
    .query(
      `INSERT INTO report_audit
         (report_id, report_type, action, username, old_payload, new_payload, route, ip_addr, company_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9)`,
      [
        reportId ?? null,
        String(reportType || ""),
        action,
        auditUser(req),
        oldPayload == null ? null : JSON.stringify(oldPayload),
        newPayload == null ? null : JSON.stringify(newPayload),
        `${req.method} ${req.originalUrl || req.url || ""}`.slice(0, 300),
        auditIp(req),
        companyId ?? companyIdForWrite(req),
      ]
    )
    .catch((e) => console.warn("[audit] insert failed:", e?.message || e));
}

/* Types that are pure lookup/dictionary rows (vehicle numbers, driver names…)
   or internal probes: high volume, zero compliance value. Their CREATEs are
   not logged. Edits/deletes on them still are. */
const AUDIT_SKIP_CREATE = /(^__)|lookup/i;

/** Log a record creation.
 *  Metadata only — the created payload still lives in `reports`, so storing a
 *  second full copy would roughly double the database for no extra evidence.
 *  If the record is later edited or deleted, THOSE entries carry the full
 *  before-state, so nothing is lost. We keep just enough here (reportDate,
 *  refNo) to make the audit row readable on its own. */
function auditCreate(req, row) {
  if (row) {
    sheetAlertHook(req, row.type, null, row.payload, row.company_id);
    ccpAlertHook(req, row.type, row.id, row.payload, row.company_id);
  }
  if (!row || AUDIT_SKIP_CREATE.test(String(row.type || ""))) return;
  const p = row.payload || {};
  auditWrite(req, {
    action: "create",
    reportId: row.id,
    reportType: row.type,
    oldPayload: null,
    newPayload: { reportDate: p.reportDate ?? null, refNo: p.refNo ?? null },
    companyId: row.company_id ?? null,
  });
}

/** Fetch the current row for a (type, reportDate) pair — used to capture
 *  the "old" payload before an upsert-style UPDATE overwrites it. */
/** `companyId` لازم يكون رقم حقيقي (نتيجة companyIdForWrite)، حتى ما نجيب
 *  "القديم" من صف شركة تانية بالغلط لمّا يتوسّع القيد الفريد ليصير
 *  (company_id, type, reportDate) ويسمح بأكتر من صف لنفس النوع والتاريخ. */
async function fetchOldByTypeDate(type, reportDate, companyId) {
  try {
    const q = await pool.query(
      `SELECT id, payload FROM reports WHERE type=$1 AND payload->>'reportDate'=$2 AND company_id=$3 LIMIT 1`,
      [type, reportDate, companyId]
    );
    return q.rows[0] || null;
  } catch {
    return null;
  }
}

/** Same, by numeric id. */
async function fetchOldById(id) {
  try {
    const q = await pool.query(`SELECT id, type, payload, company_id FROM reports WHERE id=$1`, [id]);
    return q.rows[0] || null;
  } catch {
    return null;
  }
}

/* Branch narrowing for list reads (meat: a butcher sees only his own shops)
   is decided by the industry — see industries/meat/cutScope.cjs. */
const cutScopeSites = industries.branchScopeFor;

/** فلترة صفوف بتحمل payload على الملاحم المسموحة. */
const scopeRows = (rows, sites) =>
  sites
    ? (rows || []).filter((r) => sites.includes(String(r?.payload?.branch || "")))
    : rows;

/** payload.draft = شغل نصف مكتوب من نموذج عام (تقييم المورد) — بيهمّ صاحب
    الرابط لحاله لمّا يفتح صفحته، وما بتقراه ولا شاشة قائمة. لو تركناه بيمشي
    مع كل صف بكل طلب قائمة، وهيدا بالضبط نوع التضخّم اللي كلّفنا باندويث قبل.
    الصف المفرد (GET /api/reports/public/:token) بيرجّعه كما هو. */
/* Branch temperature sheets the phone (QR) entry writes into — see
   industries/meat/reportRoutes.cjs BRANCH_TEMP. Keep the two in step. */
const PHONE_DAY_TYPES = ["pos10_temperature", "pos11_temperature", "pos15_temperature", "pos19_temperature_monitoring", "ftr1_temperature"];

const stripDrafts = (rows) =>
  (rows || []).map((r) =>
    r && r.payload && r.payload.draft
      ? { ...r, payload: { ...r.payload, draft: undefined } }
      : r
  );

/* ============================================================
   نطاق الشركة (multi-tenant)
   ------------------------------------------------------------
   كل تقرير تابع لشركة. صاحب حساب عادي عنده company_id ثابت جوّا التوكن
   (من app_users) — هو نطاقه ولا ينكسر بأي باراميتر من العميل، حتى لو
   حاول يمرّر ?company_id لشركة ثانية.

   حساب المنصّة (سوبر أدمن، companyId=null بالتوكن) بيقدر يحدد
   ?company_id=N بالطلب ليشتغل داخل شركة معيّنة — شاشة تبديل الشركة
   بالواجهة رح ترسلها. إذا ما حددها، منرجّع null = بلا حصر (أدوات الأدمن
   العامة زي النسخ الاحتياطي والتصدير اللي بتشتغل عبر كل الشركات).

   بلا توكن معروف إطلاقاً (المرحلة الانتقالية، أو AUTH_SECRET مش مضبوط
   بعد) → المواشي. هاد مطابق تماماً للواقع الحالي بالكامل (كل حساب
   موجود اليوم أصلاً company_id=1)، فتفعيل الفلترة هون ما بيغيّر أي سلوك
   ظاهر قبل ما تنضاف شركة تانية فعلاً. */
const DEFAULT_COMPANY_ID = 1;

function companyIdOf(req) {
  const u = req.user;
  const fromToken = u && Number.isFinite(Number(u.companyId)) && Number(u.companyId) > 0
    ? Number(u.companyId)
    : null;
  if (fromToken) return fromToken;

  if (u && u.isSuperAdmin) {
    const q = Number(req.query?.company_id ?? req.body?.companyId);
    return Number.isFinite(q) && q > 0 ? q : null;
  }

  return DEFAULT_COMPANY_ID;
}

/** لأي كتابة أو استهداف سجل بعينه: لازم رقم شركة حقيقي دايمًا. "بلا حصر"
 *  ما إلوش معنى هون — سوبر أدمن ما اختار شركة بعد بينكتب للمواشي افتراضيًا،
 *  بدل ما يضيع الصف بدون شركة أو يهرب من فحص التطابق تحت. */
function companyIdForWrite(req) {
  return companyIdOf(req) || DEFAULT_COMPANY_ID;
}

/** true إذا الصف تابع لشركة غير نطاق الطالب — يعني "مش موجود" بالنسبة إلو.
 *  سوبر أدمن بلا نطاق (null) ما إلوش تعارض، بيشوف/يعدّل أي صف. */
function companyMismatch(scope, rowCompanyId) {
  return scope != null && Number(rowCompanyId) !== Number(scope);
}

/* ============================================================
   Reports API  (all routes gated by `auth` — audit or enforce
   depending on REQUIRE_AUTH; ping probes bypass via pingBypass)
============================================================ */
app.get("/api/reports", pingBypass, readLimiter, auth, async (req, res) => {
  try {
    const { type } = req.query;

    const lite = String(req.query?.lite || "").toLowerCase();
    const isLite = lite === "1" || lite === "true" || lite === "yes";
    const limit = clampInt(req.query?.limit, 200, 1, 5000);

    const truthy = (v) => ["1", "true", "yes"].includes(String(v || "").toLowerCase());

    // null = بلا حصر (الحالة الغالبة). مصفوفة = ملاحم صاحب التوكن.
    const scopeSites = await cutScopeSites(req, type);

    // null = بلا حصر شركة (سوبر أدمن بلا اختيار — أدوات الأدمن العامة).
    // رقم = يقتصر على تقارير هالشركة فقط.
    const companyScope = companyIdOf(req);

    // One canonical business date for every report shape. Older forms use
    // payload.date or payload.cutDate, while newer forms use reportDate.
    // Keeping this expression shared by the date index, selected-record read,
    // and range read prevents the calendar from disagreeing with the record.
    const BUSINESS_DATE = `
      COALESCE(
        NULLIF(payload->>'cutDate', ''),
        NULLIF(payload->>'date', ''),
        NULLIF(LEFT(payload->>'reportDate', 10), ''),
        NULLIF(payload#>>'{entries,0,date}', ''),
        NULLIF(payload#>>'{header,reportDate}', ''),
        NULLIF(payload#>>'{header,dateIssued}', ''),
        NULLIF(payload#>>'{header,month}', ''),
        NULLIF(payload#>>'{header,issueDate}', ''),
        NULLIF(payload#>>'{headRow,reportDate}', ''),
        /* The FTR pre-loading sheets keep their date only at header.date, so
           every one of their records resolved to NULL here: a reportDate=
           query never matched them, dates=1 filtered them out of the calendar
           entirely, and the input screen fell back to downloading all 259
           records on every save. Appended last so it fires only when nothing
           above resolves - no existing record changes the date it reports. */
        NULLIF(LEFT(payload#>>'{header,date}', 10), '')
      )`;

    // `?type=X&dates=1` — the calendar of a report type: one { id, reportDate }
    // per record, no payload and no LIMIT. A few hundred date strings weigh
    // nothing, while `SELECT *` on the same rows drags every JSON payload across
    // the wire. Backs the Date Tree; the id lets the client then fetch exactly
    // the record the user clicked via GET /api/reports/:id.
    //
    // Callers send `&lite=1&limit=5000` alongside, so a server that predates
    // this branch still answers with the same { id, reportDate } shape.
    if (truthy(req.query?.dates) && type) {
      // هالفرع بيرجّع تواريخ بلا payload، فما فينا نفلتر بعدين — الشرط بالـSQL.
      const dp = [type];
      let where = "";
      if (companyScope != null) { dp.push(companyScope); where += ` AND company_id = $${dp.length}`; }
      if (scopeSites) { dp.push(scopeSites); where += ` AND payload->>'branch' = ANY($${dp.length})`; }
      const { rows } = await pool.query(
        `SELECT id, ${BUSINESS_DATE} AS "reportDate"
           FROM reports
          WHERE type = $1 AND ${BUSINESS_DATE} IS NOT NULL${where}
          ORDER BY ${BUSINESS_DATE} DESC, created_at DESC`,
        dp
      );
      return res.json({ ok: true, data: rows });
    }

    // `?type=X&reportDate=YYYY-MM-DD` — the one record the user opened.
    // Hits ux_reports_type_reportdate directly.
    const reportDate = normText(req.query?.reportDate || "");
    if (type && reportDate) {
      const rdp = [type, reportDate];
      let rdWhere = "";
      if (companyScope != null) { rdp.push(companyScope); rdWhere = ` AND company_id = $${rdp.length}`; }
      const { rows } = await pool.query(
        `SELECT * FROM reports
          WHERE type = $1 AND ${BUSINESS_DATE} = $2${rdWhere}
          ORDER BY created_at DESC
          LIMIT 1`,
        rdp
      );
      return res.json({ ok: true, data: stripDrafts(scopeRows(rows, scopeSites)) });
    }

    /* `?type=X&from=YYYY-MM-DD&to=YYYY-MM-DD` — only the window the screen
       actually shows. Report pages used to pull every record ever written and
       filter in the browser, which grows without bound; this keeps the payload
       proportional to the period on screen.

       The date compared is the **business** date, not created_at: entries can
       be backdated (a carcass cut yesterday, keyed in today), so filtering on
       the row timestamp would silently drop them. We take the first of
       cutDate / date / the leading YYYY-MM-DD of reportDate.

       Payload-only, with no created_at fallback: the matching index expression
       must be IMMUTABLE and created_at needs to_char/::date, which are merely
       STABLE. A row carrying none of the three keys has no business date to
       range over, so it stays out of a dated query by design.
       `idx_reports_business_date` backs this — keep the two in sync. */
    const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
    const from = normText(req.query?.from || "");
    const to = normText(req.query?.to || "");

    /* `?employeeNo=875` — سجلات موظّف واحد.
       شاشة «شغلي» بتعرض شغل جزار واحد؛ بدون هالفلتر كانت تسحب سجلات كل
       الملاحم للنافذة كلها (بالـpayload كامل) وتفلتر بالمتصفّح — أثقل طلب
       بالنظام لأقل فائدة، وعلى جهاز كشك بالملحمة. الفلتر نصّي على
       payload->>'employeeNo' لأن الرقم بينحفظ نصّ (بيحتمل أصفار بادئة). */
    const employeeNo = normText(req.query?.employeeNo || "");

    if (type && (isDay(from) || isDay(to))) {
      const where = ["type = $1"];
      const p = [type];
      if (companyScope != null) { p.push(companyScope); where.push(`company_id = $${p.length}`); }
      if (isDay(from)) { p.push(from); where.push(`${BUSINESS_DATE} >= $${p.length}`); }
      if (isDay(to)) { p.push(to); where.push(`${BUSINESS_DATE} <= $${p.length}`); }
      if (employeeNo) {
        p.push(employeeNo);
        where.push(`payload->>'employeeNo' = $${p.length}`);
      }
      p.push(limit);
      const { rows } = await pool.query(
        `SELECT * FROM reports
          WHERE ${where.join(" AND ")}
          ORDER BY created_at DESC
          LIMIT $${p.length}`,
        p
      );
      return res.json({ ok: true, data: stripDrafts(scopeRows(rows, scopeSites)) });
    }

    let q = "";
    let params = [];

    if (isLite) {
      if (type) {
        const lp = [type];
        let lWhere = "";
        if (companyScope != null) { lp.push(companyScope); lWhere += ` AND company_id = $${lp.length}`; }
        if (scopeSites) { lp.push(scopeSites); lWhere += ` AND payload->>'branch' = ANY($${lp.length})`; }
        lp.push(limit);
        q = `
          SELECT
            id,
            reporter,
            type,
            created_at,
            updated_at,
            ${BUSINESS_DATE} AS "reportDate",
            payload->>'invoiceNo'  AS "invoiceNo"
          FROM reports
          WHERE type = $1${lWhere}
          ORDER BY created_at DESC
          LIMIT $${lp.length}
        `;
        // lite ما بيرجّع payload، فما فينا نفلتر بعدين — الشرط لازم يكون بالـSQL.
        params = lp;
      } else {
        const lp = [];
        let lWhere = "";
        if (companyScope != null) { lp.push(companyScope); lWhere = ` WHERE company_id = $1`; }
        lp.push(limit);
        q = `
          SELECT
            id,
            reporter,
            type,
            created_at,
            updated_at,
            ${BUSINESS_DATE} AS "reportDate",
            payload->>'invoiceNo'  AS "invoiceNo"
          FROM reports${lWhere}
          ORDER BY created_at DESC
          LIMIT $${lp.length}
        `;
        params = lp;
      }
    } else {
      const gp = [];
      const gWhere = [];
      if (type) { gp.push(type); gWhere.push(`type = $${gp.length}`); }
      if (companyScope != null) { gp.push(companyScope); gWhere.push(`company_id = $${gp.length}`); }
      if (type && employeeNo) {
        // نفس فلتر الموظّف لما ما في نافذة تاريخ
        gp.push(employeeNo); gWhere.push(`payload->>'employeeNo' = $${gp.length}`);
      }
      gp.push(limit);
      q = `SELECT * FROM reports${gWhere.length ? ` WHERE ${gWhere.join(" AND ")}` : ""}
           ORDER BY created_at DESC LIMIT $${gp.length}`;
      params = gp;
    }

    const { rows } = await pool.query(q, params);
    /* الفروع اللي بترجّع payload بتنفلتر هون؛ فرع lite المطبوع فوق انفلتر
       بالـSQL أصلاً، و`scopeRows` بتمرّق صفوفه كما هي لأنها ما بتلاقي payload
       — فما منشيل شي بالغلط. */
    res.json({ ok: true, data: isLite ? rows : stripDrafts(scopeRows(rows, scopeSites)) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "db select failed" });
  }
});

app.post("/api/reports", auth, async (req, res) => {
  try {
    const reporter = normText(req.body?.reporter || "anonymous");
    const type = normText(req.body?.type);
    const payload = req.body?.payload;

    if (!type) return res.status(400).json({ ok: false, error: "type required" });
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ ok: false, error: "payload object required" });
    }

    const companyId = companyIdForWrite(req);

    /* Offline outbox (frontend utils/reportOutbox.js): a create saved without
       a connection carries payload._outboxId and may reach us twice — the
       first request can land while its answer is lost. The same id means the
       same record, so the second one updates it instead of inserting a copy. */
    const outboxId =
      typeof payload._outboxId === "string" && payload._outboxId.length <= 80 ? payload._outboxId : "";
    if (outboxId) {
      const old = await pool.query(
        `SELECT id, payload FROM reports
          WHERE COALESCE(company_id, 1) = COALESCE($1::int, 1) AND type = $2 AND payload->>'_outboxId' = $3
          ORDER BY id LIMIT 1`,
        [companyId, type, outboxId]
      );
      if (old.rowCount) {
        const upd = await pool.query(
          `UPDATE reports
              SET payload=${KEEP_REF("$1")},
                  updated_at=now()
            WHERE id=$2
            RETURNING *`,
          [JSON.stringify(payload), old.rows[0].id]
        );
        auditWrite(req, {
          action: "update",
          reportId: old.rows[0].id,
          reportType: type,
          oldPayload: old.rows[0].payload,
          newPayload: upd.rows[0].payload,
        });
        return res.json({ ok: true, report: upd.rows[0], method: "update" });
      }
    }

    const stamped = stampEntry(req, await stampRef(pool, type, payload, companyId), reporter);

    const ins = await pool.query(
      `INSERT INTO reports (reporter, type, payload, company_id)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *`,
      [reporter, type, JSON.stringify(stamped), companyId]
    );

    auditCreate(req, ins.rows[0]);
    return res.status(201).json({ ok: true, report: ins.rows[0] });
  } catch (e) {
    if (e && e.code === "23505") {
      return res.status(409).json({
        ok: false,
        error: "DUPLICATE_REPORT_FOR_DATE",
        message: "Report already exists for this type and reportDate.",
      });
    }
    console.error("POST /api/reports ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.put("/api/reports", auth, async (req, res) => {
  try {
    const reporter = normText(req.body?.reporter || "anonymous");
    const type = normText(req.body?.type);
    const payload0 = req.body?.payload;

    if (!type) return res.status(400).json({ ok: false, error: "type required" });
    if (isMultiPerDay(type)) return res.status(409).json(MULTI_PER_DAY_REFUSAL(type));
    if (!payload0 || typeof payload0 !== "object") {
      return res.status(400).json({ ok: false, error: "payload object required" });
    }

    const reportDate = normText(payload0?.reportDate || "");
    if (!reportDate) {
      return res.status(400).json({ ok: false, error: "payload.reportDate required" });
    }

    const payload = { ...payload0, reportDate };
    const companyId = companyIdForWrite(req);

    const old = await fetchOldByTypeDate(type, reportDate, companyId);

    const upd = await pool.query(
      `UPDATE reports
          SET reporter = COALESCE($1, reporter),
              payload=${KEEP_REF("$2")},
              updated_at=now()
        WHERE type=$3 AND payload->>'reportDate'=$4 AND company_id=$5
        RETURNING *`,
      [reporter || null, JSON.stringify(payload), type, reportDate, companyId]
    );

    if (upd.rowCount > 0) {
      auditWrite(req, {
        action: "update",
        reportId: upd.rows[0].id,
        reportType: type,
        oldPayload: old?.payload ?? null,
        newPayload: upd.rows[0].payload,
      });
      return res.json({ ok: true, report: upd.rows[0], method: "update" });
    }

    const stamped = stampEntry(req, await stampRef(pool, type, payload, companyId), reporter);

    const ins = await pool.query(
      `INSERT INTO reports (reporter, type, payload, company_id)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *`,
      [reporter, type, JSON.stringify(stamped), companyId]
    );

    auditCreate(req, ins.rows[0]);
    return res.status(201).json({ ok: true, report: ins.rows[0], method: "insert" });
  } catch (e) {
    if (e && e.code === "23505") {
      return res.status(409).json({
        ok: false,
        error: "DUPLICATE_REPORT_FOR_DATE",
        message: "Report already exists for this type and reportDate.",
      });
    }
    console.error("PUT /api/reports ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* Food tasting answer page reached from the sheet's QR (signed link, no
   account) — routes/tastingPublic.cjs. Its paths sit outside /api/reports. */
require("./tastingPublic.cjs")(app, {
  pool, makeLimiter, requireAuthStrict, stampRef, stampEntry, KEEP_REF, auditWrite, auditCreate,
});

/* Industry-owned routes (meat: PUT /api/reports/returns, PUT /api/reports/qcs,
   GET /api/reports/butcher-stats) — mounted HERE, before the generic
   PUT /api/reports/:type below, which would otherwise swallow them. */
industries.registerReportRoutes(app, {
  pool, isObj, auth, pingBypass, readLimiter,
  companyIdOf, companyIdForWrite, fetchOldByTypeDate,
  KEEP_REF, auditWrite, auditCreate, stampRef, stampEntry,
});

app.put("/api/reports/:type([A-Za-z_][A-Za-z0-9_-]*)", auth, async (req, res) => {
  try {
    const type = normText(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type param required" });
    if (isMultiPerDay(type)) return res.status(409).json(MULTI_PER_DAY_REFUSAL(type));

    let payload = req.body?.payload;
    if (!payload || typeof payload !== "object") {
      payload = { ...(req.body || {}) };
      delete payload.reporter;
      delete payload.type;
      delete payload.payload;
    }

    const reportDate = normText(payload?.reportDate || req.query?.reportDate || "");
    if (!reportDate) {
      return res.status(400).json({
        ok: false,
        error: "reportDate required (payload.reportDate or ?reportDate=)",
      });
    }

    payload.reportDate = reportDate;
    const reporter = normText(req.body?.reporter || "anonymous");
    const companyId = companyIdForWrite(req);

    const old = await fetchOldByTypeDate(type, reportDate, companyId);

    const upd = await pool.query(
      `UPDATE reports
          SET reporter = COALESCE($1, reporter),
              payload=${KEEP_REF("$2")},
              updated_at=now()
        WHERE type=$3 AND payload->>'reportDate'=$4 AND company_id=$5
        RETURNING *`,
      [reporter || null, JSON.stringify(payload), type, reportDate, companyId]
    );

    if (upd.rowCount > 0) {
      auditWrite(req, {
        action: "update",
        reportId: upd.rows[0].id,
        reportType: type,
        oldPayload: old?.payload ?? null,
        newPayload: upd.rows[0].payload,
      });
      return res.json({ ok: true, report: upd.rows[0], method: "update" });
    }

    const stamped = stampEntry(req, await stampRef(pool, type, payload, companyId), reporter);

    const ins = await pool.query(
      `INSERT INTO reports (reporter, type, payload, company_id)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *`,
      [reporter, type, JSON.stringify(stamped), companyId]
    );

    auditCreate(req, ins.rows[0]);
    return res.status(201).json({ ok: true, report: ins.rows[0], method: "insert" });
  } catch (e) {
    console.error("PUT /api/reports/:type ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* ============================================================
   POST /api/reports/backfill-refs?type=returns[&dryRun=1]
   ------------------------------------------------------------
   Gives every pre-existing record of a type a reference number.
   Numbers are handed out in created_at order (oldest first), so
   the sequence matches the order records entered the system.

   Safe to re-run: records that already carry a refNo are skipped
   and do not consume a number. `dryRun=1` reports exactly what
   would be written without touching anything.
============================================================ */
app.post("/api/reports/backfill-refs", authStrict, adminOnly, async (req, res) => {
  const type = normText(req.query?.type || req.body?.type || "");
  const truthy = (v) => ["1", "true", "yes"].includes(String(v || "").toLowerCase());
  const dryRun = truthy(req.query?.dryRun ?? req.body?.dryRun);

  if (!type) return res.status(400).json({ ok: false, error: "type required" });
  // Counter-per-type rules only; branch-scoped numbers cannot be backfilled
  // without a branch on every old row.
  const backfillable = { ...REF_RULES.global, ...REF_RULES.company };
  if (!backfillable[type]) {
    return res.status(400).json({
      ok: false,
      error: "TYPE_NOT_REF_TRACKED",
      message: `'${type}' has no reference prefix. Known: ${Object.keys(backfillable).join(", ")}`,
    });
  }

  /* One company per run — the caller's own; the super-admin names one with
     ?company_id (else the primary company). Company-counter types number
     each company separately, so mixing companies here would hand company B
     numbers out of company A's sequence. */
  const companyId = companyIdForWrite(req);
  const counterKey = counterKeyFor(type, companyId);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    // Lock the counter row first so a concurrent save can't interleave.
    await client.query(
      `INSERT INTO report_counters (type, last) VALUES ($1, 0)
       ON CONFLICT (type) DO NOTHING`,
      [counterKey]
    );
    await client.query(`SELECT last FROM report_counters WHERE type=$1 FOR UPDATE`, [counterKey]);

    const { rows } = await client.query(
      `SELECT id,
              created_at,
              payload->>'reportDate' AS "reportDate",
              payload->>'refNo'      AS "refNo"
         FROM reports
        WHERE type = $1 AND company_id = $2
        ORDER BY created_at ASC, id ASC`,
      [type, companyId]
    );

    const pending = rows.filter((r) => !r.refNo);
    const assigned = [];

    for (const row of pending) {
      const refNo = await allocRef(client, type, null, companyId);
      assigned.push({ id: row.id, reportDate: row.reportDate, refNo });

      if (!dryRun) {
        await client.query(
          `UPDATE reports
              SET payload = payload || jsonb_build_object('refNo', $1::text),
                  updated_at = now()
            WHERE id = $2`,
          [refNo, row.id]
        );
      }
    }

    if (dryRun) await client.query("ROLLBACK");
    else await client.query("COMMIT");

    return res.json({
      ok: true,
      type,
      companyId,
      dryRun,
      total: rows.length,
      alreadyHadRef: rows.length - pending.length,
      assigned: assigned.length,
      preview: assigned.slice(0, 200),
    });
  } catch (e) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("POST /api/reports/backfill-refs ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  } finally {
    if (client) client.release();
  }
});

/* ============================================================
   POST /api/reports/migrate-base64
   ------------------------------------------------------------
   Gets the embedded files out of stored payloads. Runs
   server-side on purpose: doing this from the browser would mean
   downloading the 125 MB it is trying to remove.

   mode=migrate (default) uploads each blob to Cloudinary and puts
   the URL in its place, so the photo survives and the payload
   shrinks from ~90 KB to ~90 bytes.
   mode=strip throws the blob away instead.

   Works in batches — the caller repeats until `more` is false.

   Deliberately does NOT write to report_audit: that trail keeps
   old and new payloads, so logging this would copy every blob
   straight back into another table.
============================================================ */
app.post("/api/reports/migrate-base64", authStrict, superOnly, async (req, res) => {
  const truthy = (v) => ["1", "true", "yes"].includes(String(v || "").toLowerCase());
  const dryRun = truthy(req.query?.dryRun ?? req.body?.dryRun);
  const type = normText(req.query?.type || req.body?.type || "");
  const strip = String(req.query?.mode || req.body?.mode || "migrate").toLowerCase() === "strip";
  // Uploads dominate the runtime, so batches are small by default — a
  // request that tries to move 200 files at once will hit a proxy timeout.
  const batch = clampInt(req.query?.limit ?? req.body?.limit, 10, 1, 100);

  const DATA_URI = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?;base64,/i;
  const isBlob = (v) => typeof v === "string" && v.length >= 2048 && DATA_URI.test(v);

  /* Rewrites a payload, replacing each blob with whatever `swap` returns.
     Async because migrating means awaiting an upload per blob. */
  async function transform(value, swap, depth = 0) {
    if (depth > 12) return value;
    if (isBlob(value)) return swap(value);
    if (Array.isArray(value)) {
      const out = [];
      for (const v of value) out.push(await transform(v, swap, depth + 1));
      return out;
    }
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = await transform(v, swap, depth + 1);
      return out;
    }
    return value;
  }

  try {
    if (!strip) {
      const cfg = cloudinary.config();
      const missing = ["cloud_name", "api_key", "api_secret"].filter((k) => !cfg[k]);
      if (missing.length) {
        return res.status(500).json({ ok: false, error: "CLOUDINARY_CONFIG_MISSING", missing });
      }
    }

    // LIKE on the cast text is a sequential scan, but Postgres stops as soon
    // as it has filled the LIMIT, so a run with work left to do is cheap.
    // Asking for one extra row is how we learn whether to come back.
    const where = type
      ? `type = $1 AND payload::text LIKE '%;base64,%'`
      : `payload::text LIKE '%;base64,%'`;
    const params = type ? [type, batch + 1] : [batch + 1];

    const { rows } = await pool.query(
      `SELECT id, type, payload FROM reports
        WHERE ${where}
        ORDER BY id ASC
        LIMIT $${params.length}`,
      params
    );

    const more = rows.length > batch;
    const work = rows.slice(0, batch);

    const byType = {};
    const failures = [];
    let handled = 0;
    let bytes = 0;
    let skipped = 0;

    const bucket = (t) =>
      (byType[t] = byType[t] || { rows: 0, blobs: 0, bytes: 0, failed: 0 });

    for (const row of work) {
      let count = 0;
      let size = 0;
      let failed = null;

      const cleaned = await transform(row.payload, async (blob) => {
        if (failed) return blob; // already giving up on this row
        size += blob.length;
        count++;
        if (strip) return "";
        try {
          const up = await cloudinary.uploader.upload(blob, {
            folder: `${process.env.CLOUDINARY_FOLDER || "qcs"}/migrated/${row.type}`,
            transformation: [{ width: 1280, height: 1280, crop: "limit", quality: "80" }],
          });
          return up.secure_url;
        } catch (e) {
          failed = e?.message || String(e);
          return blob;
        }
      });

      // A row is all-or-nothing: a half-migrated payload would leave the
      // record pointing at some photos and still carrying others, and a
      // retry could not tell the two apart.
      if (failed) {
        bucket(row.type).failed++;
        failures.push({ id: row.id, type: row.type, error: failed });
        continue;
      }

      // The LIKE matched somewhere the walker did not — a data: URI under
      // the 2 KB floor, or text that merely contains the marker. Leave it
      // alone, but report it, otherwise the caller loops on it forever.
      if (!count) {
        skipped++;
        continue;
      }

      handled += count;
      bytes += size;
      const b = bucket(row.type);
      b.rows++;
      b.blobs += count;
      b.bytes += size;

      if (!dryRun) {
        await pool.query(
          `UPDATE reports SET payload = $1::jsonb, updated_at = now() WHERE id = $2`,
          [JSON.stringify(cleaned), row.id]
        );
      }
    }

    console.log(
      `[migrate-base64] ${dryRun ? "DRY RUN " : ""}${strip ? "strip" : "migrate"}: ` +
        `${work.length} rows, ${handled} blobs, ${bytes} bytes, ` +
        `${failures.length} failed, ${skipped} skipped, more=${more}`
    );

    return res.json({
      ok: true,
      mode: strip ? "strip" : "migrate",
      dryRun,
      type: type || null,
      scanned: work.length,
      rowsChanged: work.length - failures.length - skipped,
      blobsHandled: handled,
      bytesFreed: bytes,
      skipped,
      failures,
      byType,
      // A dry run changes nothing, so the same rows match again next call —
      // reporting `more` would send the caller into an endless loop. Rows that
      // failed also still match, so stop rather than spin on them.
      more: dryRun ? false : more && failures.length === 0,
    });
  } catch (e) {
    console.error("POST /api/reports/migrate-base64 ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

/* `GET /api/reports/kpi-days?types=a,b,c&from=YYYY-MM-DD&to=YYYY-MM-DD`
   How many records each type has on each business day — counts only, no
   payload. The KPI page's "did every branch file its daily logs" score used
   to pull up to 5000 full records per type and count them in the browser;
   this answers the same question in one grouped query of a few hundred rows.

   The date is the same business date the report screens use (cutDate / date
   / reportDate first), so a day counted here is the day the user sees. Types
   and the window are both capped so the query stays small whatever is sent. */
app.get("/api/reports/kpi-days", readLimiter, auth, async (req, res) => {
  try {
    const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
    const from = normText(req.query?.from || "");
    const to = normText(req.query?.to || "");
    if (!isDay(from) || !isDay(to) || from > to) {
      return res.status(400).json({ ok: false, error: "from_to_required" });
    }
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 400) {
      return res.status(400).json({ ok: false, error: "window_too_wide" });
    }
    const types = String(req.query?.types || "")
      .split(",").map((t) => t.trim()).filter(Boolean).slice(0, 120);
    if (!types.length) return res.json({ ok: true, data: [] });

    // LEFT(…, 10) on every key: some forms keep a full ISO timestamp in
    // payload.date (qcs_raw_material), which would neither group by day nor
    // pass the `<= to` bound on the last day.
    const DAY = `LEFT(COALESCE(
        NULLIF(payload->>'cutDate', ''),
        NULLIF(payload->>'date', ''),
        NULLIF(payload->>'reportDate', ''),
        NULLIF(payload#>>'{header,reportDate}', ''),
        NULLIF(payload#>>'{header,date}', '')
      ), 10)`;
    /* A branch temperature day is created by the FIRST phone (QR) reading,
       so a single reading made the day count as filed. It counts once the
       sheet was saved from the input page — that save stamps payload.savedAt,
       a phone reading never does. A record without quickReadings predates the
       QR entry and was always a sheet save. */
    const p = [types, from, to, PHONE_DAY_TYPES];
    let where = `type = ANY($1) AND ${DAY} >= $2 AND ${DAY} <= $3
      AND NOT (type = ANY($4) AND payload ? 'quickReadings' AND COALESCE(payload->>'savedAt', '') = '')`;
    const companyScope = companyIdOf(req);
    if (companyScope != null) { p.push(companyScope); where += ` AND company_id = $${p.length}`; }

    const { rows } = await pool.query(
      `SELECT type, ${DAY} AS day, COUNT(*)::int AS n
         FROM reports
        WHERE ${where}
        GROUP BY 1, 2`,
      p
    );
    return res.json({ ok: true, data: rows });
  } catch (e) {
    console.error("GET /api/reports/kpi-days ERROR =", e);
    return res.status(500).json({ ok: false, error: "kpi_days_failed" });
  }
});

/* `GET /api/reports/status-counts?type=maintenance`
   How many records of ONE type sit in each payload.status — counts only, no
   payload. The home dashboard shows "N open requests" on a card without
   pulling every record to count them in the browser. */
app.get("/api/reports/status-counts", readLimiter, auth, async (req, res) => {
  try {
    const type = normText(req.query?.type || "");
    if (!type) return res.status(400).json({ ok: false, error: "type_required" });
    const p = [type];
    let where = `type = $1`;
    const companyScope = companyIdOf(req);
    if (companyScope != null) { p.push(companyScope); where += ` AND company_id = $${p.length}`; }
    const { rows } = await pool.query(
      `SELECT LEFT(COALESCE(payload->>'status', ''), 80) AS status, COUNT(*)::int AS n
         FROM reports
        WHERE ${where}
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT 50`,
      p
    );
    return res.json({ ok: true, data: rows });
  } catch (e) {
    console.error("GET /api/reports/status-counts ERROR =", e);
    return res.status(500).json({ ok: false, error: "status_counts_failed" });
  }
});

app.get("/api/reports/:id(\\d+)", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: "bad id" });
    }

    const q = await pool.query(`SELECT * FROM reports WHERE id=$1`, [id]);
    if (!q.rowCount) return res.status(404).json({ ok: false, error: "not found" });
    // سجل موجود بس تابع لشركة تانية = "مش موجود" بالنسبة لصاحب الطلب —
    // ما منفرّق بين الحالتين حتى ما نأكّد وجود سجل هو أصلاً ما إلوش صلاحية يشوفه.
    if (companyMismatch(companyIdOf(req), q.rows[0].company_id)) {
      return res.status(404).json({ ok: false, error: "not found" });
    }

    return res.json({ ok: true, report: q.rows[0] });
  } catch (e) {
    console.error("GET /api/reports/:id ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.patch("/api/reports/:id(\\d+)", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ ok: false, error: "bad id" });

    const payload = req.body?.payload;
    const reporter = req.body?.reporter;

    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ ok: false, error: "payload object required" });
    }

    const old = await fetchOldById(id);
    if (old && companyMismatch(companyIdOf(req), old.company_id)) {
      return res.status(404).json({ ok: false, error: "not found" });
    }
    // سجل موجود = بيحمل شركته الحقيقية أصلاً (فحصناها فوق)؛ استخدامها هون بدل
    // إعادة اشتقاق النطاق بيضمن التحديث يلاقي نفس الصف حتى لو سوبر أدمن بلا
    // نطاق محدد كان عم يعدّل تقرير شركة تانية.
    const companyForFilter = old ? old.company_id : companyIdForWrite(req);

    const upd = await pool.query(
      `UPDATE reports
          SET payload=${KEEP_REF("$1")},
              reporter=COALESCE($2, reporter),
              updated_at=now()
        WHERE id=$3 AND company_id=$4
        RETURNING *`,
      [JSON.stringify(payload), reporter ? String(reporter) : null, id, companyForFilter]
    );

    if (!upd.rowCount) return res.status(404).json({ ok: false, error: "not found" });
    auditWrite(req, {
      action: "update",
      reportId: id,
      reportType: upd.rows[0].type,
      oldPayload: old?.payload ?? null,
      newPayload: upd.rows[0].payload,
      companyId: upd.rows[0].company_id,
    });
    return res.json({ ok: true, report: upd.rows[0] });
  } catch (e) {
    console.error("PATCH /api/reports/:id ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.put("/api/reports/:id(\\d+)", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: "bad id" });
    }

    const type = normText(req.body?.type);
    const payload = req.body?.payload;

    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ ok: false, error: "payload object required" });
    }

    const old = await fetchOldById(id);
    if (old && companyMismatch(companyIdOf(req), old.company_id)) {
      return res.status(404).json({ ok: false, error: "not found" });
    }
    const companyForFilter = old ? old.company_id : companyIdForWrite(req);

    const upd = await pool.query(
      `UPDATE reports
          SET type = COALESCE(NULLIF($1,''), type),
              payload=${KEEP_REF("$2")},
              updated_at=now()
        WHERE id=$3 AND company_id=$4
        RETURNING *`,
      [type || null, JSON.stringify(payload), id, companyForFilter]
    );

    if (!upd.rowCount) return res.status(404).json({ ok: false, error: "not found" });
    auditWrite(req, {
      action: "update",
      reportId: id,
      reportType: upd.rows[0].type,
      oldPayload: old?.payload ?? null,
      newPayload: upd.rows[0].payload,
      companyId: upd.rows[0].company_id,
    });
    return res.json({ ok: true, report: upd.rows[0] });
  } catch (e) {
    if (e && e.code === "23505") {
      return res.status(409).json({
        ok: false,
        error: "DUPLICATE_REPORT_FOR_DATE",
        message: "Report already exists for this type and reportDate.",
      });
    }
    console.error("PUT /api/reports/:id ERROR =", e);
    return res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.delete("/api/reports", auth, async (req, res) => {
  try {
    const { type, reportDate } = req.query;
    if (!type || !reportDate) return res.status(400).json({ ok: false, error: "type & reportDate required" });

    const del = await pool.query(
      `DELETE FROM reports WHERE type=$1 AND payload->>'reportDate'=$2 AND company_id=$3 RETURNING id, type, payload`,
      [type, reportDate, companyIdForWrite(req)]
    );
    del.rows.forEach((row) =>
      auditWrite(req, {
        action: "delete",
        reportId: row.id,
        reportType: row.type,
        oldPayload: row.payload,
        newPayload: null,
      })
    );
    res.json({ ok: true, deleted: del.rowCount });
    purgeImagesLater(pool, del.rows, `${type} ${reportDate}`);
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.delete("/api/reports/:id(\\d+)", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const old = await fetchOldById(id);
    if (old && companyMismatch(companyIdOf(req), old.company_id)) {
      return res.status(404).json({ ok: false, error: "not found" });
    }
    const companyForFilter = old ? old.company_id : companyIdForWrite(req);

    const del = await pool.query(
      `DELETE FROM reports WHERE id=$1 AND company_id=$2 RETURNING id, type, payload`,
      [id, companyForFilter]
    );
    if (!del.rowCount) return res.status(404).json({ ok: false, error: "not found" });
    auditWrite(req, {
      action: "delete",
      reportId: del.rows[0].id,
      reportType: del.rows[0].type,
      oldPayload: del.rows[0].payload,
      newPayload: null,
      companyId: companyForFilter,
    });
    res.json({ ok: true, deleted: del.rowCount });
    purgeImagesLater(pool, del.rows, `${del.rows[0].type} #${id}`);
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});
};
