-- Run once in the Supabase SQL Editor. This creates one private budget row per signed-in user.
create table if not exists public.budget_sync (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null default 1 check (revision > 0),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.budget_sync enable row level security;
revoke all on public.budget_sync from anon;
grant select, insert, update on public.budget_sync to authenticated;

drop policy if exists "Users can access their own budget" on public.budget_sync;
create policy "Users can access their own budget"
on public.budget_sync
for all to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);
