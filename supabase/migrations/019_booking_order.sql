-- ============================================================================
-- 019 – Queue order follows the ONLINE BOOKING table (not the Oracle registration order)
--   • book_rank  = position in the booking table (set by the app from the bookings feed / links)
--   • waiting patients are renumbered 1,2,3… after the last called number:
--       booked patients by booking order, then patients without a booking (by Oracle order)
--   • called / in room / done keep the number they were announced with; Oracle is NOT changed
--   • per clinic switch: app_config 'booking_order' = {"heliopolis": true, "toukh": true}
-- Run ONCE in Supabase → SQL Editor (after 001-018). Safe to re-run.
-- ============================================================================
alter table queue_entries add column if not exists book_rank numeric;
-- reception must decide for every patient without a matching booking: «بدون حجز» (confirmed) or «ربط بحجز»
alter table booking_links add column if not exists no_booking boolean not null default false;

insert into app_config (key, value)
values ('booking_order', '{"heliopolis": true, "toukh": true}'::jsonb)
on conflict (key) do nothing;

create or replace function _booking_order_on(p_clinic text) returns boolean language sql stable as $$
  select coalesce((select (value->>p_clinic)::boolean from app_config where key = 'booking_order'), false)
$$;

-- renumber the waiting list by booking order; returns how many numbers changed
create or replace function queue_book_order(p_clinic text, p_date date, p_refresh boolean default true)
returns int language plpgsql as $$
declare v_base int; n int := 0;
begin
  if not _booking_order_on(p_clinic) then return 0; end if;
  -- cancelled rows need no number (frees it for the waiting list)
  update queue_entries set queue_number = null
   where clinic_id = p_clinic and service_date = p_date and status = 'cancelled' and queue_number is not null;
  select coalesce(max(queue_number), 0) into v_base from queue_entries
   where clinic_id = p_clinic and service_date = p_date and queue_number is not null
     and status not in ('waiting', 'cancelled');
  with want as (
    select id, v_base + row_number() over (
             order by (book_rank is null), book_rank, sheet_number nulls last, created_at, id) rn
      from queue_entries
     where clinic_id = p_clinic and service_date = p_date and status = 'waiting')
  select count(*) into n from want w join queue_entries q on q.id = w.id
   where q.queue_number is distinct from w.rn::int or q.sort_key is distinct from w.rn;
  if n = 0 then return 0; end if;

  update queue_entries set queue_number = null
   where clinic_id = p_clinic and service_date = p_date and status = 'waiting';
  with want as (
    select id, v_base + row_number() over (
             order by (book_rank is null), book_rank, sheet_number nulls last, created_at, id) rn
      from queue_entries
     where clinic_id = p_clinic and service_date = p_date and status = 'waiting')
  update queue_entries q
     set queue_number = w.rn, sort_key = w.rn,
         sheet_applied = coalesce(q.sheet_number, q.sheet_applied),     -- queue_sync must not re-apply the Oracle number
         updated_at = now()
    from want w where q.id = w.id;

  if p_refresh then
    update queue_days set version = version + 1 where clinic_id = p_clinic and service_date = p_date;
    perform refresh_display(p_clinic, p_date);
  end if;
  return n;
end $$;

-- the app sends {entry_id: rank | null}; changed ranks → renumber
create or replace function queue_set_book_ranks(p_clinic text, p_date date, p_ranks jsonb)
returns int language plpgsql as $$
declare n int;
begin
  update queue_entries q
     set book_rank = nullif(p_ranks->>(q.id::text), '')::numeric
   where q.clinic_id = p_clinic and q.service_date = p_date
     and p_ranks ? (q.id::text)
     and q.book_rank is distinct from nullif(p_ranks->>(q.id::text), '')::numeric;
  get diagnostics n = row_count;
  return queue_book_order(p_clinic, p_date, true) + n * 0;
end $$;

-- 004 mirror, with booking order: waiting rows keep the app number instead of the Oracle number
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

  update queue_entries q set queue_number = null
   where q.clinic_id = p_clinic and q.service_date = p_date and q.queue_number is not null
     and not (v_bo and q.status = 'waiting')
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
    revoke execute on function queue_set_book_ranks(text,date,jsonb) from public, anon, authenticated;
    revoke execute on function queue_mirror_sheet(text,date) from public, anon, authenticated;
    revoke execute on function _booking_order_on(text) from public, anon, authenticated;
  end if;
end $$;
