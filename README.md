# INSPECT PRO server

Express + PostgreSQL (Neon), deployed on Render. Layout: see `SERVER_STRUCTURE.md`.

## Card payments (Mamo Business)

One package, billed monthly by card through Mamo:

| Package | Price | Commitment |
|---|---|---|
| Single branch — 12 months | 300 AED / month | 12 monthly charges |
| Single branch — 6 months | 350 AED / month | 6 monthly charges |
| More than one branch | owner-set amount (Platform Center → custom package) | owner-set months |

Company 1 (AL MAWASHI) is `billing_exempt`: never billed, never locked.
Bank-transfer invoices and payment proofs (`/my-billing`) still work beside Mamo.

Code: `utils/mamoClient.cjs` (the only Mamo caller) · `utils/mamoBilling.cjs` (rules) ·
`routes/mamoBilling.cjs` (routes) · `db/mamoSchema.cjs` (tables) · `utils/billingGate.cjs` (read-only when unpaid).

### Environment variables (Render → Environment; locally in `.env`, which is git-ignored)

| Variable | What | Example |
|---|---|---|
| `MAMO_API_KEY` | Mamo API key (Bearer). Sandbox and production keys are different. | `sk-...` |
| `MAMO_BASE_URL` | Which Mamo. Default = sandbox. | `https://sandbox.dev.business.mamopay.com/manage_api/v1` |
| `MAMO_WEBHOOK_AUTH` | A random value Mamo sends back as the `Authorization` header on every webhook. No `<` `>`. | `Bearer 7f3c…` (32+ random chars) |
| `MAMO_WEBHOOK_SECRET` | The `signing_secret` Mamo returns ONCE when the webhook is registered. Checks `Mamo-Signature`. | 64 hex chars |
| `APP_PUBLIC_URL` | The app, for Mamo's return URLs and the terms link. | `https://inspectpro-ae.netlify.app` |
| `API_PUBLIC_URL` | This server's public URL, for the webhook address (Render sets `RENDER_EXTERNAL_URL` itself). | `https://<service>.onrender.com` |

Never put a key in code or in a commit.

### First setup (sandbox)

1. Mamo dashboard (sandbox account) → Developer → API key. The account must be verified, or every call except `GET /me` answers 403.
2. On Render set `MAMO_API_KEY`, `MAMO_BASE_URL` (sandbox), `MAMO_WEBHOOK_AUTH` (a long random value). Deploy.
3. Platform Center → Card subscriptions → **Check Mamo** (`GET /api/billing/mamo/health`) must show the business name.
4. **Register webhook** (`POST /api/billing/mamo/webhooks`). Mamo pings the URL first (the server answers the ping), then returns `signing_secret` **once**: copy it into `MAMO_WEBHOOK_SECRET` on Render and deploy again. Lost it → delete the webhook and register again.
5. Test: in a test company with one branch, open Billing → Subscribe, pay with a sandbox test card (docs.mamopay.com → Sandbox testing: CVV 123, expiry 01/28, 3DS password `Checkout1!`). The webhook log (Platform Center) must show `captured`, the company a paid invoice.

Events registered: `payment.succeeded`, `payment.failed`, `payment.card_verified`, `subscription.succeeded`, `subscription.failed`, `payment.refunded`.

### Switching to production

1. Production Mamo account verified; create a **production** API key.
2. Render: `MAMO_API_KEY` = production key, `MAMO_BASE_URL` = `https://business.mamopay.com/manage_api/v1`, a NEW `MAMO_WEBHOOK_AUTH`. Deploy.
3. Register the webhook again (production is a separate account) and put its new `signing_secret` in `MAMO_WEBHOOK_SECRET`. Deploy.
4. Sandbox subscriptions stay in the database with sandbox ids; cancel any still open from Platform Center before switching, since the production key cannot see them.

### How it behaves

- Checkout = Mamo subscription (`frequency: monthly`, `payment_quantity` = months) + inline payment link. The first month is charged at checkout.
- Every payment (webhook, or the 6-hourly reconcile sweep that catches lost webhooks) is applied once per (payment id, state). A captured month issues a **paid invoice** (so receipts and history stay in one place), moves the paid period on, and ends a trial.
- A failed charge → `past_due` and a bell notice. 7 days after the paid period ends the company turns **read-only**: it can log in and read everything; writes answer `402 subscription_read_only` until it pays.
- No cancel button during a commitment (it is contractual, see the app's `/terms`). 30 days before the end the company is told to renew; a renewal is a new subscription whose first charge falls on the day after the old commitment ends.
- Erasing a company cancels its Mamo subscription first; if Mamo cannot be reached, nothing is deleted. The trial sweep never erases a trial that opened a card checkout.
- Who pays Mamo's fee: Platform Center setting (owner, or customer via `processing_fee_percentage`, shown as a separate invoice line).

### Tests

Against a throwaway LOCAL Postgres only (the suite refuses any non-localhost URL), Mamo faked:

```powershell
$env:TEST_DATABASE_URL = "postgres://tester@localhost:55432/ip_test"; npm test
```
