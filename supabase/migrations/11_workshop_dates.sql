-- ============================================================
-- Appointment dates on workshop orders, next to the overall deadline.
-- Midnight local time means "the day is known, the time is not". Safe to rerun.
-- ============================================================
alter table public.workshop_orders
  add column if not exists measure_at timestamptz,
  add column if not exists install_at timestamptz;

create index if not exists workshop_orders_measure_idx on public.workshop_orders (measure_at);
create index if not exists workshop_orders_install_idx on public.workshop_orders (install_at);

notify pgrst, 'reload schema';
