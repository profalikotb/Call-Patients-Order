// POST {clinic, on} (admin) – queue order by the booking table (on) or by Oracle (off)
import { handle, json, requireStaff, clinicParam, HttpError } from '@/lib/server/http';
import { rpc } from '@/lib/server/db';
import { sessionDate } from '@/lib/server/session';
import { setBookingOrder, applyBookOrder } from '@/lib/server/bookOrder';
export const runtime = 'nodejs';

export const POST = handle(async (req) => {
  const b = await req.json().catch(() => null);
  const clinic = clinicParam(String(b?.clinic || ''));
  await requireStaff({ clinic, admin: true });
  const on = !!b?.on;
  const date = await sessionDate(clinic);
  try {
    await setBookingOrder(clinic, on);
    const changed = on ? await applyBookOrder(clinic, date) : await rpc<number>('queue_mirror_sheet', { p_clinic: clinic, p_date: date });
    return json({ ok: true, on, changed });
  } catch (e: any) {
    const m = String(e?.message || e);
    throw new HttpError(500, /book_rank|queue_set_book_ranks|_booking_order_on/.test(m) ? 'Run supabase/migrations/019_booking_order.sql first' : m);
  }
});
