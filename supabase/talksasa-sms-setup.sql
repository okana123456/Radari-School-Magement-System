-- Radari TalkSasa SMS and phone OTP setup.
-- Run once in the Supabase SQL editor before deploying the SMS Edge Functions.

create extension if not exists pgcrypto;

create table if not exists public.sms_settings (
  school_id uuid primary key references public.schools(id) on delete cascade,
  enabled boolean not null default false,
  monthly_limit integer not null default 1000 check (monthly_limit >= 0),
  duplicate_window_minutes integer not null default 30 check (duplicate_window_minutes between 1 and 1440),
  auto_fee_confirmation boolean not null default true,
  auto_attendance_absence boolean not null default true,
  updated_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.sms_templates (
  id uuid primary key default gen_random_uuid(),
  school_id uuid references public.schools(id) on delete cascade not null,
  name text not null,
  category text not null default 'custom',
  body text not null,
  is_system boolean not null default false,
  created_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(school_id, name)
);

create table if not exists public.sms_messages (
  id uuid primary key default gen_random_uuid(),
  school_id uuid references public.schools(id) on delete cascade not null,
  sent_by uuid references public.users(id) on delete set null,
  category text not null default 'custom',
  recipient text not null,
  recipient_name text,
  student_id uuid references public.students(id) on delete set null,
  message text not null,
  provider text not null default 'talksasa',
  provider_status text not null default 'queued',
  provider_reference text,
  provider_response jsonb,
  dedupe_hash text not null,
  accepted_at timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  unique(school_id, dedupe_hash)
);

create index if not exists sms_messages_school_created_idx
  on public.sms_messages(school_id, created_at desc);
create index if not exists sms_messages_provider_reference_idx
  on public.sms_messages(provider_reference) where provider_reference is not null;

create table if not exists public.sms_otp_challenges (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  email text,
  purpose text not null check (purpose in ('signup','staff_invite','login','recovery')),
  code_hash text not null,
  signup_payload jsonb not null default '{}'::jsonb,
  attempts integer not null default 0,
  resend_count integer not null default 0,
  expires_at timestamptz not null,
  last_sent_at timestamptz not null default now(),
  verified_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists sms_otp_phone_created_idx
  on public.sms_otp_challenges(phone, created_at desc);

grant select on public.sms_settings, public.sms_templates, public.sms_messages to authenticated;
grant insert, update, delete on public.sms_templates to authenticated;
grant insert, update on public.sms_settings to authenticated;

alter table public.sms_settings enable row level security;
alter table public.sms_templates enable row level security;
alter table public.sms_messages enable row level security;
alter table public.sms_otp_challenges enable row level security;

drop policy if exists sms_settings_school_read on public.sms_settings;
create policy sms_settings_school_read on public.sms_settings for select to authenticated
using (school_id = public.current_school_id());

drop policy if exists sms_settings_admin_write on public.sms_settings;
create policy sms_settings_admin_write on public.sms_settings for all to authenticated
using (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher'))
with check (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher'));

drop policy if exists sms_templates_school_read on public.sms_templates;
create policy sms_templates_school_read on public.sms_templates for select to authenticated
using (school_id = public.current_school_id());

drop policy if exists sms_templates_admin_write on public.sms_templates;
create policy sms_templates_admin_write on public.sms_templates for all to authenticated
using (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher'))
with check (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher'));

drop policy if exists sms_messages_school_read on public.sms_messages;
create policy sms_messages_school_read on public.sms_messages for select to authenticated
using (
  school_id = public.current_school_id()
  and (
    public.current_role() in ('admin','headteacher','finance')
    or (public.current_role() = 'teacher' and sent_by = auth.uid())
  )
);

-- OTP challenges are service-role only. No anon/authenticated policies are created.

insert into public.sms_settings (school_id)
select id from public.schools
on conflict (school_id) do nothing;

insert into public.sms_templates (school_id,name,category,body,is_system)
select s.id, v.name, v.category, v.body, true
from public.schools s
cross join (values
  ('Fee payment confirmation','fee_confirmation','Dear parent, KSh {amount} has been received for {student}. Receipt: {receipt}. Balance: KSh {balance}. Thank you.',true),
  ('Outstanding fee reminder','fee_reminder','Dear parent, {student} has an outstanding school fee balance of KSh {balance}. Please arrange payment. Thank you.',true),
  ('Attendance absence','attendance','Dear parent, {student} was marked {status} on {date}. Please contact the school if you need clarification.',true),
  ('Examination result','results','Dear parent, {student} scored an overall average of {score}% for Term {term}, {year}. Log in to Radari for details.',true),
  ('School announcement','announcement','Dear parent, {message} - {school}',true)
) as v(name,category,body,flag)
on conflict (school_id,name) do nothing;

create or replace function public.seed_school_sms_defaults() returns trigger
language plpgsql security definer set search_path=public as $$
begin
  insert into public.sms_settings(school_id) values(new.id) on conflict do nothing;
  insert into public.sms_templates(school_id,name,category,body,is_system) values
    (new.id,'Fee payment confirmation','fee_confirmation','Dear parent, KSh {amount} has been received for {student}. Receipt: {receipt}. Balance: KSh {balance}. Thank you.',true),
    (new.id,'Outstanding fee reminder','fee_reminder','Dear parent, {student} has an outstanding school fee balance of KSh {balance}. Please arrange payment. Thank you.',true),
    (new.id,'Attendance absence','attendance','Dear parent, {student} was marked {status} on {date}. Please contact the school if you need clarification.',true),
    (new.id,'Examination result','results','Dear parent, {student} scored an overall average of {score}% for Term {term}, {year}. Log in to Radari for details.',true),
    (new.id,'School announcement','announcement','Dear parent, {message} - {school}',true)
  on conflict(school_id,name) do nothing;
  return new;
end $$;

drop trigger if exists on_school_created_seed_sms on public.schools;
create trigger on_school_created_seed_sms after insert on public.schools
for each row execute procedure public.seed_school_sms_defaults();
