-- GigBooks: bank sync through Plaid.
-- Run once in the Supabase SQL editor. Safe to run more than once.
--
-- What the app reads and writes:
--   bank_connection_status (view)  -> list of connected banks, no secrets
--   bank_transactions              -> imported transactions waiting for a yes / no
--   disconnect_bank(connection_id) -> remove a bank
-- Only the Plaid Edge Functions (service role) ever see an access token.

-- 1. Who can see a workspace ------------------------------------------------
-- Owner, or an active collaborator on the owner's books. Read Only
-- collaborators can look; Full Access collaborators can also change.
-- Collaborators are matched by the verified email on their sign-in.
create or replace function public.bank_can_access(p_owner uuid, p_write boolean)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select p_owner = auth.uid()
      or exists (
        select 1 from account_collaborators c
        where c.owner_id = p_owner
          and c.status = 'active'
          and lower(c.invited_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
          and (not p_write or c.role <> 'read_only')
      );
$$;

revoke all on function public.bank_can_access(uuid, boolean) from public;
grant execute on function public.bank_can_access(uuid, boolean) to authenticated;

-- 2. Connections (holds the Plaid access token) -----------------------------
create table if not exists public.bank_connections (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  plaid_item_id     text not null unique,
  access_token      text not null,                 -- secret: never readable from the browser
  institution_id    text,
  institution_name  text,
  status            text not null default 'active' check (status in ('active','error')),
  error_code        text,
  sync_cursor       text,                          -- where /transactions/sync left off
  last_synced_at    timestamptz,
  created_at        timestamptz not null default now()
);

create index if not exists bank_connections_user_idx on public.bank_connections(user_id);

-- RLS on with no policies for users at all: the browser can't read,
-- insert, change or delete rows here. Only the service role can.
alter table public.bank_connections enable row level security;
revoke all on public.bank_connections from anon, authenticated;

-- What the browser is allowed to see about a connection: everything but secrets.
-- Runs as its owner (bypassing the table lock above), so it filters rows itself.
create or replace view public.bank_connection_status as
  select id, user_id, institution_name, status, last_synced_at, created_at
  from public.bank_connections
  where public.bank_can_access(user_id, false);

revoke all on public.bank_connection_status from anon;
grant select on public.bank_connection_status to authenticated;

-- 3. Imported transactions ---------------------------------------------------
-- amount follows Plaid's sign: positive = money out, negative = money in.
create table if not exists public.bank_transactions (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users(id) on delete cascade,
  bank_connection_id    uuid references public.bank_connections(id) on delete set null,
  plaid_transaction_id  text not null unique,
  plaid_account_id      text,
  date                  date not null,
  amount                numeric(14,2) not null,
  merchant_name         text,
  description           text,
  plaid_category        text,
  status                text not null default 'unclassified' check (status in ('unclassified','matched','dismissed')),
  matched_income_id     uuid,
  matched_expense_id    uuid,
  created_at            timestamptz not null default now()
);

create index if not exists bank_transactions_user_date_idx on public.bank_transactions(user_id, date desc);

-- Link approvals to the income / expense they created. If that entry is
-- later deleted, the link clears (and the trigger below sends the
-- transaction back to review). Only added when the id types line up.
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='income' and column_name='id' and data_type='uuid')
     and not exists (select 1 from pg_constraint where conname='bank_transactions_matched_income_fk') then
    alter table public.bank_transactions add constraint bank_transactions_matched_income_fk
      foreign key (matched_income_id) references public.income(id) on delete set null;
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='expenses' and column_name='id' and data_type='uuid')
     and not exists (select 1 from pg_constraint where conname='bank_transactions_matched_expense_fk') then
    alter table public.bank_transactions add constraint bank_transactions_matched_expense_fk
      foreign key (matched_expense_id) references public.expenses(id) on delete set null;
  end if;
end $$;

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

alter table public.bank_transactions enable row level security;

drop policy if exists "read bank transactions" on public.bank_transactions;
create policy "read bank transactions" on public.bank_transactions
  for select to authenticated
  using (public.bank_can_access(user_id, false));

-- Users only review transactions (approve / dismiss). New ones come from
-- the sync function; nobody inserts or deletes them from the browser.
drop policy if exists "review bank transactions" on public.bank_transactions;
create policy "review bank transactions" on public.bank_transactions
  for update to authenticated
  using (public.bank_can_access(user_id, true))
  with check (public.bank_can_access(user_id, true));

revoke all on public.bank_transactions from anon;
revoke insert, delete on public.bank_transactions from authenticated;
grant select, update on public.bank_transactions to authenticated;

-- Reviewing may change only the review fields, never the bank's own data.
create or replace function public.bank_txn_review_only()
returns trigger
language plpgsql
as $$
begin
  if current_user = 'authenticated' and (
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

-- 4. Disconnect ---------------------------------------------------------------
-- Owner only. Removes the connection and the token. Transactions already
-- approved or dismissed stay (they're part of your history); ones still
-- waiting for review from that bank are removed.
create or replace function public.disconnect_bank(connection_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  owner uuid;
begin
  select user_id into owner from bank_connections where id = connection_id;
  if owner is null or owner <> auth.uid() then
    raise exception 'Bank connection not found.';
  end if;
  delete from bank_transactions where bank_connection_id = connection_id and status = 'unclassified';
  delete from bank_connections where id = connection_id;
end;
$$;

revoke all on function public.disconnect_bank(uuid) from public;
grant execute on function public.disconnect_bank(uuid) to authenticated;
