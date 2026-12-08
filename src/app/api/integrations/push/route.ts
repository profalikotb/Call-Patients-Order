// Clinic desktop → queue. The Windows task "Queue-Push" reads today's list from the LOCAL Oracle
// and posts it here (outbound HTTPS only: no router ports, no public IP, Oracle never exposed).
//
// POST /api/integrations/push      header  X-Queue-Token: <QUEUE_API_TOKEN>
// { "source": "DRALIKOTB", "date": "2026-11-08",
//   "rows": [ { "call_no":1, "booking_id":"28838", "date":"08/11/2026", "clinic":"مصر الجديدة",
//               "name":"…", "phone":"…", "kind":"استشارة", "seen":true, "patient_code":"2" }, … ] }
import { applyBookOrder } from '@/lib/server/bookOrder';
import { timingSafeEqual } from 'node:crypto';
import { handle, json, HttpError } from '@/lib/server/http';
import { rpc } from '@/lib/server/db';
import { getClinics, getSheetConfig } from '@/lib/server/settings';
import { applyValues } from '@/lib/server/sync';
import { parseSheet, matchClinic } from '@/lib/sheetParse';
import { cairoDate } from '@/lib/time';
import { clean } from '@/lib/envClean';
import { clientIp, notePcAddress } from '@/lib/server/pushSource';
import { getSession, defaultClinic } from '@/lib/server/session';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = ['رقم النداء', 'رقم الحجز', 'التاريخ', 'العيادة', 'اسم المريض', 'التليفون', 'نوع الكشف', 'الحالة', 'كود المريض'];
const S = (v: unknown, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));

function checkToken(req: Request) {
  const want = clean(process.env.QUEUE_API_TOKEN);
  if (!want || want.length < 16) throw new HttpError(500, 'QUEUE_API_TOKEN not configured (16+ characters)');
  const got = Buffer.from(clean(req.headers.get('x-queue-token'))), exp = Buffer.from(want);
  if (got.length !== exp.length || !timingSafeEqual(got, exp)) throw new HttpError(401, 'bad_token');
}

