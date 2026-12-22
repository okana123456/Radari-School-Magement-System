-- Run once in Supabase SQL Editor. Each school controls its own term deadlines.
create table if not exists public.school_result_managers (
  school_id uuid primary key references public.schools(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade
);

create table if not exists public.school_result_locks (
  school_id uuid not null references public.schools(id) on delete cascade,
  term integer not null check (term between 1 and 3),
  year integer not null check (year between 1900 and 2200),
  deadline date,
  locked boolean not null default false,
  primary key (school_id, term, year)
);

alter table public.school_result_managers enable row level security;
alter table public.school_result_locks enable row level security;
grant select, insert, update, delete on public.school_result_managers to authenticated;
grant select, insert, update on public.school_result_locks to authenticated;

create or replace function public.can_manage_result_locks(target_school uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.users u join public.schools s on s.id = u.school_id
    where u.id = auth.uid() and u.school_id = target_school
      and coalesce(s.type, '') not ilike '%individual%'
      and (u.role::text in ('admin', 'headteacher') or exists (
        select 1 from public.school_result_managers m
        where m.school_id = target_school and m.user_id = u.id and u.role::text = 'teacher'
      ))
  );
$$;

drop policy if exists result_managers_read on public.school_result_managers;
create policy result_managers_read on public.school_result_managers for select to authenticated
  using (school_id = public.current_school_id());
drop policy if exists result_managers_admin on public.school_result_managers;
create policy result_managers_admin on public.school_result_managers for all to authenticated
  using (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher'))
  with check (school_id = public.current_school_id() and public.current_role() in ('admin','headteacher')
    and exists (select 1 from public.users u where u.id = school_result_managers.user_id and u.school_id = school_result_managers.school_id and u.role::text = 'teacher'));

drop policy if exists result_locks_read on public.school_result_locks;
create policy result_locks_read on public.school_result_locks for select to authenticated
  using (school_id = public.current_school_id());
drop policy if exists result_locks_manage on public.school_result_locks;
create policy result_locks_manage on public.school_result_locks for all to authenticated
  using (public.can_manage_result_locks(school_id))
  with check (public.can_manage_result_locks(school_id));

create or replace function public.result_period_locked(learner uuid, result_term integer, result_year integer)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.students st
    join public.schools s on s.id = st.school_id
    join public.school_result_locks l on l.school_id = s.id
    where st.id = learner and l.term = result_term and l.year = result_year
      and coalesce(s.type, '') not ilike '%individual%'
      and (l.locked or l.deadline < (now() at time zone 'Africa/Nairobi')::date)
  );
$$;

create or replace function public.enforce_result_editing_lock()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    if public.result_period_locked(old.student_id, old.term, old.year) then
      raise exception 'Results are locked for this term. Ask the DOS or school administrator to reopen them.' using errcode = '42501';
    end if;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    if public.result_period_locked(new.student_id, new.term, new.year) then
      raise exception 'Results are locked for this term. Ask the DOS or school administrator to reopen them.' using errcode = '42501';
    end if;
    return new;
  end if;
  return old;
end;
$$;

drop trigger if exists protect_locked_results on public.assessments;
create trigger protect_locked_results before insert or update or delete on public.assessments
for each row execute function public.enforce_result_editing_lock();

-- Protect locked results even when a learner is removed or moved to another school.
create or replace function public.protect_learner_locked_results()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.school_id is not distinct from old.school_id then
    return new;
  end if;
  if exists (select 1 from public.assessments a where a.student_id = old.id
    and public.result_period_locked(a.student_id, a.term, a.year)) then
    raise exception 'This learner has locked results. Reopen the affected term before removing or transferring the learner.' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger if exists protect_learner_locked_results on public.students;
create trigger protect_learner_locked_results before delete or update of school_id on public.students
for each row execute function public.protect_learner_locked_results();

revoke execute on function public.result_period_locked(uuid, integer, integer) from public, anon, authenticated;
revoke execute on function public.enforce_result_editing_lock() from public, anon, authenticated;
revoke execute on function public.protect_learner_locked_results() from public, anon, authenticated;
