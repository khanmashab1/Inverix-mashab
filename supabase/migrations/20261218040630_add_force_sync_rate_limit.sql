create table public.force_sync_state (
  id smallint primary key,
  last_requested_at timestamptz,
  window_started_at timestamptz not null default now(),
  window_count integer not null default 0,
  total_requests bigint not null default 0,
  updated_at timestamptz not null default now(),
  constraint force_sync_state_singleton check (id = 1),
  constraint force_sync_state_window_count_nonnegative check (window_count >= 0),
  constraint force_sync_state_total_requests_nonnegative check (total_requests >= 0)
);

insert into public.force_sync_state (id)
values (1)
on conflict (id) do nothing;

alter table public.force_sync_state enable row level security;

revoke all on table public.force_sync_state from public, anon, authenticated;
grant select, insert, update on table public.force_sync_state to service_role;

create or replace function public.claim_force_sync(
  p_cooldown_seconds integer default 30,
  p_window_limit integer default 120
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cooldown integer := least(greatest(coalesce(p_cooldown_seconds, 30), 1), 300);
  v_limit integer := least(greatest(coalesce(p_window_limit, 120), 1), 10000);
  v_now timestamptz := now();
  v_state public.force_sync_state%rowtype;
  v_retry integer;
  v_window_started timestamptz;
  v_window_count integer;
begin
  select *
  into v_state
  from public.force_sync_state
  where id = 1
  for update;

  if not found then
    insert into public.force_sync_state (id) values (1)
    on conflict (id) do nothing;

    select *
    into v_state
    from public.force_sync_state
    where id = 1
    for update;
  end if;

  if v_state.last_requested_at is not null
    and v_now < v_state.last_requested_at + make_interval(secs => v_cooldown)
  then
    v_retry := greatest(
      1,
      ceil(
        extract(
          epoch from (v_state.last_requested_at + make_interval(secs => v_cooldown) - v_now)
        )
      )::integer
    );
    return jsonb_build_object(
      'allowed', false,
      'reason', 'cooldown',
      'retry_after_seconds', v_retry
    );
  end if;

  if v_state.window_started_at is null
    or v_now >= v_state.window_started_at + interval '24 hours'
  then
    v_window_started := v_now;
    v_window_count := 1;
  else
    v_window_started := v_state.window_started_at;
    v_window_count := v_state.window_count + 1;
  end if;

  if v_window_count > v_limit then
    v_retry := greatest(
      1,
      ceil(
        extract(
          epoch from (v_window_started + interval '24 hours' - v_now)
        )
      )::integer
    );
    return jsonb_build_object(
      'allowed', false,
      'reason', 'daily_limit',
      'retry_after_seconds', v_retry
    );
  end if;

  update public.force_sync_state
  set last_requested_at = v_now,
      window_started_at = v_window_started,
      window_count = v_window_count,
      total_requests = total_requests + 1,
      updated_at = v_now
  where id = 1;

  return jsonb_build_object(
    'allowed', true,
    'reason', 'claimed',
    'retry_after_seconds', v_cooldown,
    'cooldown_seconds', v_cooldown,
    'window_limit', v_limit,
    'window_remaining', v_limit - v_window_count
  );
end;
$$;

revoke all on function public.claim_force_sync(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_force_sync(integer, integer) to service_role;

notify pgrst, 'reload schema';
