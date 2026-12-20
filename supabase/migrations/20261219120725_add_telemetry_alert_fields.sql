begin;

alter table public.inverter_telemetry
  add column if not exists fault1 text not null default '0',
  add column if not exists warning jsonb not null default '[]'::jsonb;

alter table public.inverter_telemetry
  drop constraint if exists inverter_telemetry_fault1_length,
  drop constraint if exists inverter_telemetry_warning_is_array,
  add constraint inverter_telemetry_fault1_length
    check (char_length(fault1) <= 32),
  add constraint inverter_telemetry_warning_is_array
    check (jsonb_typeof(warning) = 'array');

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
  t.fault1,
  t.warning,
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
