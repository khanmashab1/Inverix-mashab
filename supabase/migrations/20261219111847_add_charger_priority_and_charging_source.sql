begin;

alter table public.inverter_telemetry
  add column if not exists charging_current numeric,
  add column if not exists battery_charging_power numeric;

alter table public.inverter_telemetry
  drop constraint if exists inverter_telemetry_charging_current_range,
  drop constraint if exists inverter_telemetry_battery_charging_power_range,
  add constraint inverter_telemetry_charging_current_range
    check (charging_current is null or charging_current between 0 and 300),
  add constraint inverter_telemetry_battery_charging_power_range
    check (battery_charging_power is null or battery_charging_power between 0 and 20000);

create table if not exists public.charger_priority_state (
  id smallint primary key default 1 check (id = 1),
  charger_priority_code text,
  fetched_at timestamptz,
  last_attempt_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint charger_priority_state_code_format
    check (charger_priority_code is null or charger_priority_code ~ '^[0-9]{1,4}$')
);

alter table public.charger_priority_state enable row level security;

revoke all on table public.charger_priority_state from public, anon, authenticated;
grant select on table public.charger_priority_state to anon, authenticated;
grant select, insert, update, delete on table public.charger_priority_state to service_role;

drop policy if exists charger_priority_state_select_dashboard on public.charger_priority_state;
create policy charger_priority_state_select_dashboard
  on public.charger_priority_state
  for select
  to anon, authenticated
  using (true);

drop policy if exists charger_priority_state_insert_service_role on public.charger_priority_state;
create policy charger_priority_state_insert_service_role
  on public.charger_priority_state
  for insert
  to service_role
  with check (true);

drop policy if exists charger_priority_state_update_service_role on public.charger_priority_state;
create policy charger_priority_state_update_service_role
  on public.charger_priority_state
  for update
  to service_role
  using (true)
  with check (true);

drop policy if exists charger_priority_state_delete_service_role on public.charger_priority_state;
create policy charger_priority_state_delete_service_role
  on public.charger_priority_state
  for delete
  to service_role
  using (true);

drop view if exists public.latest_inverter_status;

create view public.latest_inverter_status
with (security_invoker = true) as
select
  t.id,
  t.recorded_at,
  t.device_sn,
  t.pv_w,
  t.pv_v,
  t.pv_today_kwh,
  t.grid_w,
  t.grid_v,
  t.grid_hz,
  t.load_w,
  t.load_ratio_pct,
  t.battery_soc,
  t.battery_v,
  t.battery_a,
  t.charging_current,
  t.battery_charging_power,
  t.battery_temp,
  t.inverter_temp,
  t.work_mode,
  t.source,
  t.created_at,
  cps.charger_priority_code,
  cps.fetched_at as charger_priority_fetched_at,
  extract(epoch from (now() - t.recorded_at)) / 60.0 as age_minutes,
  case
    when extract(epoch from (now() - t.recorded_at)) / 60.0 <= 12 then 'active'
    when extract(epoch from (now() - t.recorded_at)) / 60.0 <= 30 then 'stale'
    else 'offline'
  end as connection_status,
  (extract(epoch from (now() - t.recorded_at)) / 60.0 <= 12) as is_active
from public.inverter_telemetry t
left join public.charger_priority_state cps on cps.id = 1
order by t.recorded_at desc
limit 1;

revoke all on table public.latest_inverter_status from public, anon, authenticated;
grant select on table public.latest_inverter_status to anon, authenticated, service_role;

notify pgrst, 'reload schema';

commit;
