-- OAF event registration: database schema for Supabase (PostgreSQL)
-- Paste this whole file into Supabase > SQL Editor and press Run.
-- It is safe to run on a new, empty project.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.events (
  id                uuid primary key default gen_random_uuid(),
  title             text not null check (length(trim(title)) between 1 and 200),
  event_date        date not null,
  location          text check (length(location) <= 200),
  registration_open boolean not null default true,
  created_at        timestamptz not null default now()
);

-- One row per family / submitted form.
create table public.registrations (
  id          uuid primary key default gen_random_uuid(),
  event_id    uuid not null references public.events(id) on delete cascade,
  email       text not null check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 254),
  phone       text check (length(phone) <= 40),
  consent_at  timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

-- A family can only register once per event (same email address).
create unique index registrations_event_email_key
  on public.registrations (event_id, lower(email));

-- One row per person in the family.
create table public.attendees (
  id              uuid primary key default gen_random_uuid(),
  registration_id uuid not null references public.registrations(id) on delete cascade,
  full_name       text not null check (length(trim(full_name)) between 1 and 120),
  gender          text not null check (gender in ('Female', 'Male', 'Other', 'Prefer not to say')),
  age             integer not null check (age between 0 and 120),
  age_group       text generated always as (
    case
      when age <= 5  then '0-5'
      when age <= 12 then '6-12'
      when age <= 17 then '13-17'
      when age <= 35 then '18-35'
      when age <= 60 then '36-60'
      else '61+'
    end
  ) stored,
  is_child        boolean generated always as (age < 18) stored,
  attended        boolean not null default false,
  created_at      timestamptz not null default now()
);

create index attendees_registration_idx on public.attendees (registration_id);
create index registrations_event_idx    on public.registrations (event_id);

-- People allowed into the admin dashboard.
create table public.admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- Access rules: the public can never read or change these tables directly.
-- ---------------------------------------------------------------------------

alter table public.events        enable row level security;
alter table public.registrations enable row level security;
alter table public.attendees     enable row level security;
alter table public.admins        enable row level security;

revoke all on public.events, public.registrations, public.attendees, public.admins from anon, authenticated;

create function public.is_admin()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.admins where user_id = (select auth.uid()));
$$;

revoke execute on function public.is_admin() from public, anon;
grant  execute on function public.is_admin() to authenticated;

grant select, insert, update, delete on public.events to authenticated;
grant select, update, delete on public.registrations to authenticated;
grant select, update, delete on public.attendees to authenticated;
grant select on public.admins to authenticated;

create policy admin_events        on public.events        for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy admin_registrations on public.registrations for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy admin_attendees     on public.attendees     for all to authenticated using (public.is_admin()) with check (public.is_admin());
create policy admin_read_self     on public.admins        for select to authenticated using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Public functions: the only two things a visitor without a login can do.
-- ---------------------------------------------------------------------------

-- Lists events that are open for registration (no personal data).
create function public.open_events()
returns table (id uuid, title text, event_date date, location text)
language sql stable security definer
set search_path = ''
as $$
  select e.id, e.title, e.event_date, e.location
  from public.events e
  where e.registration_open
  order by e.event_date;
$$;

-- Saves one family's registration in a single all-or-nothing step.
-- p_people is a JSON array: [{"full_name":"...","gender":"Female","age":34}, ...]
create function public.register_family(
  p_event_id uuid,
  p_email    text,
  p_phone    text,
  p_consent  boolean,
  p_people   jsonb
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_registration_id uuid;
  v_person jsonb;
  v_age_text text;
begin
  if p_consent is not true then
    raise exception 'consent_required' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.events where id = p_event_id and registration_open) then
    raise exception 'event_closed' using errcode = 'P0001';
  end if;

  if jsonb_typeof(p_people) is distinct from 'array'
     or jsonb_array_length(p_people) not between 1 and 20 then
    raise exception 'invalid_people' using errcode = 'P0001';
  end if;

  begin
    insert into public.registrations (event_id, email, phone)
    values (p_event_id, lower(trim(p_email)), nullif(trim(coalesce(p_phone, '')), ''))
    returning id into v_registration_id;
  exception
    when unique_violation then
      raise exception 'already_registered' using errcode = 'P0001';
    when check_violation then
      raise exception 'invalid_details' using errcode = 'P0001';
  end;

  for v_person in select * from jsonb_array_elements(p_people) loop
    v_age_text := v_person ->> 'age';
    if v_age_text is null or v_age_text !~ '^[0-9]{1,3}$' then
      raise exception 'invalid_details' using errcode = 'P0001';
    end if;

    begin
      insert into public.attendees (registration_id, full_name, gender, age)
      values (v_registration_id, trim(v_person ->> 'full_name'), v_person ->> 'gender', v_age_text::integer);
    exception
      when check_violation or not_null_violation then
        raise exception 'invalid_details' using errcode = 'P0001';
    end;
  end loop;

  return jsonb_build_object('people', jsonb_array_length(p_people));
end;
$$;

revoke execute on function public.open_events() from public;
revoke execute on function public.register_family(uuid, text, text, boolean, jsonb) from public;
grant  execute on function public.open_events() to anon, authenticated;
grant  execute on function public.register_family(uuid, text, text, boolean, jsonb) to anon, authenticated;
