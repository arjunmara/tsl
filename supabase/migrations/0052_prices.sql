-- 0052_prices.sql: what the Paid tier and a custom Template cost (Story 8.1).
-- app.price: one row per product, integer paisa plus an ISO currency, never a float. Every client role reads it; none writes it
--   (the founder changes a figure in the SQL Editor, see the README). Not logged: the Activity log belongs to a Tournament and a price has none.
-- Seed: the recommended defaults. `on conflict do nothing`, so running this again never overwrites a figure the founder has set.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create table if not exists app.price (
  product text primary key check (product in ('paid_season', 'custom_template')),
  amount_paisa bigint not null check (amount_paisa > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  updated_at timestamptz not null default now()
);

alter table app.price enable row level security;
drop policy if exists everyone_read on app.price;
create policy everyone_read on app.price for select to anon, authenticated using (true);
revoke all on app.price from public, anon, authenticated;
grant select on app.price to anon, authenticated;

insert into app.price (product, amount_paisa, currency) values ('paid_season', 500000, 'NPR'), ('custom_template', 1500000, 'NPR')
on conflict do nothing;
