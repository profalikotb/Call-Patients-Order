-- ============================================================================
-- 020 – Booking order: COMPACT numbers 1…N (total 12 → numbers 1…12, no jumps to 22)
--   With booking order ON every patient of the day (except cancelled) is numbered in one sequence:
--     1) patients already called / in room / done / absent / postponed – in the order they were called
--     2) waiting patients – booked first in booking order, then without booking (Oracle order)
--   Numbers already called keep their place in the sequence (it only grows at the end).
-- Run ONCE in Supabase → SQL Editor (after 019). Safe to re-run.
-- ============================================================================
create or replace function queue_book_order(p_clinic text, p_date date, p_refresh boolean default true)
returns int language plpgsql as $$
declare n int := 0;
begin
  if not _booking_order_on(p_clinic) then return 0; end if;
  update queue_entries set queue_number = null
   where clinic_id = p_clinic and service_date = p_date and status = 'cancelled' and queue_number is not null;

  with want as (
    select id, row_number() over (order by
             (status = 'waiting'),                                                  -- seen / called first
             case when status <> 'waiting' then coalesce(called_at, in_room_at, done_at, created_at) end,
             case when status = 'waiting' then (book_rank is null) end,
             case when status = 'waiting' then book_rank end,
             sheet_number nulls last, created_at, id)::int rn
      from queue_entries
     where clinic_id = p_clinic and service_date = p_date and status <> 'cancelled')
  select count(*) into n from want w join queue_entries q on q.id = w.id
   where q.queue_number is distinct from w.rn or q.sort_key is distinct from w.rn;
  if n = 0 then return 0; end if;

  with want as (
    select id, row_number() over (order by
             (status = 'waiting'),                                                  -- seen / called first
             case when status <> 'waiting' then coalesce(called_at, in_room_at, done_at, created_at) end,
             case when status = 'waiting' then (book_rank is null) end,
             case when status = 'waiting' then book_rank end,
             sheet_number nulls last, created_at, id)::int rn
      from queue_entries
     where clinic_id = p_clinic and service_date = p_date and status <> 'cancelled')
  update queue_entries q set queue_number = null
    from want w where q.id = w.id and q.queue_number is distinct from w.rn;

  with want as (
    select id, row_number() over (order by
             (status = 'waiting'),                                                  -- seen / called first
             case when status <> 'waiting' then coalesce(called_at, in_room_at, done_at, created_at) end,
             case when status = 'waiting' then (book_rank is null) end,
             case when status = 'waiting' then book_rank end,
             sheet_number nulls last, created_at, id)::int rn
      from queue_entries
     where clinic_id = p_clinic and service_date = p_date and status <> 'cancelled')
  update queue_entries q
     set queue_number = w.rn, sort_key = w.rn,
         sheet_applied = coalesce(q.sheet_number, q.sheet_applied), updated_at = now()
    from want w where q.id = w.id and (q.queue_number is null or q.sort_key is distinct from w.rn);

  if p_refresh then
    update queue_days set version = version + 1 where clinic_id = p_clinic and service_date = p_date;
    perform refresh_display(p_clinic, p_date);
  end if;
  return n;
end $$;

-- mirror (004/019): with booking order ON the app owns every number (Oracle numbers are only a reference)
create or replace function queue_mirror_sheet(p_clinic text, p_date date)
returns int language plpgsql as $$
declare n int := 0; m int; v_max int; v_bo boolean := _booking_order_on(p_clinic);
begin
  update queue_entries
     set status = 'done', done_at = coalesce(done_at, now()),
         in_room_at = coalesce(in_room_at, called_at), updated_at = now()
   where clinic_id = p_clinic and service_date = p_date and source = 'sheet'
     and not sheet_present and status in ('called', 'in_room', 'absent', 'postponed');
  get diagnostics m = row_count; n := n + m;

  if not v_bo then
  update queue_entries q set queue_number = null
   where q.clinic_id = p_clinic and q.service_date = p_date and q.queue_number is not null
     and (
          (q.source = 'sheet' and (not q.sheet_present or q.status = 'cancelled'))
       or (q.source = 'sheet' and q.sheet_present and q.status <> 'cancelled'
           and q.sheet_number is not null and q.queue_number <> q.sheet_number
           and not v_bo)
       or (not v_bo and q.source <> 'sheet' and exists (
             select 1 from queue_entries s where s.clinic_id = p_clinic and s.service_date = p_date
               and s.source = 'sheet' and s.sheet_present and s.status <> 'cancelled'
               and s.sheet_number = q.queue_number))
     );
  get diagnostics m = row_count; n := n + m;
  end if;

  if v_bo then
    -- free the numbers of cancelled / gone rows was done above; waiting rows are numbered by booking order
    n := n + queue_book_order(p_clinic, p_date, false);
  else
    update queue_entries
       set queue_number = sheet_number, sort_key = sheet_number, sheet_applied = sheet_number, updated_at = now()
     where clinic_id = p_clinic and service_date = p_date and source = 'sheet' and sheet_present
       and status <> 'cancelled' and sheet_number is not null and queue_number is null;
    get diagnostics m = row_count; n := n + m;

    select coalesce(max(queue_number), 0) into v_max from queue_entries
     where clinic_id = p_clinic and service_date = p_date;
    with w as (
      select id, row_number() over (order by created_at) rn from queue_entries
       where clinic_id = p_clinic and service_date = p_date and source <> 'sheet'
         and queue_number is null and status <> 'cancelled')
    update queue_entries q set queue_number = v_max + w.rn, sort_key = v_max + w.rn, updated_at = now()
      from w where q.id = w.id;
    get diagnostics m = row_count; n := n + m;
  end if;

  if n > 0 then
    update queue_days set version = version + 1 where clinic_id = p_clinic and service_date = p_date;
    perform refresh_display(p_clinic, p_date);
  end if;
  return n;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function queue_book_order(text,date,boolean) from public, anon, authenticated;
    revoke execute on function queue_mirror_sheet(text,date) from public, anon, authenticated;
  end if;
end $$;
