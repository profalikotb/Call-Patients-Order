// Queue order by the ONLINE BOOKING table (migration 019): booked patients first, in booking order,
// then patients without a booking. The app only sets book_rank; the database renumbers the waiting list.
import { db, rpc } from './db';
import { bookingsList, minutes } from './bookings';

export async function bookingOrderOn(clinic: string): Promise<boolean> {
  const { data } = await db().from('app_config').select('value').eq('key', 'booking_order').maybeSingle();
  return !!(data?.value as any)?.[clinic];
}

export async function setBookingOrder(clinic: string, on: boolean) {
  const d = db();
  const { data } = await d.from('app_config').select('value').eq('key', 'booking_order').maybeSingle();
  const value = { ...((data?.value as any) ?? {}), [clinic]: on };
  const { error } = await d.from('app_config').upsert({ key: 'booking_order', value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}

/** recompute every patient's booking rank for the day and renumber; returns numbers changed (0 when off) */
export async function applyBookOrder(clinic: string, date: string): Promise<number> {
  if (!(await bookingOrderOn(clinic))) return 0;
  const [ents, links, list] = await Promise.all([
    db().from('queue_entries').select('id,patient_code,status').eq('clinic_id', clinic).eq('service_date', date).neq('status', 'cancelled'),
    db().from('booking_links').select('*').eq('clinic_id', clinic).eq('service_date', date).then((r) => r.data ?? [], () => []),
    bookingsList(date),
  ]);
  if (ents.error) throw new Error(ents.error.message);
  const bySerial = new Map(list.map((b) => [b.serial, b]));
  const byCode = new Map(list.filter((b) => /^\d+$/.test(b.code)).map((b) => [b.code, b]));
  const linkBy = new Map((links as any[]).map((l) => [l.entry_id, l]));
  // rank = booked minute ×1000 + booking serial  (same order as the «#» column of the booking table)
  const rankOf = (b: { time: string; serial: number }) => minutes(b.time) * 1000 + (b.serial || 999);
  const ranks: Record<string, number | null> = {};
  for (const e of ents.data ?? []) {
    const l = linkBy.get(e.id);
    if (l?.no_booking) { ranks[e.id] = null; continue; }
    const fromLink = l ? (l.serial && bySerial.get(l.serial)) || (l.b_time ? { time: String(l.b_time), serial: Number(l.serial) || 999 } : null) : null;
    const b = fromLink || (e.patient_code ? byCode.get(String(e.patient_code)) : undefined);
    const r = b ? rankOf(b) : null;
    ranks[e.id] = r !== null && r < 1e11 ? r : null;
  }
  return await rpc<number>('queue_set_book_ranks', { p_clinic: clinic, p_date: date, p_ranks: ranks });
}
