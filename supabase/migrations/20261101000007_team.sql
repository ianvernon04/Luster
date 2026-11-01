-- Team logins and booking alerts.
-- - An owner or manager invites a worker by link; the worker signs in with the invited email and joins with a role
--   (provider, front desk, or manager) and, for anyone who takes appointments, the calendar column that is theirs.
-- - Who may change prices, services, staff and hours was already decided by role (init); managers now also see the team.
-- - Whoever's name is on an appointment hears about it: booked, moved to them, moved, cancelled, or their client arrived.
--   Each alert is a row in notifications (the app lists them) and, on devices that asked for it, a phone notification
--   sent by the "push" edge function (supabase/functions/push), called through pg_net when the row appears.

-- ===================================================================== members
-- one login per calendar column; owners and managers see the whole team
alter table public.members add constraint members_staff_fk foreign key (staff_id) references public.staff (id) on delete set null;
create unique index members_staff_idx on public.members (business_id, staff_id) where staff_id is not null;
drop policy members_read on public.members;
create policy members_read on public.members for select to authenticated
  using (user_id = (select auth.uid()) or public.has_role(business_id, '{owner,manager}'));

-- who may hand out which role: nobody makes owners, only an owner makes managers, owners and managers make the rest
create or replace function public.can_grant(b uuid, r public.member_role) returns boolean
language sql stable security definer set search_path = public as $$
  select case when r = 'owner' then false
              when r = 'manager' then public.has_role(b, '{owner}')
              else public.has_role(b, '{owner,manager}') end
$$;

-- ===================================================================== invites
create table public.invites (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  email       text not null check (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and length(email) <= 254),
  role        public.member_role not null check (role <> 'owner'),
  staff_id    uuid references public.staff (id) on delete set null,
  token       uuid not null default gen_random_uuid() unique,   -- the secret in the invite link
  invited_by  uuid,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at  timestamptz
);
create index invites_business_idx on public.invites (business_id, created_at desc);
alter table public.invites enable row level security;   -- owners and managers read; every write goes through the functions below
create policy invites_read on public.invites for select to authenticated using (public.has_role(business_id, '{owner,manager}'));
revoke all on public.invites from anon;
revoke insert, update, delete on public.invites from authenticated;

create or replace function public.create_invite(p_business uuid, p_email text, p_role public.member_role, p_staff uuid default null)
returns uuid language plpgsql volatile security definer set search_path = public as $$
declare v_email text := lower(btrim(coalesce(p_email, ''))); v_token uuid;
begin
  if not public.can_grant(p_business, p_role) then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or length(v_email) > 254 then
    raise exception 'That email address doesn''t look right.' using errcode = '22023';
  end if;
  if p_staff is not null and not exists (select 1 from staff where id = p_staff and business_id = p_business) then
    raise exception 'staff does not belong to this business' using errcode = '42501';
  end if;
  if exists (select 1 from members m join auth.users u on u.id = m.user_id where m.business_id = p_business and lower(u.email) = v_email) then
    raise exception 'That person already signs in here.' using errcode = '23505';
  end if;
  if p_staff is not null and exists (select 1 from members where business_id = p_business and staff_id = p_staff) then
    raise exception 'Someone already signs in as that team member.' using errcode = '23505';
  end if;
  if (select count(*) from invites where business_id = p_business and created_at > now() - interval '1 day') >= 30 then
    raise exception 'That''s a lot of invites for one day. Try again tomorrow.' using errcode = '54000';
  end if;
  -- a new invite for the same person or the same calendar column replaces the old one
  update invites set revoked_at = now()
   where business_id = p_business and accepted_at is null and revoked_at is null and (email = v_email or (p_staff is not null and staff_id = p_staff));
  insert into invites (business_id, email, role, staff_id, invited_by) values (p_business, v_email, p_role, p_staff, auth.uid())
  returning token into v_token;
  insert into audit_log (business_id, actor, action, entity, detail)
  values (p_business, auth.uid(), 'insert', 'invite', jsonb_build_object('email', v_email, 'role', p_role, 'staff_id', p_staff));
  return v_token;
end $$;

