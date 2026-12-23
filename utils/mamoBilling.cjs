/* ============================================================
   Card subscriptions through Mamo — the rules (routes: routes/mamoBilling.cjs).

   ONE package, two commitments, billed monthly by card:
     "12"  single branch, 12-month commitment   300 AED / month
     "6"   single branch,  6-month commitment   350 AED / month
     "custom"  more than one branch: amount + months set by the owner on
               the company (companies.custom_monthly / custom_months)
   AL MAWASHI (companies.billing_exempt) is outside all of this.

   A commitment = one Mamo subscription (frequency monthly, payment_quantity
   = months) + one payment link (link_type inline). Mamo charges the saved
   card every month and stops by itself after the last payment. There is no
   cancel button during the commitment (contractual, see the terms page);
   a month before it ends the customer is told to renew, and a renewal is a
   NEW subscription whose first charge falls on the day after the old one ends.

   Every payment, whichever way it reaches us (webhook or the reconcile
   sweep), goes through applyPayment():
     • dedupe on (Mamo payment id, state) — Mamo has no event id and
       retries deliveries, sometimes out of order;
     • captured   → the month is paid: period moves on, the company becomes a
                    paying one (is_trial off, 7 days' grace), and a PAID
                    invoice is issued, so /my-billing receipts and referral
                    commissions keep working from the invoices as before;
     • failed     → past_due (banner at once; read-only 7 days after the paid
                    period ends — companies.grace_days);
     • card_verified → a renewal is scheduled;
     • refunded   → that month's invoice is reversed and voided.
============================================================ */
const { mamo, mamoDay, mamoTimestamp } = require("./mamoClient.cjs");
const { markInvoicePaid, markInvoiceUnpaid, inTransaction } = require("./billingPayments.cjs");
const { runAsPlatform } = require("./tenantContext.cjs");

const PACKAGES = {
  "12": { term: "12", months: 12, monthly: 300, en: "Single branch — 12-month commitment", ar: "فرع واحد — التزام سنة" },
  "6": { term: "6", months: 6, monthly: 350, en: "Single branch — 6-month commitment", ar: "فرع واحد — التزام 6 شهور" },
};
const GRACE_DAYS = 7;
const RENEWAL_NOTICE_DAYS = 30;
/* A renewal's first charge is set by day-of-month (monthly_start_date). It
   lands on the day after the old commitment only while that day is under
   28 days away — never earlier than the old period's end. */
const RENEWAL_OPEN_DAYS = 26;
const PENDING_EXPIRE_DAYS = 3;
const OPEN_STATUSES = ["pending", "scheduled", "active", "past_due"];
const SETTINGS_KEY = "mamo_billing";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/* The business day in the UAE (+04:00, no DST). */
const uaeToday = () => new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(0, 10);
function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function addMonths(iso, months) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  if (dt.getUTCDate() !== d) dt.setUTCDate(0); // 31 Jan + 1 month → 28/29 Feb
  return dt.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

const SUB_COLS = `s.*, s.monthly_amount::float AS monthly_amount, s.fee_pct::float AS fee_pct,
  to_char(s.commitment_start,   'YYYY-MM-DD') AS commitment_start,
  to_char(s.commitment_end,     'YYYY-MM-DD') AS commitment_end,
  to_char(s.current_period_end, 'YYYY-MM-DD') AS current_period_end,
  to_char(s.next_payment_date,  'YYYY-MM-DD') AS next_payment_date`;

/* ---------------- settings (who pays Mamo's fee) ---------------- */

async function getSettings(pool) {
  const q = await pool.query(`SELECT value FROM platform_settings WHERE key = $1`, [SETTINGS_KEY]).catch(() => ({ rows: [] }));
  const v = q.rows[0]?.value || {};
  const feePct = Math.min(Math.max(Number(v.feePct) || 0, 0), 5);
  return { feePayer: v.feePayer === "customer" ? "customer" : "owner", feePct };
}

