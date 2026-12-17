create table public.inverter_telemetry (
  id bigint generated always as identity primary key,
  recorded_at timestamptz not null default now(),
  source text not null default 'tumcapp_cloud',
  pv_power_w integer not null default 0,
  pv_voltage_v numeric(6,2) not null default 0,
  grid_power_w integer not null default 0,
  grid_voltage_v numeric(6,2) not null default 0,
  grid_frequency_hz numeric(4,2) not null default 0,
  load_power_w integer not null default 0,
  load_percent numeric(5,2) not null default 0,
  battery_voltage_v numeric(5,2) not null default 0,
  battery_soc_pct numeric(5,2) not null default 0,
  battery_current_a numeric(6,2) not null default 0,
  inverter_temp_c numeric(5,2),
  inverter_mode text,
  fault_code text,
  raw_payload jsonb,
  constraint inverter_telemetry_pv_power_range check (pv_power_w between 0 and 20000),
  constraint inverter_telemetry_pv_voltage_range check (pv_voltage_v between 0 and 500),
  constraint inverter_telemetry_grid_power_range check (grid_power_w between 0 and 20000),
  constraint inverter_telemetry_grid_voltage_range check (grid_voltage_v between 0 and 300),
  constraint inverter_telemetry_grid_frequency_range check (grid_frequency_hz between 0 and 65),
  constraint inverter_telemetry_load_power_range check (load_power_w between 0 and 20000),
  constraint inverter_telemetry_load_percent_range check (load_percent between 0 and 150),
  constraint inverter_telemetry_battery_voltage_range check (battery_voltage_v between 0 and 40),
  constraint inverter_telemetry_battery_soc_range check (battery_soc_pct between 0 and 100),
  constraint inverter_telemetry_battery_current_range check (battery_current_a between -200 and 200),
  constraint inverter_telemetry_temperature_range check (inverter_temp_c is null or inverter_temp_c between -40 and 150),
  constraint inverter_telemetry_source_length check (char_length(source) between 1 and 64),
  constraint inverter_telemetry_mode_length check (inverter_mode is null or char_length(inverter_mode) <= 32),
  constraint inverter_telemetry_fault_length check (fault_code is null or char_length(fault_code) <= 64),
  constraint inverter_telemetry_raw_payload_object check (raw_payload is null or jsonb_typeof(raw_payload) = 'object')
);

create unique index inverter_telemetry_recorded_at_uidx
  on public.inverter_telemetry (recorded_at desc);

create index inverter_telemetry_mode_idx
  on public.inverter_telemetry (inverter_mode)
  where inverter_mode is not null;

alter table public.inverter_telemetry enable row level security;

create policy "inverter_telemetry_select_dashboard"
  on public.inverter_telemetry
  for select
  to anon, authenticated
  using (true);

create policy "inverter_telemetry_insert_service_role"
  on public.inverter_telemetry
  for insert
  to service_role
  with check (true);

create policy "inverter_telemetry_update_service_role"
  on public.inverter_telemetry
  for update
  to service_role
  using (true)
  with check (true);

create policy "inverter_telemetry_delete_service_role"
  on public.inverter_telemetry
  for delete
  to service_role
  using (true);

revoke all on table public.inverter_telemetry from public, anon, authenticated;
grant select on table public.inverter_telemetry to anon, authenticated;
grant all privileges on table public.inverter_telemetry to service_role;
grant usage, select on sequence public.inverter_telemetry_id_seq to service_role;

create view public.latest_inverter_status
with (security_invoker = true) as
select
  id,
  recorded_at,
  source,
  pv_power_w,
  pv_voltage_v,
  grid_power_w,
  grid_voltage_v,
  grid_frequency_hz,
  load_power_w,
  load_percent,
  battery_voltage_v,
  battery_soc_pct,
  battery_current_a,
  inverter_temp_c,
  inverter_mode,
  fault_code,
  raw_payload,
  round((extract(epoch from (now() - recorded_at)) / 60.0)::numeric, 2) as minutes_since_last_update
from public.inverter_telemetry
order by recorded_at desc, id desc
limit 1;

revoke all on table public.latest_inverter_status from public, anon, authenticated;
grant select on table public.latest_inverter_status to anon, authenticated, service_role;

alter table public.inverter_telemetry replica identity full;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'inverter_telemetry'
  ) then
    alter publication supabase_realtime add table public.inverter_telemetry;
  end if;
end
$$;
