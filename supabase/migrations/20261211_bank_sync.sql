-- GigBooks: bank sync through Plaid.
-- Run once in the Supabase SQL editor. Safe to run more than once.
--
-- Brings the bank tables up to date (they were first created by an earlier
-- setup) and creates them if this is a fresh project.
--
-- What the app reads and writes:
--   bank_connection_status (view)  -> list of connected banks, no secrets
--   bank_transactions              -> imported transactions waiting for a yes / no
-- Only the Plaid Edge Functions (service role) ever see an access token.
-- Access follows the same rules as the rest of the books:
-- has_account_access (owner + active collaborators) to look,
-- has_account_write_access (owner + Full Access) to change.

-- 1. Connections (holds the Plaid access token) -----------------------------
create table if not exists public.bank_connections (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  plaid_item_id       text not null unique,
  plaid_access_token  text not null,               -- secret: never readable from the browser
  institution_name    text,
  institution_id      text,
  status              text not null default 'active' check (status in ('active','error','disconnected')),
  last_synced_at      timestamptz,
  created_at          timestamptz not null default now(),
  sync_cursor         text                         -- where /transactions/sync left off
);
alter table public.bank_connections add column if not exists error_code text;
create index if not exists bank_connections_user_idx on public.bank_connections(user_id);

-- RLS on with no policies for users at all, and no table rights either:
-- the browser can't read, add, change or delete rows here.
alter table public.bank_connections enable row level security;
revoke all on public.bank_connections from anon, authenticated;

-- What the browser may see about a connection: everything but secrets.
-- Runs as its owner (so it can read past the lock above) and filters rows itself.
create or replace view public.bank_connection_status as
  select id, user_id, institution_name, status, last_synced_at, created_at
  from public.bank_connections
  where public.has_account_access(user_id);

revoke all on public.bank_connection_status from anon, authenticated;
grant select on public.bank_connection_status to authenticated;

-- 2. Imported transactions ---------------------------------------------------
-- amount follows Plaid's sign: positive = money out, negative = money in.
create table if not exists public.bank_transactions (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users(id) on delete cascade,
  bank_connection_id    uuid,
  plaid_transaction_id  text not null unique,
  date                  date not null,
  amount                numeric not null,
  merchant_name         text,
  description           text,
  plaid_category        text,
  status                text not null default 'unclassified' check (status in ('unclassified','matched','dismissed')),
  matched_income_id     uuid references public.income(id) on delete set null,
  matched_expense_id    uuid references public.expenses(id) on delete set null,
  created_at            timestamptz not null default now()
);
alter table public.bank_transactions add column if not exists plaid_account_id text;
create index if not exists bank_transactions_user_date_idx on public.bank_transactions(user_id, date desc);

-- Disconnecting a bank keeps the history you already reviewed.
alter table public.bank_transactions drop constraint if exists bank_transactions_bank_connection_id_fkey;
alter table public.bank_transactions add constraint bank_transactions_bank_connection_id_fkey
  foreign key (bank_connection_id) references public.bank_connections(id) on delete set null;

alter table public.bank_transactions enable row level security;

drop policy if exists "bank_transactions: select accessible" on public.bank_transactions;
create policy "bank_transactions: select accessible" on public.bank_transactions
  for select to authenticated using (public.has_account_access(user_id));

drop policy if exists "bank_transactions: update accessible" on public.bank_transactions;
create policy "bank_transactions: update accessible" on public.bank_transactions
  for update to authenticated
  using (public.has_account_write_access(user_id))
  with check (public.has_account_write_access(user_id));

-- Users only review transactions (approve / dismiss). New ones come from the
-- sync function, and the bank's own records aren't deleted from the browser.
drop policy if exists "bank_transactions: delete accessible" on public.bank_transactions;
revoke all on public.bank_transactions from anon, authenticated;
grant select, update on public.bank_transactions to authenticated;

-- If an approved income / expense is deleted, its link clears and the
-- transaction goes back to review instead of staying "approved" for nothing.
create or replace function public.bank_txn_back_to_review()
returns trigger
language plpgsql
as $$
begin
  if new.status = 'matched' and new.matched_income_id is null and new.matched_expense_id is null then
    new.status := 'unclassified';
  end if;
  return new;
end;
$$;

drop trigger if exists bank_txn_back_to_review on public.bank_transactions;
create trigger bank_txn_back_to_review
  before update on public.bank_transactions
  for each row execute function public.bank_txn_back_to_review();

-- Reviewing may change only the review fields, never the bank's own data.
create or replace function public.bank_txn_review_only()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') and (
       new.user_id is distinct from old.user_id
    or new.bank_connection_id is distinct from old.bank_connection_id
    or new.plaid_transaction_id is distinct from old.plaid_transaction_id
    or new.plaid_account_id is distinct from old.plaid_account_id
    or new.date is distinct from old.date
    or new.amount is distinct from old.amount
    or new.merchant_name is distinct from old.merchant_name
    or new.description is distinct from old.description
    or new.plaid_category is distinct from old.plaid_category) then
    raise exception 'Only the review status of a bank transaction can be changed.';
  end if;
  return new;
end;
$$;

drop trigger if exists bank_txn_review_only on public.bank_transactions;
create trigger bank_txn_review_only
  before update on public.bank_transactions
  for each row execute function public.bank_txn_review_only();

-- 3. Disconnect (database-only fallback; the app uses the plaid-disconnect
-- function, which also removes the bank at Plaid). Owner only. Approved and
-- dismissed transactions stay; ones still waiting for review go.
create or replace function public.disconnect_bank(connection_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from bank_connections where id = connection_id and user_id = auth.uid()) then
    raise exception 'Bank connection not found.';
  end if;
  delete from bank_transactions where bank_connection_id = connection_id and status = 'unclassified';
  delete from bank_connections where id = connection_id;
end;
$$;

revoke all on function public.disconnect_bank(uuid) from public, anon;
grant execute on function public.disconnect_bank(uuid) to authenticated;