async function saveSettings(pool, input, by) {
  const feePayer = input?.feePayer === "customer" ? "customer" : "owner";
  const feePct = Number(input?.feePct);
  if (!(Number.isFinite(feePct) && feePct >= 0 && feePct <= 5)) {
    throw Object.assign(new Error("fee_pct_invalid"), { status: 400, code: "fee_pct_invalid" });
  }
  const value = { feePayer, feePct: round2(feePct) };
  await pool.query(
    `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [SETTINGS_KEY, JSON.stringify(value), String(by || "")]
  );
  return value;
}

/* ---------------- what a company may buy ---------------- */

/* The offer for one company: the two fixed packages for a single branch,
   or its custom package, or "contact us". */
function offerFor(company) {
  if (!company) return { kind: "none" };
  if (company.billing_exempt) return { kind: "exempt" };
  const customMonthly = Number(company.custom_monthly) || 0;
  const customMonths = Number(company.custom_months) || 0;
  if (customMonthly >= 2 && customMonths >= 1) {
    return {
      kind: "custom",
      packages: [{ term: "custom", months: customMonths, monthly: round2(customMonthly), en: `Custom package — ${customMonths}-month commitment`, ar: `باقة مخصصة — التزام ${customMonths} شهر` }],
    };
  }
  if ((Number(company.branches) || 1) > 1) return { kind: "contact" };
  // Explicit order: numeric-looking keys would come out "6" before "12".
  return { kind: "standard", packages: [PACKAGES["12"], PACKAGES["6"]] };
}

function packageFor(company, term) {
  const offer = offerFor(company);
  return (offer.packages || []).find((p) => p.term === String(term)) || null;
}

/* ---------------- payments ---------------- */

/* The one state a payment is in for our books. null = nothing to do. */
function stateOf(p) {
  const status = String(p?.status || "");
  if (status === "captured") {
    if (String(p.refund_status || "") === "success") {
      return Number(p.refund_amount) >= Number(p.amount) - 0.009 ? "refunded" : "partially_refunded";
    }
    return "captured";
  }
  if (status === "failed") return "failed";
  if (status === "card_verified") return "card_verified";
  return null; // processing / authorized / voided / confirmation_required
}

async function findSubscriptionFor(db, p) {
  const tries = [
    ["mamo_subscription_id", p?.subscription_id],
    ["mamo_link_id", p?.payment_link_id],
  ];
  for (const [col, val] of tries) {
    if (!val) continue;
    const q = await db.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.${col} = $1 ORDER BY s.id DESC LIMIT 1`, [String(val)]);
    if (q.rows[0]) return q.rows[0];
  }
  const own = Number(p?.custom_data?.sub);
  if (Number.isInteger(own) && own > 0) {
    const q = await db.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.id = $1`, [own]);
    // custom_data alone is only trusted when the link matches too (or Mamo did not say).
    const s = q.rows[0];
    if (s && (!p.payment_link_id || !s.mamo_link_id || s.mamo_link_id === p.payment_link_id)) return s;
  }
  return null;
}

const emailOf = (p) => {
  const e = String(p?.customer_details?.email || "").trim();
  return e && e !== "-" ? e.slice(0, 200) : "";
};

/* Apply one Mamo payment object. Safe to call any number of times with the
   same payment: the second call is a "duplicate" and changes nothing.
   ctx = { pool, issueInvoice, clearAccessCache } */
async function applyPayment(ctx, p, { source = "webhook", eventType = "" } = {}) {
  const state = stateOf(p);
  if (!state || !p?.id) return { outcome: "ignored", state };
  const { pool } = ctx;
  const found = await findSubscriptionFor(pool, p);
  if (!found) return { outcome: "unknown_subscription", state };

  const result = await inTransaction(pool, async (db) => {
    const s = (await db.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.id = $1 FOR UPDATE`, [found.id])).rows[0];
    const paidAt = mamoTimestamp(p.created_date) || new Date().toISOString();
    const ins = await db.query(
      `INSERT INTO mamo_payments (company_id, subscription_id, mamo_payment_id, state, event_type, amount, currency,
                                  paid_at, error_code, error_message, source, raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
       ON CONFLICT (mamo_payment_id, state) DO NOTHING RETURNING id`,
      [s.company_id, s.id, String(p.id), state, String(eventType || p.event_type || "").slice(0, 60),
        Number.isFinite(Number(p.amount)) ? round2(p.amount) : null, String(p.amount_currency || "AED").slice(0, 10),
        state === "captured" ? paidAt : null, String(p.error_code || "").slice(0, 80), String(p.error_message || "").slice(0, 500),
        source, JSON.stringify(p)]
    );
    if (!ins.rowCount) return { outcome: "duplicate", state, companyId: s.company_id };
    const rowId = ins.rows[0].id;
    const email = emailOf(p);

    if (state === "captured") {
      const paidDay = mamoDay(p.created_date) || uaeToday();
      const start = s.current_period_end ? addDays(s.current_period_end, 1) : (s.commitment_start || paidDay);
      const end = addDays(addMonths(start, 1), -1);
      const count = s.payments_count + 1;
      const commitmentStart = s.commitment_start || start;
      const commitmentEnd = s.commitment_end || addDays(addMonths(commitmentStart, s.months), -1);
      const status = count >= s.months ? "completed" : "active";
      // A renewal taking over: the commitment it renews is finished now.
      if (s.renews_id) {
        await db.query(
          `UPDATE mamo_subscriptions SET status='completed', updated_at=now() WHERE id=$1 AND status IN ('active','past_due')`,
          [s.renews_id]
        );
      }
      await db.query(
        `UPDATE mamo_subscriptions
            SET status=$2, payments_count=$3, commitment_start=$4, commitment_end=$5, current_period_end=$6,
                next_payment_date=$7, past_due_since=NULL, last_error='', customer_email=COALESCE(NULLIF($8,''), customer_email),
                updated_at=now()
          WHERE id=$1`,
        [s.id, status, count, commitmentStart, commitmentEnd, end,
          status === "completed" ? null : (mamoDay(p.next_payment_date) || addDays(end, 1)), email]
      );
      await db.query(`UPDATE mamo_payments SET period_start=$2, period_end=$3 WHERE id=$1`, [rowId, start, end]);
      await db.query(
        `UPDATE companies SET is_trial=false, grace_days=GREATEST(grace_days, $2), updated_at=now() WHERE id=$1`,
        [s.company_id, GRACE_DAYS]
      );
      return { outcome: "captured", state, companyId: s.company_id, paymentRowId: rowId, needsInvoice: true };
    }

    if (state === "failed") {
      // A failure older than the last captured payment is a late, stale delivery.
      const last = (await db.query(
        `SELECT MAX(paid_at) AS t FROM mamo_payments WHERE subscription_id=$1 AND state='captured'`, [s.id]
      )).rows[0]?.t;
      const failedAt = mamoTimestamp(p.created_date);
      const stale = last && failedAt && new Date(failedAt) < new Date(last);
      const captured = (await db.query(
        `SELECT 1 FROM mamo_payments WHERE mamo_payment_id=$1 AND state='captured'`, [String(p.id)]
      )).rowCount;
      const msg = String(p.error_message || p.error_code || "payment failed").slice(0, 500);
      if (!stale && !captured && ["active", "scheduled", "past_due"].includes(s.status)) {
        if (s.renews_id) {
          await db.query(
            `UPDATE mamo_subscriptions SET status='completed', updated_at=now() WHERE id=$1 AND status IN ('active','past_due')`,
            [s.renews_id]
          );
        }
        await db.query(
          `UPDATE mamo_subscriptions SET status='past_due', past_due_since=COALESCE(past_due_since, now()), last_error=$2, updated_at=now() WHERE id=$1`,
          [s.id, msg]
        );
        return { outcome: "past_due", state, companyId: s.company_id };
      }
      await db.query(`UPDATE mamo_subscriptions SET last_error=$2, updated_at=now() WHERE id=$1`, [s.id, msg]);
      return { outcome: stale || captured ? "failed_stale" : "failed_checkout", state, companyId: s.company_id };
    }

    if (state === "card_verified") {
      if (s.status === "pending") {
        await db.query(
          `UPDATE mamo_subscriptions SET status='scheduled', customer_email=COALESCE(NULLIF($2,''), customer_email), updated_at=now() WHERE id=$1`,
          [s.id, email]
        );
      }
      return { outcome: "scheduled", state, companyId: s.company_id };
    }

    if (state === "refunded") {
      const paid = (await db.query(
        `SELECT invoice_id FROM mamo_payments WHERE mamo_payment_id=$1 AND state='captured' AND invoice_id IS NOT NULL`, [String(p.id)]
      )).rows[0];
      if (paid?.invoice_id) {
        await markInvoiceUnpaid(db, paid.invoice_id).catch((e) => { if (e.code !== "not_paid") throw e; });
        await db.query(
          `UPDATE invoices SET status='void', notes=TRIM(notes || ' Refunded through Mamo (' || $2 || ').') WHERE id=$1`,
          [paid.invoice_id, String(p.id)]
        );
      }
      await db.query(`UPDATE mamo_subscriptions SET last_error=$2, updated_at=now() WHERE id=$1`, [s.id, `refunded ${p.id}`]);
      return { outcome: "refunded", state, companyId: s.company_id };
    }

    // partially_refunded: recorded only; the owner decides.
    return { outcome: state, state, companyId: s.company_id };
  });

  if (result.needsInvoice) await ensureInvoice(ctx, result.paymentRowId).catch((e) => {
    // The reconcile sweep retries; the payment itself is already on the books.
    console.error("[mamo] invoice for payment row", result.paymentRowId, "failed:", e?.message || e);
  });
  if (result.companyId && typeof ctx.clearAccessCache === "function") ctx.clearAccessCache(result.companyId);
  return result;
}

