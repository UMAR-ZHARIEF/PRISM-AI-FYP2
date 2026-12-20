-- 0022_school_holidays.sql
-- School holiday calendar: the dates on which no attendance is expected, so
-- the daily absence email digest skips the day (weekends are handled in code).
-- Staff can read the list; only admins can change it.

create table if not exists public.school_holidays (
  id           uuid primary key default gen_random_uuid(),
  holiday_date date not null unique,
  name         text not null,
  created_at   timestamptz not null default now()
);

alter table public.school_holidays enable row level security;

-- Staff (admin/teacher) may read the holiday list (the digest does not go
-- through RLS: server.js uses the service-role key).
drop policy if exists school_holidays_select_staff on public.school_holidays;
create policy school_holidays_select_staff on public.school_holidays
  for select to authenticated
  using (public.is_staff());

-- Only admins may insert / update / delete. House pattern from 0005
-- (app_settings_write_admin): a single FOR ALL policy with USING + CHECK.
drop policy if exists school_holidays_write_admin on public.school_holidays;
create policy school_holidays_write_admin on public.school_holidays
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());
