-- Allow accepted partners to read the owner's suggested partner-alert schedule
-- (frequency / hours / days_before only — not full notification prefs).

create or replace function public.get_owner_partner_alert_timing(p_owner_id uuid)
returns jsonb
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  result jsonb := '{}'::jsonb;
  raw jsonb;
begin
  if p_owner_id is null or not public.is_partner_of(p_owner_id) then
    return '{}'::jsonb;
  end if;

  select prefs into raw
  from public.notification_prefs
  where user_id = p_owner_id;

  if raw is null then
    return '{}'::jsonb;
  end if;

  result := jsonb_build_object(
    'receive_partner_fertile_window', jsonb_build_object(
      'frequency', coalesce((raw #>> '{partner_fertile_window,frequency}')::int, 1),
      'hours', coalesce(raw #> '{partner_fertile_window,hours}', '[20]'::jsonb),
      'days_before', coalesce((raw #>> '{partner_fertile_window,days_before}')::int, 2)
    ),
    'receive_partner_safe_after_fertile', jsonb_build_object(
      'frequency', coalesce((raw #>> '{partner_safe_after_fertile,frequency}')::int, 1),
      'hours', coalesce(raw #> '{partner_safe_after_fertile,hours}', '[20]'::jsonb),
      'days_before', coalesce((raw #>> '{partner_safe_after_fertile,days_before}')::int, 2)
    ),
    'receive_partner_period_expected', jsonb_build_object(
      'frequency', coalesce((raw #>> '{partner_period_expected,frequency}')::int, 1),
      'hours', coalesce(raw #> '{partner_period_expected,hours}', '[20]'::jsonb),
      'days_before', coalesce((raw #>> '{partner_period_expected,days_before}')::int, 3)
    )
  );

  return result;
end;
$$;

revoke all on function public.get_owner_partner_alert_timing(uuid) from public;
grant execute on function public.get_owner_partner_alert_timing(uuid) to authenticated;