/* The PAID invoice for one captured payment — at most one, whoever calls. */
async function ensureInvoice(ctx, paymentRowId) {
  const { pool, issueInvoice } = ctx;
  if (typeof issueInvoice !== "function") return null;
  const claim = await pool.query(
    `UPDATE mamo_payments SET invoicing_at=now()
      WHERE id=$1 AND state='captured' AND invoice_id IS NULL
        AND (invoicing_at IS NULL OR invoicing_at < now() - INTERVAL '10 minutes')
      RETURNING id, company_id, subscription_id, mamo_payment_id, amount::float AS amount,
                to_char(paid_at AT TIME ZONE 'Asia/Dubai', 'YYYY-MM-DD') AS paid_day,
                to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end`,
    [paymentRowId]
  );
  const row = claim.rows[0];
  if (!row) return null;
  const s = (await pool.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.id=$1`, [row.subscription_id])).rows[0];
  const k = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM mamo_payments WHERE subscription_id=$1 AND state='captured' AND id <= $2`, [s.id, row.id]
  )).rows[0].n;
  const base = round2(s.monthly_amount);
  const amount = round2(row.amount ?? base);
  const label = s.term === "custom" ? `custom package, ${s.months}-month commitment` : `single branch, ${s.months}-month commitment`;
  const lines = [{ description: `INSPECT PRO subscription — ${label} — month ${k} of ${s.months}`, qty: 1, unit_price: Math.min(base, amount) }];
  if (amount - base > 0.009) lines.push({ description: "Card processing fee (Mamo)", qty: 1, unit_price: round2(amount - base) });

  return runAsPlatform(async () => {
    const inv = await issueInvoice({
      companyId: row.company_id, issueDate: row.paid_day, periodStart: row.period_start, periodEnd: row.period_end,
      lines, vatPct: 0, notes: `Paid by card through Mamo — payment ${row.mamo_payment_id}`, createdBy: "mamo", kind: "mamo",
    });
    await inTransaction(pool, async (db) => {
      await markInvoicePaid(db, inv.id, { paidAt: row.paid_day, paymentRef: `mamo:${row.mamo_payment_id}` });
      await db.query(`UPDATE mamo_payments SET invoice_id=$2 WHERE id=$1`, [row.id, inv.id]);
    });
    return inv.id;
  });
}

