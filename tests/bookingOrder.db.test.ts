// Migration 019: waiting list ordered by the online booking table (book_rank), not by Oracle registration.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type pg from 'pg';
import { startDb, stopDb } from './pg';

let db: pg.Pool;
const D = '2026-12-08', H = 'heliopolis';
const row = (id: string, call_no: number) =>
  ({ booking_key: `id:${id}`, booking_id: id, name: id, phone: null, appt_time: null, appt_minutes: null,
     procedure: 'كشف', cancelled: false, dup_hint: null, call_no });
const sync = async (rows: any[]) => {
  await db.query('select queue_sync($1,$2,$3::jsonb,true)', [H, D, JSON.stringify(rows)]);
  await db.query('select queue_mirror_sheet($1,$2)', [H, D]);
};
const idOf = async (b: string) => (await db.query('select id from queue_entries where booking_id=$1', [b])).rows[0].id;
const ranks = async (r: Record<string, number | null>) => {
  const m: Record<string, number | null> = {};
  for (const [b, v] of Object.entries(r)) m[await idOf(b)] = v;
  return (await db.query('select queue_set_book_ranks($1,$2,$3::jsonb) n', [H, D, JSON.stringify(m)])).rows[0].n;
};
const act = async (action: string) =>
  (await db.query('select queue_apply($1,$2,$3,$4,$5,$6,$7,$8::jsonb) r', [H, D, action, null, null, 'test', null, '{}'])).rows[0].r;
const nums = async () => Object.fromEntries((await db.query(
  'select booking_id, queue_number from queue_entries where clinic_id=$1 and service_date=$2', [H, D])).rows.map((r) => [r.booking_id, r.queue_number]));

beforeAll(async () => { db = await startDb(); });
afterAll(async () => { await stopDb(db); });
beforeEach(async () => {
  await db.query('truncate queue_entries, queue_days, announcements, audit_log, display_state cascade');
  await db.query(`insert into app_config (key, value) values ('booking_order', '{"heliopolis": true}')
                  on conflict (key) do update set value = excluded.value`);
});

describe('queue order by the booking table', () => {
  it('booked patients first in booking order, patients without a booking last', async () => {
    // Oracle registration order: X(walk-in)=1, B=2, A=3
    await sync([row('X', 1), row('B', 2), row('A', 3)]);
    await ranks({ A: 1170001, B: 1200002, X: null });          // A booked 19:30 #1, B 20:00 #2, X no booking
    expect(await nums()).toEqual({ A: 1, B: 2, X: 3 });
    const r = await act('call_next');
    expect(r.number).toBe(1);
    expect((await db.query('select booking_id from queue_entries where status=$1', ['called'])).rows[0].booking_id).toBe('A');
  });
  it('a later push keeps the booking order (no bounce back to Oracle numbers)', async () => {
    await sync([row('X', 1), row('B', 2), row('A', 3)]);
    await ranks({ A: 1, B: 2, X: null });
    await sync([row('X', 1), row('B', 2), row('A', 3)]);
    expect(await nums()).toEqual({ A: 1, B: 2, X: 3 });
  });
  it('a booked patient arriving late goes before the walk-ins; called numbers never change', async () => {
    await sync([row('X', 1), row('A', 2)]);
    await ranks({ A: 1, X: null });
    await act('call_next');                                     // A (number 1) called
    await sync([row('X', 1), row('A', 2), row('B', 3)]);
    await ranks({ A: 1, B: 2, X: null });
    expect(await nums()).toEqual({ A: 1, B: 2, X: 3 });
  });
  it('numbers are compact 1…N even when Oracle numbers were high (total 3 → 1,2,3)', async () => {
    await sync([row('X', 17), row('B', 20), row('A', 22)]);
    await ranks({ A: 1, B: 2, X: null });
    expect(await nums()).toEqual({ A: 1, B: 2, X: 3 });
    await act('call_next');                                     // A called as 1
    await sync([row('X', 17), row('B', 20), row('A', 22), row('C', 30)]);
    await ranks({ A: 1, B: 2, C: 3, X: null });
    expect(await nums()).toEqual({ A: 1, B: 2, C: 3, X: 4 });
  });
  it('switching off restores the Oracle numbers', async () => {
    await sync([row('X', 1), row('A', 2)]);
    await ranks({ A: 1, X: null });
    expect(await nums()).toEqual({ A: 1, X: 2 });
    await db.query(`update app_config set value = '{"heliopolis": false}' where key = 'booking_order'`);
    await db.query('select queue_mirror_sheet($1,$2)', [H, D]);
    expect(await nums()).toEqual({ X: 1, A: 2 });
  });
});
