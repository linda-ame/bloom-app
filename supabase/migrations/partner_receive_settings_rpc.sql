-- Owner can read an accepted partner's Receive alert settings (actual on/off + schedule).

create or replace function public.get_partner_receive_alert_settings(p_partner_id uuid)
returns jsonb
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  raw jsonb;
begin
  if p_partner_id is null then
    return '{}'::jsonb;
  end if;

  -- Caller must be the owner of an accepted link to this partner
  if not exists (
    select 1
    from public.partner_links
    where owner_id = auth.uid()
      and partner_id = p_partner_id
      and status = 'accepted'
  ) then
    return '{}'::jsonb;
  end if;

  select prefs into raw
  from public.notification_prefs
  where user_id = p_partner_id;

  if raw is null then
    return '{}'::jsonb;
  end if;

  return jsonb_build_object(
    'receive_partner_period_logged', coalesce(raw->'receive_partner_period_logged', '{}'::jsonb),
    'receive_partner_fertile_window', coalesce(raw->'receive_partner_fertile_window', '{}'::jsonb),
    'receive_partner_safe_after_fertile', coalesce(raw->'receive_partner_safe_after_fertile', '{}'::jsonb),
    'receive_partner_period_expected', coalesce(raw->'receive_partner_period_expected', '{}'::jsonb)
  );
end;
$$;

revoke all on function public.get_partner_receive_alert_settings(uuid) from public;
grant execute on function public.get_partner_receive_alert_settings(uuid) to authenticated;
