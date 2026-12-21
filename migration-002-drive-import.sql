-- OAF event registration, update 2: importing Google Form responses from a Drive folder.
-- Run this in Supabase > SQL Editor AFTER schema.sql. It keeps all existing data.
--
-- Google Form responses only give head counts (and sometimes children's ages), so
-- imported people can have no name, an unknown gender and an age band instead of an age.
-- People registered through the OAF web form must still have all three.

-- ---------------------------------------------------------------------------
-- People
-- ---------------------------------------------------------------------------

alter table public.attendees
  drop column age_group,
  drop column is_child;

alter table public.attendees
  alter column full_name drop not null,
  alter column age drop not null,
  add column imported boolean not null default false,
  add column age_band text check (age_band in ('13-17', 'Child, age unknown', 'Adult, age unknown'));

alter table public.attendees drop constraint attendees_gender_check;
alter table public.attendees add constraint attendees_gender_check
  check (gender in ('Female', 'Male', 'Other', 'Prefer not to say', 'Not recorded'));

-- Each person has an exact age or an age band, never both.
alter table public.attendees add constraint attendees_age_or_band
  check ((age is null) <> (age_band is null));

-- Only imported people may have a missing name, unknown gender or no exact age.
alter table public.attendees add constraint attendees_complete_unless_imported
  check (imported or (full_name is not null and age is not null and gender <> 'Not recorded'));

alter table public.attendees
  add column age_group text generated always as (
    case
      when age is null then age_band
      when age <= 5  then '0-5'
      when age <= 12 then '6-12'
      when age <= 17 then '13-17'
      when age <= 35 then '18-35'
      when age <= 60 then '36-60'
      else '61+'
    end
  ) stored,
  add column is_child boolean generated always as (
    case when age is not null then age < 18 else age_band <> 'Adult, age unknown' end
  ) stored;

-- ---------------------------------------------------------------------------
-- Families
-- ---------------------------------------------------------------------------

alter table public.registrations
  add column source        text not null default 'form' check (source in ('form', 'import')),
  add column contact_name  text check (length(contact_name) <= 120),
  add column payment_mode  text check (length(payment_mode) <= 120),
  add column amount_paid   numeric(10, 2),
  add column comments      text check (length(comments) <= 2000),
  add column submitted_at  timestamptz,
  add column import_hash   text;

-- ---------------------------------------------------------------------------
-- Import history (one row per file version the importer has handled)
-- ---------------------------------------------------------------------------

create table public.import_log (
  id               bigint generated always as identity primary key,
  drive_file_id    text not null,
  file_name        text not null,
  file_modified_at timestamptz not null,
  event_id         uuid references public.events(id) on delete set null,
  status           text not null check (status in ('imported', 'failed')),
  rows_read        integer not null default 0,
  families_added   integer not null default 0,
  families_updated integer not null default 0,
  families_unchanged integer not null default 0,
  rows_skipped     integer not null default 0,
  message          text,
  imported_at      timestamptz not null default now(),
  unique (drive_file_id, file_modified_at)
);

alter table public.import_log enable row level security;
revoke all on public.import_log from anon, authenticated;
grant select, delete on public.import_log to authenticated;
create policy admin_import_log on public.import_log for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
