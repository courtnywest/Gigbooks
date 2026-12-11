# GigBooks server setup

The app works without any of this. Each part switches on a feature.

## 1. Database migrations

Run each file in `migrations/` once, in order, in **Supabase → SQL Editor**:

| File | Switches on |
| --- | --- |
| `20261030_rate_benchmarks_and_referrals.sql` | Rate benchmarks, invite counts |
| `20261102_billing_and_card_payments.sql` | Free / Pro plans, card payments on invoices |
| `20261103_product_events.sql` | First-party product analytics (no financial details) |
| `20261106_app_errors.sql` | Error reports when something breaks (no financial details) |
| `20261211_bank_sync.sql` | Bank sync through Plaid (see section 7) |

After the billing migration, the app starts showing plans:
- Everyone who already has an account becomes a founding member, with Pro free through 2027 (change the date in the file first if you want).
- New sign-ups get a 14-day Pro trial with no card.

## 2. Stripe

### Products
In the Stripe dashboard, create a product **GigBooks Pro** with one recurring price: **$12.00 per month**.

Copy its price ID (`price_…`).

### Connect (card payments on invoices)
In **Settings → Connect**, turn on Connect with **Express** accounts. Card payments are part of Pro and GigBooks takes no application fee; only Stripe's own processing fee applies.

### Customer portal
In **Settings → Billing → Customer portal**, turn the portal on and allow cancelling.

## 3. Function secrets

In **Supabase → Edge Functions → Secrets**, add:

| Name | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | `sk_live_…` (or `sk_test_…` while testing) |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` from step 5 |
| `STRIPE_PRICE_MONTHLY` | the $12/month price ID |
| `APP_URL` | where GigBooks is hosted, e.g. `https://your-app.vercel.app/` |

## 4. Deploy the functions

```bash
supabase functions deploy billing
```

```bash
supabase functions deploy stripe-connect
```

```bash
supabase functions deploy pay-invoice --no-verify-jwt
```

```bash
supabase functions deploy stripe-webhook --no-verify-jwt
```

`pay-invoice` and `stripe-webhook` are called by people and services that aren't signed in to GigBooks (the brand paying, and Stripe), so they skip the sign-in check. `pay-invoice` only works with an invoice's unguessable token, and `stripe-webhook` verifies Stripe's signature on every request.

## 5. Stripe webhook

In **Developers → Webhooks**, add an endpoint:

- URL: `https://<your-project>.supabase.co/functions/v1/stripe-webhook`
- Events: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`
- Turn on **Listen to events on Connected accounts** and add `account.updated`

Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.

## 6. Enforce Pro on the server (recommended)

The app hides Pro features from Free accounts, but that check runs in the browser. To fully enforce plans, add this near the top of the existing `ask-books`, `read-contract` and `send-invoice-email` functions (the Plaid functions already check it), after you've looked up the signed-in user:

```ts
const { data: pro } = await admin.rpc("is_pro", { uid: user.id });
if (!pro) return json({ error: "This is a Pro feature." }, 402);
```

## Test it end to end

1. Use Stripe test keys (`sk_test_…`) and test prices.
2. In GigBooks, open **Settings → Business → Getting paid → Card payments → Set up**, and finish Stripe's test onboarding.
3. Download an invoice. It now has a **Card or bank** link.
4. Open the link and pay with card `4242 4242 4242 4242`.
5. The invoice should switch to Paid, and the payment should appear under Income.
6. Upgrade from **Settings → Account → Plan & billing** with the same test card.

## 7. Bank sync (Plaid)

Connected banks bring transactions into **Money → Accounts** for a quick yes or no. Nothing is added to the books until someone approves it.

### Secrets
In **Supabase → Edge Functions → Secrets**, add:

| Name | Value |
| --- | --- |
| `PLAID_CLIENT_ID` | from the Plaid dashboard → Developers → Keys |
| `PLAID_SECRET` | the **Sandbox** secret while testing; the **Production** secret once Plaid approves you |
| `PLAID_ENV` | `sandbox` while testing, `production` later |

Going live is only a secret change: swap `PLAID_SECRET` and set `PLAID_ENV` to `production`. No code changes.

### Run the migration
Run `migrations/20261211_bank_sync.sql` in the SQL editor (safe to run more than once).

It creates:
- `bank_connections`: holds Plaid access tokens. Locked: the browser can't read, add, change or delete rows. Only the functions below can.
- `bank_connection_status`: what the app shows about each bank (name, status, last sync). No secrets.
- `bank_transactions`: imported transactions. People with access can approve or dismiss them; nobody can edit the bank's amounts, dates or names, or add fake ones, from the browser. If an approved income or expense is later deleted, its bank transaction goes back to review.
- Owners and Full Access collaborators can review; Read Only collaborators can only look (the same `has_account_access` / `has_account_write_access` rules as the rest of the books).
- Disconnecting a bank keeps transactions you already approved or dismissed.

### Deploy the functions
```bash
supabase functions deploy plaid-link-token
```
```bash
supabase functions deploy plaid-exchange-token
```
```bash
supabase functions deploy plaid-sync-transactions
```
```bash
supabase functions deploy plaid-disconnect
```
All four require a signed-in user (leave **Verify JWT** on).

| Function | What it does |
| --- | --- |
| `plaid-link-token` | Opens Plaid's connect window |
| `plaid-exchange-token` | Saves the new connection and pulls the first batch of transactions |
| `plaid-sync-transactions` | Pulls new transactions for every bank on the books; flags banks that need reconnecting |
| `plaid-disconnect` | Removes the bank at Plaid (so it stops counting toward Plaid's bill) and here |

Pending transactions are skipped; they arrive once they post. Transactions already approved or dismissed are never changed by a sync.

### Test it in Sandbox
1. **Money → Accounts → Connect Bank**.
2. Pick any bank, sign in with `user_good` / `pass_good`, and use code `1234` if asked.
3. Sandbox transactions can take a minute to be ready. Press **Sync now** until they appear.
4. Approve one, and check it shows up under Money in or Money out.
5. **Settings → Connections → Connected Accounts → Disconnect**: the bank disappears and unreviewed transactions from it go away.

The sync logic has its own tests: `deno test supabase/functions/_shared/plaid_sync.test.ts`
