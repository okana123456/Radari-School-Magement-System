-- Teacher experience permissions used by trusted-device self service.
-- Run once in the Supabase SQL editor after the existing device-session setup.

grant select, insert, update on public.teacher_device_sessions to authenticated;
alter table public.teacher_device_sessions enable row level security;

drop policy if exists teacher_device_sessions_self_service on public.teacher_device_sessions;
create policy teacher_device_sessions_self_service
on public.teacher_device_sessions
for all
to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid() and school_id = public.current_school_id());
