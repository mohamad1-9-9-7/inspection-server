/* ============================================================
   Card subscriptions through Mamo — tables (see utils/mamoBilling.cjs).

   companies gains:
     billing_exempt  never billed, never locked (AL MAWASHI, company 1 —
                     set once, when the column is first created)
     grace_days      days after end_date before the company turns read-only
                     (7 once it pays by card)
     custom_monthly  owner-set monthly amount for a custom (multi-branch) package
     custom_months   its commitment length

   mamo_subscriptions  one row per commitment (12 / 6 / custom months)
   mamo_payments       one row per (Mamo payment id, state) — the dedupe key
   mamo_webhook_log    every delivery as received, accepted or refused

   Additive and idempotent, like db/schema.cjs: a failed step logs and the
   server still starts.
============================================================ */
module.exports = async function ensureMamoSchema(pool) {
  try {
    const had = await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'companies' AND column_name = 'billing_exempt'`
    );
    await pool.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS billing_exempt BOOLEAN NOT NULL DEFAULT false`);
    if (!had.rowCount) {
      await pool.query(`UPDATE companies SET billing_exempt = true WHERE id = 1`);
      console.log("[mamo] company 1 marked billing-exempt (first run)");
    }
    await pool.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS grace_days INT NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS custom_monthly NUMERIC(10,2)`);
    await pool.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS custom_months INT`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS mamo_subscriptions (
        id                   SERIAL PRIMARY KEY,
        company_id           INT           NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
        term                 TEXT          NOT NULL,
        months               INT           NOT NULL,
        monthly_amount       NUMERIC(10,2) NOT NULL,
        currency             TEXT          NOT NULL DEFAULT 'AED',
        fee_payer            TEXT          NOT NULL DEFAULT 'owner',
        fee_pct              NUMERIC(5,2)  NOT NULL DEFAULT 0,
        mamo_subscription_id TEXT,
        mamo_link_id         TEXT,
        payment_url          TEXT          NOT NULL DEFAULT '',
        customer_email       TEXT          NOT NULL DEFAULT '',
        status               TEXT          NOT NULL DEFAULT 'pending',
        payments_count       INT           NOT NULL DEFAULT 0,
        commitment_start     DATE,
        commitment_end       DATE,
        current_period_end   DATE,
        next_payment_date    DATE,
        past_due_since       TIMESTAMPTZ,
        renews_id            INT REFERENCES mamo_subscriptions(id) ON DELETE SET NULL,
        last_error           TEXT          NOT NULL DEFAULT '',
        created_by           TEXT          NOT NULL DEFAULT '',
        cancelled_at         TIMESTAMPTZ,
        cancelled_by         TEXT          NOT NULL DEFAULT '',
        cancel_reason        TEXT          NOT NULL DEFAULT '',
        created_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
        updated_at           TIMESTAMPTZ   NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mamo_subs_company ON mamo_subscriptions(company_id, created_at DESC)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_mamo_subs_mamo_id ON mamo_subscriptions(mamo_subscription_id) WHERE mamo_subscription_id IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mamo_subs_link ON mamo_subscriptions(mamo_link_id)`);
    // One running commitment per company (a renewal waits as 'scheduled').
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_mamo_subs_running ON mamo_subscriptions(company_id) WHERE status IN ('active','past_due')`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS mamo_payments (
        id               SERIAL PRIMARY KEY,
        company_id       INT           NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
        subscription_id  INT           NOT NULL REFERENCES mamo_subscriptions(id) ON DELETE CASCADE,
        mamo_payment_id  TEXT          NOT NULL,
        state            TEXT          NOT NULL,
        event_type       TEXT          NOT NULL DEFAULT '',
        amount           NUMERIC(12,2),
        currency         TEXT          NOT NULL DEFAULT 'AED',
        paid_at          TIMESTAMPTZ,
        period_start     DATE,
        period_end       DATE,
        invoice_id       INT REFERENCES invoices(id) ON DELETE SET NULL,
        invoicing_at     TIMESTAMPTZ,
        error_code       TEXT          NOT NULL DEFAULT '',
        error_message    TEXT          NOT NULL DEFAULT '',
        source           TEXT          NOT NULL DEFAULT 'webhook',
        raw_payload      JSONB         NOT NULL DEFAULT '{}'::jsonb,
        created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
        UNIQUE (mamo_payment_id, state)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mamo_payments_sub ON mamo_payments(subscription_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mamo_payments_company ON mamo_payments(company_id, created_at DESC)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS mamo_webhook_log (
        id               BIGSERIAL PRIMARY KEY,
        company_id       INT,
        received_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
        event_type       TEXT          NOT NULL DEFAULT '',
        mamo_payment_id  TEXT          NOT NULL DEFAULT '',
        verified         BOOLEAN       NOT NULL DEFAULT false,
        outcome          TEXT          NOT NULL DEFAULT '',
        ip               TEXT          NOT NULL DEFAULT '',
        payload          JSONB         NOT NULL DEFAULT '{}'::jsonb
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mamo_webhook_log_time ON mamo_webhook_log(received_at DESC)`);
  } catch (e) {
    console.warn("[schema] mamo billing tables skipped:", e?.message || e);
  }
};
