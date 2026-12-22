-- Radari: class/stream/subject teacher assignments and automatic finance visibility.
-- Run once in the Supabase SQL Editor.

alter table public.cbc_strands
add column if not exists stream text;

create or replace function public.create_new_learner_fee_balance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  selected_structure public.fee_structures%rowtype;
begin
  select * into selected_structure
  from public.fee_structures
  where school_id = new.school_id
    and lower(trim(coalesce(grade, ''))) = lower(trim(coalesce(new.grade, '')))
  order by year desc, term desc, created_at desc
  limit 1;

  if selected_structure.id is not null and not exists (
    select 1 from public.fee_balances
    where student_id = new.id
      and term = selected_structure.term
      and year = selected_structure.year
  ) then
    insert into public.fee_balances (
      student_id, school_id, term, year, amount_due, amount_paid
    ) values (
      new.id, new.school_id, selected_structure.term, selected_structure.year,
      coalesce(selected_structure.amount, 0), 0
    );
  end if;

  return new;
end;
$$;

drop trigger if exists on_new_learner_create_fee_balance on public.students;
create trigger on_new_learner_create_fee_balance
after insert on public.students
for each row execute function public.create_new_learner_fee_balance();

grant select, insert, update on public.cbc_strands to authenticated, service_role;