-- what the join screen shows to whoever holds the link (the link itself is the secret)
create or replace function public.invite_info(p_token uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('business', b.name, 'role', i.role, 'email', i.email, 'staff', s.name,
           'status', case when i.revoked_at is not null then 'revoked' when i.accepted_at is not null then 'accepted'
                          when i.expires_at < now() then 'expired' else 'open' end)
  from invites i join businesses b on b.id = i.business_id left join staff s on s.id = i.staff_id
  where i.token = p_token
$$;

-- the invited person, signed in with the invited email, joins the business
create or replace function public.accept_invite(p_token uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare i invites; v_uid uuid := auth.uid(); v_email text; b businesses; v_role public.member_role;
begin
  if v_uid is null then raise exception 'sign in first' using errcode = '42501'; end if;
  select * into i from invites where token = p_token for update;
  if not found or i.revoked_at is not null then raise exception 'This invite was cancelled. Ask for a new one.' using errcode = 'P0002'; end if;
  if i.accepted_at is not null and i.accepted_by is distinct from v_uid then raise exception 'This invite was already used.' using errcode = 'P0002'; end if;
  if i.accepted_at is null and i.expires_at < now() then raise exception 'This invite has expired. Ask for a new one.' using errcode = 'P0002'; end if;
  select lower(email) into v_email from auth.users where id = v_uid;
  if v_email is distinct from lower(i.email) then
    raise exception 'This invite is for %. Sign in with that email.', i.email using errcode = '42501';
  end if;
  if i.accepted_at is null then
    if i.staff_id is not null and exists (select 1 from members where business_id = i.business_id and staff_id = i.staff_id and user_id <> v_uid) then
      raise exception 'Someone already signs in as that team member. Ask for a new invite.' using errcode = '23505';
    end if;
    insert into members (business_id, user_id, role, staff_id) values (i.business_id, v_uid, i.role, i.staff_id)
    on conflict (business_id, user_id) do update
      set role = case when members.role = 'owner' then members.role else excluded.role end,
          staff_id = coalesce(excluded.staff_id, members.staff_id);
    update invites set accepted_at = now(), accepted_by = v_uid where id = i.id;
    insert into audit_log (business_id, actor, action, entity, entity_id, detail)
    values (i.business_id, v_uid, 'insert', 'member', v_uid, jsonb_build_object('role', i.role, 'staff_id', i.staff_id, 'invite', i.id));
  end if;
  select * into b from businesses where id = i.business_id;
  select role into v_role from members where business_id = b.id and user_id = v_uid;
  return jsonb_build_object('id', b.id, 'slug', b.slug, 'name', b.name, 'template_id', b.template_id, 'timezone', b.timezone, 'role', v_role);
end $$;

create or replace function public.revoke_invite(p_invite uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare i invites;
begin
  select * into i from invites where id = p_invite;
  if not found or not public.can_grant(i.business_id, i.role) then raise exception 'not allowed' using errcode = '42501'; end if;
  update invites set revoked_at = now() where id = p_invite and accepted_at is null and revoked_at is null;
end $$;

-- ===================================================================== the team
create or replace function public.team(p_business uuid)
returns table (user_id uuid, email text, role public.member_role, staff_id uuid, since timestamptz, is_me boolean)
language sql stable security definer set search_path = public as $$
  select m.user_id, u.email, m.role, m.staff_id, m.created_at, m.user_id = auth.uid()
  from members m left join auth.users u on u.id = m.user_id
  where m.business_id = p_business and public.has_role(p_business, '{owner,manager}')
  order by m.created_at
$$;

-- change someone's role or which calendar column is theirs. Owners stay owners (an owner may link their own login to a column).
create or replace function public.set_member(p_business uuid, p_user uuid, p_role public.member_role, p_staff uuid default null)
returns void language plpgsql volatile security definer set search_path = public as $$
declare cur public.member_role;
begin
  select role into cur from members where business_id = p_business and user_id = p_user;
  if not found then raise exception 'not on this team' using errcode = 'P0002'; end if;
  if cur = 'owner' then
    if p_user is distinct from auth.uid() or p_role <> 'owner' then raise exception 'not allowed' using errcode = '42501'; end if;
  elsif not (public.can_grant(p_business, cur) and public.can_grant(p_business, p_role)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_staff is not null and not exists (select 1 from staff where id = p_staff and business_id = p_business) then
    raise exception 'staff does not belong to this business' using errcode = '42501';
  end if;
  if p_staff is not null and exists (select 1 from members where business_id = p_business and staff_id = p_staff and user_id <> p_user) then
    raise exception 'Someone already signs in as that team member.' using errcode = '23505';
  end if;
  update members set role = p_role, staff_id = p_staff where business_id = p_business and user_id = p_user;
  insert into audit_log (business_id, actor, action, entity, entity_id, detail)
  values (p_business, auth.uid(), 'update', 'member', p_user, jsonb_build_object('role', p_role, 'staff_id', p_staff));
end $$;

-- take away someone's login. Nobody removes an owner; managers remove front desk and providers only.
create or replace function public.remove_member(p_business uuid, p_user uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare cur public.member_role;
begin
  select role into cur from members where business_id = p_business and user_id = p_user;
  if not found then return; end if;
  if cur = 'owner' or not public.can_grant(p_business, cur) then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from members where business_id = p_business and user_id = p_user;
  delete from notifications where business_id = p_business and user_id = p_user;
  insert into audit_log (business_id, actor, action, entity, entity_id, detail)
  values (p_business, auth.uid(), 'delete', 'member', p_user, jsonb_build_object('role', cur));
end $$;

-- ===================================================================== alerts
create table public.notifications (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  user_id        uuid not null references auth.users (id) on delete cascade,
  kind           text not null check (kind in ('booked', 'moved', 'cancelled', 'arrived', 'test')),
  appointment_id uuid references public.appointments (id) on delete cascade,
  title          text not null,
  body           text not null,
  created_at     timestamptz not null default now(),
  read_at        timestamptz,
  pushed_at      timestamptz,                       -- the push function claimed it
  push_result    text                               -- what the push services answered
);
create index notifications_user_idx on public.notifications (user_id, business_id, created_at desc);
alter table public.notifications enable row level security;   -- each person reads their own; written only by the trigger
create policy notifications_read on public.notifications for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.notifications from anon;
revoke insert, update, delete on public.notifications from authenticated;

create or replace function public.notifications_seen(p_business uuid)
returns void language sql volatile security definer set search_path = public as $$
  update notifications set read_at = now() where user_id = auth.uid() and business_id = p_business and read_at is null
$$;

-- "Send a test" in the app: an alert to yourself, to check that this phone gets them (a few an hour)
create or replace function public.send_test_alert(p_business uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_member(p_business) then raise exception 'not allowed' using errcode = '42501'; end if;
  if (select count(*) from notifications where user_id = auth.uid() and kind = 'test' and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'That''s enough tests for one hour.' using errcode = '54000';
  end if;
  insert into notifications (business_id, user_id, kind, title, body)
  values (p_business, auth.uid(), 'test', 'Booking alerts are on', 'This is how a new booking with you will show up.');
end $$;

-- An appointment changed: tell the person whose name is on it, unless they made the change themselves.
-- The text is fit for a lock screen: first name and last initial, the services and the time. Nothing about health.
create or replace function public.notify_appointment() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_actor uuid := auth.uid(); v_kind text; tz text; c clients; v_who text; v_what text; v_when text; v_title text; v_body text;
begin
  if tg_op = 'INSERT' then
    if new.status in ('cancelled', 'noshow') then return null; end if;
    v_kind := 'booked';
  elsif new.status in ('cancelled', 'noshow') then
    if new.status = 'cancelled' and old.status <> 'cancelled' then v_kind := 'cancelled'; else return null; end if;
  elsif new.staff_id is distinct from old.staff_id then v_kind := 'booked';   -- moved onto someone else's book
  elsif new.status = 'checkedin' and old.status is distinct from 'checkedin' then v_kind := 'arrived';
  elsif new.starts_at is distinct from old.starts_at then v_kind := 'moved';
  else return null;
  end if;
  if new.client_id is null or new.source = 'import' then return null; end if;   -- blocked time, history brought over from another system
  if v_kind <> 'arrived' and new.starts_at < now() - interval '2 hours' then return null; end if;   -- the past, written up after the fact
  if not exists (select 1 from members m where m.business_id = new.business_id and m.staff_id = new.staff_id and m.user_id is distinct from v_actor) then return null; end if;
  select timezone into tz from businesses where id = new.business_id;
  select * into c from clients where id = new.client_id;
  v_who := coalesce(nullif(btrim(c.first_name), ''), 'A client') || coalesce(' ' || nullif(upper(left(btrim(c.last_name), 1)), '') || '.', '');
  v_what := coalesce((select string_agg(x ->> 'name', ' + ') from jsonb_array_elements(new.services) x), 'Appointment');
  v_when := to_char(new.starts_at at time zone tz, 'Dy Mon FMDD, FMHH12:MI AM');
  if v_kind = 'booked' then
    v_title := case when new.source = 'online' and tg_op = 'INSERT' then 'New online booking' else 'New booking' end;
    v_body := v_who || ' · ' || v_what || ' · ' || v_when;
  elsif v_kind = 'moved' then
    v_title := 'Booking moved'; v_body := v_who || ' · ' || v_what || ' · now ' || v_when;
  elsif v_kind = 'cancelled' then
    v_title := 'Booking cancelled'; v_body := v_who || ' · ' || v_what || ' · ' || v_when;
  else
    v_title := v_who || ' is here'; v_body := v_what || ' · ' || to_char(new.starts_at at time zone tz, 'FMHH12:MI AM');
  end if;
  insert into notifications (business_id, user_id, kind, appointment_id, title, body)
  select new.business_id, m.user_id, v_kind, new.id, v_title, v_body
  from members m where m.business_id = new.business_id and m.staff_id = new.staff_id and m.user_id is distinct from v_actor;
  return null;
end $$;
create trigger appointments_notify after insert or update on public.appointments for each row execute function public.notify_appointment();

-- ===================================================================== phone notifications
-- A device that turned alerts on: where its push service takes messages for it, and the keys to encrypt them.
-- Only the big browsers' push services are accepted, so the push function never posts anywhere else.
create table public.push_subscriptions (
  endpoint   text primary key check (length(endpoint) <= 1024 and endpoint ~ '^https://([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)/'),
  user_id    uuid not null references auth.users (id) on delete cascade,
  p256dh     text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}={0,2}$'),
  auth       text not null check (auth ~ '^[A-Za-z0-9_-]{16,30}={0,2}$'),
  device     text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
create policy push_read on public.push_subscriptions for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.push_subscriptions from anon;
revoke insert, update, delete on public.push_subscriptions from authenticated;

create or replace function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text, p_device text default null)
returns void language plpgsql volatile security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'sign in first' using errcode = '42501'; end if;
  insert into push_subscriptions (endpoint, user_id, p256dh, auth, device)
  values (p_endpoint, auth.uid(), p_p256dh, p_auth, left(p_device, 120))
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, created_at = now();
  -- a person's ten newest devices are plenty
  delete from push_subscriptions where user_id = auth.uid() and endpoint not in
    (select endpoint from push_subscriptions where user_id = auth.uid() order by created_at desc limit 10);
end $$;

create or replace function public.drop_push_subscription(p_endpoint text)
returns void language sql volatile security definer set search_path = public as $$
  delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid()
$$;

-- Settings only the database and the push function read: where the function lives, and its keys (made by the function itself).
create table public.app_settings (key text primary key, value text not null, updated_at timestamptz not null default now());
alter table public.app_settings enable row level security;   -- no policies
revoke all on public.app_settings from anon, authenticated;

-- the public half of the push keys, which a device needs to subscribe (null until the push function has made them)
create or replace function public.push_public_key() returns text
language sql stable security definer set search_path = public as $$
  select value from app_settings where key = 'vapid_public'
$$;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then create extension if not exists pg_net; end if;   -- it makes its own schema, net
exception when others then raise notice 'pg_net not enabled: %', sqlerrm;
end $$;

-- a new alert for someone with alerts turned on: ask the push function to deliver it (pg_net posts after the commit)
create or replace function public.push_notification() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_url text; v_key text;
begin
  select value into v_url from app_settings where key = 'push_url';
  select value into v_key from app_settings where key = 'push_key';
  if v_url is null or v_key is null or to_regnamespace('net') is null then return null; end if;
  if not exists (select 1 from push_subscriptions where user_id = new.user_id) then return null; end if;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 8000)'
    using v_url, jsonb_build_object('id', new.id), jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key, 'apikey', v_key);
  return null;
exception when others then
  return null;   -- an alert that can't be pushed is still in the app's list; never fail the booking over it
end $$;
create trigger notifications_push after insert on public.notifications for each row execute function public.push_notification();

-- ===================================================================== grants
revoke execute on function public.can_grant(uuid, public.member_role), public.create_invite(uuid, text, public.member_role, uuid),
  public.invite_info(uuid), public.accept_invite(uuid), public.revoke_invite(uuid), public.team(uuid),
  public.set_member(uuid, uuid, public.member_role, uuid), public.remove_member(uuid, uuid), public.notifications_seen(uuid),
  public.send_test_alert(uuid), public.save_push_subscription(text, text, text, text), public.drop_push_subscription(text), public.push_public_key(),
  public.notify_appointment(), public.push_notification() from public, anon;
revoke execute on function public.notify_appointment(), public.push_notification() from authenticated;
grant execute on function public.invite_info(uuid) to anon, authenticated;
grant execute on function public.can_grant(uuid, public.member_role), public.create_invite(uuid, text, public.member_role, uuid),
  public.accept_invite(uuid), public.revoke_invite(uuid), public.team(uuid), public.set_member(uuid, uuid, public.member_role, uuid),
  public.remove_member(uuid, uuid), public.notifications_seen(uuid), public.send_test_alert(uuid), public.save_push_subscription(text, text, text, text),
  public.drop_push_subscription(text), public.push_public_key() to authenticated;