/* ---------------- reconcile (webhooks can be lost) ---------------- */

const asList = (v) => (Array.isArray(v) ? v : Array.isArray(v?.data) ? v.data : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Pull every payment Mamo has for one subscription and apply what is new. */
async function reconcileSubscription(ctx, subId) {
  const { pool } = ctx;
  const s = (await pool.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.id=$1`, [subId])).rows[0];
  if (!s) return { ok: false, error: "not_found" };
  const out = { applied: 0, duplicates: 0, invoiced: 0 };
  if (s.mamo_subscription_id && s.status !== "cancelled") {
    let payments = [];
    try {
      payments = asList(await mamo.subscriptionPayments(s.mamo_subscription_id));
    } catch (e) {
      // 404 = the subscription is not attached to a link yet (no checkout opened).
      if (e.mamoStatus !== 404) throw e;
    }
    payments.sort((a, b) => String(a.created_date || "").localeCompare(String(b.created_date || "")));
    for (const p of payments) {
      const r = await applyPayment(ctx, p, { source: "reconcile" });
      if (r.outcome === "duplicate") out.duplicates += 1;
      else if (r.outcome !== "ignored") out.applied += 1;
    }
  }
  // Captured payments still without their invoice (a crash between the two).
  const missing = await pool.query(
    `SELECT id FROM mamo_payments WHERE subscription_id=$1 AND state='captured' AND invoice_id IS NULL`, [s.id]
  );
  for (const m of missing.rows) if (await ensureInvoice(ctx, m.id)) out.invoiced += 1;

  // A checkout nobody finished: close the link after a few days.
  const fresh = (await pool.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.id=$1`, [s.id])).rows[0];
  if (fresh.status === "pending" && Date.now() - new Date(fresh.created_at).getTime() > PENDING_EXPIRE_DAYS * 86400000) {
    await cancelAtMamo(fresh).catch(() => {});
    await pool.query(
      `UPDATE mamo_subscriptions SET status='expired', cancel_reason='checkout not completed', updated_at=now() WHERE id=$1 AND status='pending'`,
      [s.id]
    );
    out.expired = true;
  }
  return { ok: true, ...out };
}