export const POST = handle(async (req) => {
  checkToken(req);
  const b = await req.json().catch(() => null);
  if (!b || !Array.isArray(b.rows)) throw new HttpError(400, 'bad_json');
  if (b.rows.length > 2000) throw new HttpError(413, 'too_many_rows');

  // the list belongs to the open CLINIC SESSION (clinic + clinic date), not to the calendar:
  // after midnight the session keeps its date and the PC is told which date to read from Oracle
  const source = S(b.source, 40) || 'desktop';
  const session = await getSession(defaultClinic(source));
  const today = session ? String(session.date).slice(0, 10) : cairoDate();
  if (b.date && String(b.date) !== today) {
    // the PC read another date (old installer = its own clock) → refuse, never mix another day into this session
    return json({ ok: false, error: 'wrong_date', expected: today,
      detail: `PC sent ${b.date} but the open session is ${today} – the PC switches to ${today} automatically (new installer)` }, 409);
  }

  // (before migration 005 is run the function is missing → push works as before, without the lock)
  const prio = Math.max(1, Math.min(9, Number(b.priority) || 9));
  const lease = await rpc<any>('push_claim', { p_date: today, p_source: source, p_priority: prio,
                                               p_label: S(b.label, 60) || null, p_idle_seconds: 180 })
    .catch((e) => { if (/push_claim/.test(String(e?.message))) return { ok: true }; throw e; });
  await notePcAddress(source, S(b.host, 40), clientIp(req));
  if (!lease?.ok) return json({ ok: false, error: 'other_source', owner: lease?.owner,
    pinned: !!lease?.pinned,
    detail: `${lease?.owner} is sending today's list${lease?.pinned ? ' (chosen in reception)' : ''} – this PC waits` }, 409);

  const clinics = (await getClinics()).filter((c) => c.active);
  // all rows go to the session's clinic (whatever weekday label the PC used – e.g. Monday «وادي النيل»);
  // without sessions (009 not run): Toukh PC or Friday → Toukh, else Heliopolis
  const target = session?.clinic ?? defaultClinic(source);
  const clinicOf = (v: string) => (session ? target : matchClinic(v, clinics) ? v : target);

  const values: unknown[][] = [HEADERS, ...b.rows.map((r: any) => [
    S(r.call_no, 6), S(r.booking_id, 30), S(r.date, 10), clinicOf(S(r.clinic, 60)), S(r.name, 120),
    S(r.phone, 40), S(r.kind, 40), r.seen ? 'تم الكشف' : '', S(r.patient_code, 30),
  ])];

  const cfg = { ...(await getSheetConfig()), headerRow: 1, mapping: {} };   // fixed layout → auto-detect
  // only clinics that actually have rows in this push are touched (a Friday push never empties Heliopolis)
  const pre = parseSheet(values, cfg, clinics, today);
  const targets = Object.entries(pre.rowsByClinic).filter(([, rows]) => (rows as any[]).length > 0).map(([id]) => id);
  if (!targets.length) return json({ ok: true, source: S(b.source, 40) || 'desktop', date: today, rows: b.rows.length,
    clinics: {}, note: 'no rows for a queue clinic today (e.g. Monday / Wadi El Nil, or no bookings yet)' });

  for (const id of targets) await rpc('sync_claim', { p_clinic: id, p_date: today, p_min_seconds: 0 });
  try {
    const { out, parsed } = await applyValues(values, cfg, clinics, targets, today);
    // patient code (Oracle PATIENT_CODE) per booking → shown in reception (needs migration 012)
    const codes: Record<string, string> = {};
    for (const r of b.rows as any[]) { const bid = S(r.booking_id, 30); if (bid) codes[bid] = S(r.patient_code, 30); }
    for (const id of targets) await rpc('queue_set_codes', { p_clinic: id, p_date: today, p_codes: codes }).catch(() => {});
    // order the waiting list by the online booking table (migration 019; off → Oracle order)
    for (const id of targets) await applyBookOrder(id, today).catch(() => 0);
    return json({ ok: true, source: S(b.source, 40) || 'desktop', date: today, rows: b.rows.length,
      clinics: Object.fromEntries(Object.entries(out).map(([k, v]: any) => [k, {
        inserted: v.inserted, updated: v.updated, removed: v.removed, seen_done: v.seen_done ?? 0, mirrored: v.mirrored ?? 0 }])),
      unknown_clinic: parsed.stats?.unknownClinic ?? 0 });
  } catch (e: any) {
    const msg = String(e?.message || e);
    await Promise.all(targets.map((id) => rpc('sync_fail', { p_clinic: id, p_date: today, p_error: msg }).catch(() => {})));
    throw new HttpError(422, msg);
  }
});

// GET /api/integrations/push?source=PC  → {want:true} when someone pressed «تحديث القائمة» since the last push
export const GET = handle(async (req) => {
  checkToken(req);
  const sp = new URL(req.url).searchParams;
  const src = S(sp.get('source'), 40) || 'desktop';
  const session = await getSession(defaultClinic(src));
  const date = session ? String(session.date).slice(0, 10) : cairoDate();
  const r = await rpc<any>('push_poll', { p_date: date, p_source: src,
    p_priority: Math.max(1, Math.min(9, Number(sp.get('priority')) || 9)), p_label: S(sp.get('label'), 60) || null,
    p_error: S(sp.get('err'), 300) || null });
  await notePcAddress(src, S(sp.get('host'), 40), clientIp(req));
  // date = the clinic date the PC must read from Oracle (stays the same after midnight)
  return json({ ok: true, want: !!r?.want, owner: r?.owner ?? null, date, clinic: session?.clinic ?? null });
});