/* Cancel at Mamo; "already gone" counts as done. */
async function cancelAtMamo(s) {
  if (!s?.mamo_subscription_id) return true;
  try {
    await mamo.cancelSubscription(s.mamo_subscription_id);
    return true;
  } catch (e) {
    if (e.mamoStatus === 404 || e.mamoStatus === 422) return true;
    throw e;
  }
}

/* Before a company is erased: nothing of it may keep charging a card.
   Throws if any open subscription could not be cancelled at Mamo. */
async function cancelCompanySubscriptions(db, companyId, by = "company delete") {
  const open = (await db.query(
    `SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.company_id=$1 AND s.status = ANY($2)`, [companyId, OPEN_STATUSES]
  ).catch(() => ({ rows: [] }))).rows;
  for (const s of open) {
    if (s.mamo_subscription_id && !mamo.configured()) {
      throw Object.assign(new Error("mamo_not_configured"), { status: 503, code: "mamo_cancel_failed" });
    }
    try {
      await cancelAtMamo(s);
    } catch (e) {
      throw Object.assign(new Error(`mamo cancel ${s.mamo_subscription_id}: ${e.detail || e.message}`), { status: 502, code: "mamo_cancel_failed" });
    }
    await db.query(
      `UPDATE mamo_subscriptions SET status='cancelled', cancelled_at=now(), cancelled_by=$2, cancel_reason=$2, updated_at=now() WHERE id=$1`,
      [s.id, by]
    );
  }
  return open.length;
}

/* ---------------- notices (bell, in the company) ---------------- */

async function raiseNotices(pool, raiseAlert) {
  if (typeof raiseAlert !== "function") return;
  const today = uaeToday();
  // A month before a commitment ends, with no renewal on the way.
  const ending = await pool.query(
    `SELECT ${SUB_COLS} FROM mamo_subscriptions s
      WHERE s.status IN ('active','completed') AND s.commitment_end IS NOT NULL
        AND s.commitment_end BETWEEN $1::date AND ($1::date + $2::int)
        AND NOT EXISTS (SELECT 1 FROM mamo_subscriptions r WHERE r.renews_id = s.id AND r.status IN ('scheduled','active','past_due'))`,
    [today, RENEWAL_NOTICE_DAYS]
  );
  for (const s of ending.rows) {
    await raiseAlert(pool, {
      companyId: s.company_id, rule: "billing", severity: "warning",
      title: `Your commitment ends on ${s.commitment_end} — renewal needed`,
      body: `INSPECT PRO will send you a renewal payment link (12 or 6 months). Without a renewal the account turns read-only ${GRACE_DAYS} days after ${s.commitment_end}.`,
      link: "/my-billing", dedupeKey: `billing:renew:${s.id}`, data: { subscriptionId: s.id, commitmentEnd: s.commitment_end },
    }).catch(() => {});
  }
  const late = await pool.query(`SELECT ${SUB_COLS} FROM mamo_subscriptions s WHERE s.status='past_due'`);
  for (const s of late.rows) {
    await raiseAlert(pool, {
      companyId: s.company_id, rule: "billing", severity: "critical",
      title: "Card payment failed",
      body: `Mamo could not charge the card${s.last_error ? ` (${s.last_error})` : ""}. Update the card from Mamo's e-mail or contact us; the account turns read-only ${GRACE_DAYS} days after the paid period ends.`,
      link: "/my-billing", dedupeKey: `billing:past_due:${s.id}:${String(s.current_period_end || "")}`, data: { subscriptionId: s.id },
    }).catch(() => {});
  }
}

/* ---------------- scheduler ---------------- */

let timer = null;
function startMamoScheduler(ctx, { everyMs = 6 * 3600 * 1000 } = {}) {
  if (timer) return;
  let running = false;
  const run = async () => {
    if (running || !mamo.configured()) return;
    running = true;
    try {
      const subs = await ctx.pool.query(
        `SELECT id FROM mamo_subscriptions WHERE status = ANY($1) ORDER BY id`, [OPEN_STATUSES]
      );
      for (const { id } of subs.rows) {
        await reconcileSubscription(ctx, id).catch((e) => console.warn(`[mamo] reconcile #${id}:`, e.detail || e.message));
        await sleep(400); // Mamo: 100 requests / 30 s per IP
      }
      await raiseNotices(ctx.pool, ctx.raiseAlert);
    } catch (e) {
      console.warn("[mamo] sweep failed:", e?.message || e);
    } finally {
      running = false;
    }
  };
  setTimeout(run, 120_000).unref?.();
  timer = setInterval(run, everyMs);
  timer.unref?.();
}

module.exports = {
  PACKAGES, GRACE_DAYS, RENEWAL_NOTICE_DAYS, RENEWAL_OPEN_DAYS, OPEN_STATUSES, SUB_COLS,
  getSettings, saveSettings, offerFor, packageFor, stateOf,
  applyPayment, ensureInvoice, reconcileSubscription, cancelAtMamo, cancelCompanySubscriptions,
  raiseNotices, startMamoScheduler,
  uaeToday, addDays, addMonths, daysBetween, round2,
};
