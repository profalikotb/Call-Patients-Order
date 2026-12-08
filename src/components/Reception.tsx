'use client';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useLang } from '@/lib/i18n';
import { watchDisplay } from '@/lib/supabaseBrowser';
import { STATUS_AR, STATUS_EN, type Status } from '@/lib/config';
import { toArabicDigits, normalizeAr, toWesternDigits } from '@/lib/arabic';
import { fmtTime12, fmtTs12, fmtDate } from '@/lib/time';
import { PAY, PAY_ORDER, payOf, isKashf, payTotals, egp, type PayMethod } from '@/lib/payment';

type Entry = any;
const STATUS_STYLE: Record<Status, string> = {
  booked: 'bg-slate-100 text-slate-600', waiting: 'bg-sky-50 text-sky-700 ring-1 ring-sky-200',
  called: 'bg-amber-50 text-amber-800 ring-1 ring-amber-300', in_room: 'bg-violet-50 text-violet-700 ring-1 ring-violet-200',
  done: 'bg-emerald-50 text-emerald-700', absent: 'bg-rose-50 text-rose-700', postponed: 'bg-orange-50 text-orange-700',
  cancelled: 'bg-slate-100 text-slate-400 line-through',
};
const ERR_AR: Record<string, string> = {
  stale: 'تم تعديل الدور من جهاز آخر – تم تحديث القائمة، أعد المحاولة',
  empty: 'لا يوجد مرضى منتظرون', too_soon: 'انتظر ثوانٍ قبل إعادة النداء', no_target: 'لا يوجد مريض محدد',
  invalid_state: 'لا يمكن تنفيذ هذا الإجراء على حالة المريض الحالية', number_taken: 'هذا الرقم مستخدم بالفعل',
  no_number: 'المريض ليس له رقم دور – عيّن رقماً أولاً', nothing_to_undo: 'لا يوجد إجراء للتراجع عنه',
  edge: 'المريض في طرف القائمة بالفعل', bad_number: 'رقم غير صالح', unauthorized: 'انتهت الجلسة – سجّل الدخول مجدداً',
};
const ACTION_AR: Record<string, string> = {
  call_next: 'نداء التالي', call: 'نداء', repeat: 'إعادة النداء', skip: 'تخطي (غائب)', return_waiting: 'إرجاع للانتظار',
  in_room: 'دخول الكشف', done: 'إنهاء الكشف', postpone: 'تأجيل', cancel: 'إلغاء', move: 'تحريك', emergency: 'أولوية طارئة',
  set_number: 'تعيين رقم', checkin: 'تسجيل وصول', add_walkin: 'إضافة مريض', pause: 'إيقاف النداء', resume: 'استئناف النداء',
};

function uid() { return (crypto as any).randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`; }

export default function Reception({ clinic }: { clinic: string }) {
  const { t, lang, toggle } = useLang();
  const ar = lang === 'ar';
  const N = (v: any) => (v === null || v === undefined || v === '' ? '—' : ar ? toArabicDigits(v) : String(v));
  const [data, setData] = useState<any>(null);
  const [loadErr, setLoadErr] = useState('');
  const [sync, setSync] = useState<{ ok: boolean; at: number; error?: string } | null>(null);
  const [live, setLive] = useState(false);
  const [online, setOnline] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; kind: 'ok' | 'err'; undo?: boolean } | null>(null);
  const [filter, setFilter] = useState<'active' | 'all' | Status>('active');
  // list density: auto-fits the rows to the screen height (normal → compact → dense); can be forced by the 📏 button
  const [densMode, setDensMode] = useState<'auto' | 'normal' | 'compact' | 'dense'>('auto');
  const [autoDens, setAutoDens] = useState<'normal' | 'compact' | 'dense'>('normal');
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { try { const v = localStorage.getItem('pq_density') as any; if (v) setDensMode(v); } catch {} }, []);
  const [q, setQ] = useState('');
  const [menu, setMenu] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | { type: 'walkin' } | { type: 'number'; entry: Entry } | { type: 'confirm'; text: string; run: () => void }>(null);
  const [wa, setWa] = useState<null | { phone: string; name: string }>(null);      // quick WhatsApp box
  const [linkFor, setLinkFor] = useState<Entry | null>(null);                        // «📅 ربط بحجز» dialog
  // push mode: clinic PCs that send the list, and which PC THIS browser belongs to
  const [pcs, setPcs] = useState<{ owner: string | null; pinned: boolean; ownerAgo: number | null; sources: any[] } | null>(null);
  const [thisPc, setThisPc] = useState<string>('');
  useEffect(() => { try { setThisPc(localStorage.getItem('queue.thisPc') || ''); } catch {} }, []);
  // TV link needs the display key; the server gives it to any signed-in staff (admin or assistant).
  const [tvKey, setTvKey] = useState('');
  useEffect(() => {
    fetch('/api/clinics', { cache: 'no-store' }).then((r) => r.json()).then((j) => setTvKey(j?.display_key || '')).catch(() => {});
  }, []);
  const cooldown = useRef(0);
  const toastTimer = useRef<any>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/queue?clinic=${clinic}`, { cache: 'no-store' });
      if (r.status === 401) { location.href = `/login?next=/reception/${clinic}`; return; }
      const j = await r.json();
      if (!j.ok) throw new Error(j.error);
      setData(j); setLoadErr('');
    } catch (e: any) { setLoadErr(String(e?.message || e)); }
  }, [clinic]);

  // persistent clinic session (stays open after midnight until «إنهاء الجلسة»)
  const [sess, setSess] = useState<any>(undefined);
  const [newSess, setNewSess] = useState<string | null>(null);       // date picker value while starting a session
  const loadSess = useCallback(async () => {
    try { const j = await (await fetch('/api/session', { cache: 'no-store' })).json(); if (j.ok) setSess(j.session ?? null); } catch {}
  }, []);
  const sessionAct = useCallback(async (body: any, okMsg: string) => {
    setBusy('session');
    try {
      const j = await (await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
      if (j.ok) flash(okMsg); else flash(String(j.detail || j.error || 'تعذّر'), 'err');
    } catch { flash('تعذر الاتصال بالخادم', 'err'); }
    setNewSess(null); await loadSess(); await doSync(true); await load(); setBusy(null);
    [5000, 10000, 16000].forEach((ms) => setTimeout(load, ms));
  }, [loadSess]);

  const loadPcs = useCallback(async () => {
    try {
      const j = await (await fetch('/api/sync', { cache: 'no-store' })).json();
      if (j.ok && j.source === 'push') setPcs({ owner: j.owner ?? null, pinned: !!j.pinned, ownerAgo: j.owner_seen_seconds_ago ?? null, sources: j.sources ?? [] });
    } catch {}
  }, []);

  const doSync = useCallback(async (force = false, pc?: string) => {
    try {
      const r = await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force, pc }) });
      const j = await r.json();
      if (pc) return j;                                  // switching PC: caller shows the result
      if (!j.skipped && !j.requested) setSync({ ok: !!j.ok, at: Date.now(), error: j.error });
      return j;
    } catch (e: any) { setSync({ ok: false, at: Date.now(), error: String(e?.message || e) }); return null; }
  }, []);

  // initial + 10 s sheet sync loop (server throttles across devices)
  useEffect(() => {
    let alive = true;
    (async () => { await doSync(true); await load(); await loadPcs(); await loadSess(); })();
    const id = setInterval(async () => { if (!alive || document.hidden) return; await doSync(false); await load(); await loadPcs(); await loadSess(); }, 10000);
    return () => { alive = false; clearInterval(id); };
  }, [doSync, load, loadPcs, loadSess]);

  // realtime nudge from any device's action
  useEffect(() => {
    let tmr: any;
    const off = watchDisplay(clinic, () => { clearTimeout(tmr); tmr = setTimeout(load, 120); }, setLive);
    return () => { off(); clearTimeout(tmr); };
  }, [clinic, load]);

  useEffect(() => {
    const on = () => { setOnline(true); load(); }, offl = () => setOnline(false);
    setOnline(navigator.onLine);
    window.addEventListener('online', on); window.addEventListener('offline', offl);
    const vis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', vis);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', offl); document.removeEventListener('visibilitychange', vis); };
  }, [load]);

  const flash = (msg: string, kind: 'ok' | 'err' = 'ok', undo = false) => {
    setToast({ msg, kind, undo }); clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), undo ? 7000 : 4000);
  };

  const act = useCallback(async (action: string, entryId?: string | null, args: any = {}, versioned = false) => {
    if (busy) return;
    if (action === 'call_next') { if (Date.now() < cooldown.current) return; cooldown.current = Date.now() + 1500; }
    // every call copies the called patient's code (to paste into Oracle) – copied at once, then corrected from the server answer
    const ents: any[] = data?.entries ?? [];
    const isCall = ['call', 'call_next', 'repeat'].includes(action);
    const guess = !isCall ? null
      : action === 'call' ? ents.find((e) => e.id === entryId)
      : action === 'repeat' ? ents.find((e) => e.id === data?.day?.current_entry_id)
      : ents.filter((e) => e.status === 'waiting').sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))[0];
    const codeOf = (e: any) => (e?.patient_code ? toWesternDigits(String(e.patient_code)) : '');
    if (action === 'call_next' && guess && (data?.bookings?.length ?? 0) > 0 && !guess.booked_time && !guess.no_booking) {
      flash(`⚠ حدّد أولاً للمريض التالي ${guess.patient_name}: «بدون حجز» أو «ربط بحجز»`, 'err'); return;
    }
    let copied = codeOf(guess);
    if (copied) copyText(copied);
    setBusy(action + (entryId ?? '')); setMenu(null);
    try {
      const r = await fetch('/api/queue/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clinic, action, entryId: entryId ?? null, args, idem: uid(),
          expectedVersion: versioned ? data?.day?.version ?? 0 : undefined }),
      });
      const j = await r.json().catch(() => ({ ok: false, error: 'network' }));
      if (j.ok) {
        if (action === 'call_next') {                           // the server decides who is next – copy that patient's code
          const real = ents.find((e) => (j.entry_id && e.id === j.entry_id) || (j.number && e.queue_number === j.number && ['waiting', 'called'].includes(e.status)));
          const rc = codeOf(real); if (rc && rc !== copied) { copied = rc; copyText(rc); }
        }
        const label = action === 'undo' ? `تم التراجع عن: ${ACTION_AR[j.undone_action] ?? ''}` :
          `${ACTION_AR[action]}${j.number ? ` – رقم ${toArabicDigits(j.number)}` : ''}${isCall && copied ? ` · 📋 الكود ${copied} منسوخ` : ''}`;
        flash(ar ? label : `${action} ✓`, 'ok', action !== 'undo' && action !== 'repeat');
      } else flash(ERR_AR[j.error] ?? `خطأ: ${j.error}`, 'err');
    } catch { flash('تعذر الاتصال بالخادم', 'err'); }
    finally { setBusy(null); load(); }
  }, [busy, clinic, data, load, ar]);

  // finish the patient in the room / current call, then call the next one – one press
  const doneAndNext = useCallback(async () => {
    const cur = (data?.entries ?? []).find((e: any) => e.id === data?.day?.current_entry_id);
    const hasOpen = (data?.entries ?? []).some((e: any) => e.status === 'in_room') || cur?.status === 'called';
    if (hasOpen) await act('done');
    await act('call_next', null, {}, false);
  }, [act, data]);

  // keyboard (ignored while typing, except Enter in search):
  // F8 call next · F9 done + next · F7/F10 repeat · F6 patient entered · / search
  const searchRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (data?.messages?.length) return;                 // doctor's message must be answered first
      const cur = (data?.entries ?? []).find((x: any) => x.id === data?.day?.current_entry_id);
      if (e.key === 'F8') { e.preventDefault(); act('call_next', null, {}, true); }
      else if (e.key === 'F9') { e.preventDefault(); doneAndNext(); }
      else if (e.key === 'F7' || e.key === 'F10') { e.preventDefault(); act('repeat'); }
      else if (e.key === 'F6') { e.preventDefault(); if (cur?.status === 'called') act('in_room', cur.id); }
      else if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [act, doneAndNext, data]);

  const entries: Entry[] = data?.entries ?? [];
  const current = entries.find((e) => e.id === data?.day?.current_entry_id) ?? null;
  const inRoom = entries.filter((e) => e.status === 'in_room');
  const shown = useMemo(() => {
    const nq = normalizeAr(q), dq = toWesternDigits(q).replace(/\D/g, '');
    return entries.filter((e) => {
      if (filter === 'active' && ['done', 'cancelled'].includes(e.status)) return false;
      if (filter !== 'active' && filter !== 'all' && e.status !== filter) return false;
      if (!q) return true;
      return normalizeAr(e.patient_name).includes(nq) || (e.booking_id && normalizeAr(e.booking_id).includes(nq)) ||
        (dq.length >= 1 && String(e.patient_code ?? '').startsWith(dq)) ||
        (dq.length >= 2 && ((e.phone ?? '').includes(dq) || String(e.queue_number ?? '') === dq));
    });
  }, [entries, filter, q]);
  useEffect(() => {                                   // pick the density that lets the whole list fit the screen
    const fit = () => {
      const el = listRef.current; if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const avail = window.innerHeight - top - 12, n = shown.length;
      setAutoDens(n * 74 <= avail ? 'normal' : n * 58 <= avail ? 'compact' : 'dense');   // measured row heights: ~72 / ~57 / ~32 px
    };
    fit(); window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit);
  }, [shown.length, data]);   // eslint-disable-line
  const dens = densMode === 'auto' ? autoDens : densMode;

  /** Ends this device's session and returns to the login page; after signing in (assistant or admin) it comes straight back here. */
  /** Opens (or focuses) this clinic's waiting display with sound; one named window, so repeated taps don't stack tabs. */
  function openTv() {
    if (!tvKey) return;
    const label = `شاشة ${data?.clinic?.name_ar ?? ''}`.trim();
    window.open(`/display/${clinic}?k=${encodeURIComponent(tvKey)}&label=${encodeURIComponent(label)}&auto=1`, `pq_tv_${clinic}`);
  }

  async function signOut() {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* offline: cookie still cleared on next login */ }
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
  }

  if (!data) return <div className="grid min-h-dvh place-items-center text-slate-500">{loadErr || '…'}</div>;
  const s = data.stats;
  const isAdmin = data.role === 'admin';            // reception (assistant) gets a simpler screen
  const SL = ar ? STATUS_AR : STATUS_EN;
  const syncOk = sync?.ok ?? !data.day?.last_sync_error;
  const lastOk = data.day?.last_sync_ok_at;
  const canCall = s.waiting > 0;

  // primary call buttons – beside the current card (admin, under the counters) or full width (reception)
  const controls = (
        <section className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
          <button className="btn-gold py-2.5 text-base" disabled={!canCall || !!busy}
            onClick={() => act('call_next', null, {}, true)}>📢 {t('callNext')} <kbd className="hidden rounded bg-ink-950/10 px-1.5 text-[10px] lg:inline">F8</kbd></button>
          <button className="rounded-xl bg-emerald-600 py-2.5 text-base font-bold text-white shadow-sm hover:bg-emerald-500 disabled:opacity-40" disabled={!canCall || !!busy}
            onClick={doneAndNext} title={ar ? 'إنهاء الكشف الحالي ثم نداء التالي' : 'Finish current, call next'}>
            ✅ {ar ? 'تم ونداء التالي' : 'Done + next'} <kbd className="hidden rounded bg-white/20 px-1.5 text-[10px] lg:inline">F9</kbd></button>
          <button className="btn-primary py-2" disabled={!current || !['called', 'in_room'].includes(current?.status) || !!busy} onClick={() => act('repeat')}>🔁 {t('repeat')} <kbd className="hidden rounded bg-white/20 px-1 text-[10px] lg:inline">F10</kbd></button>
          <button className="btn-ghost py-2" disabled={!current || !['called', 'waiting'].includes(current?.status) || !!busy}
            onClick={() => act('skip', current?.id)}>⏭ {t('skip')}</button>
          <button className="btn-ghost py-2" disabled={!current || current.status !== 'called' || !!busy} onClick={() => act('in_room', current?.id)}>🚪 {t('inRoom')} <kbd className="hidden rounded bg-slate-100 px-1 text-[10px] lg:inline">F6</kbd></button>
          <button className="btn-ghost py-2" disabled={(!inRoom.length && current?.status !== 'called') || !!busy} onClick={() => act('done')}>✅ {t('finish')}</button>
        </section>
  );
  return (
    <div className="min-h-dvh pb-24">
      {/* header */}
      <header className="sticky top-0 z-30 bg-ink-900 text-white shadow">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 sm:px-5">
          <Link href="/" className="font-display text-lg font-extrabold">{ar ? data.clinic.name_ar : data.clinic.name_en}</Link>
          <span className="text-xs text-white/60 num">{fmtDate(data.today, ar)}</span>
          <div className="ms-auto flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className={`chip ${syncOk ? 'bg-emerald-500/20 text-emerald-200' : 'bg-rose-500/30 text-rose-100'}`} title={sync?.error || data.day?.last_sync_error || ''}>
              ● {t('sheet')} {lastOk ? `· ${fmtTs12(lastOk, lang)}` : ''} {data.sheet_source !== 'google' ? `(${data.sheet_source})` : ''}
            </span>
            <span className={`chip ${live && online ? 'bg-emerald-500/20 text-emerald-200' : 'bg-amber-500/30 text-amber-100'}`}>● {online ? t('live') : t('offline')}</span>
            {tvKey ? (
              <button onClick={openTv} className={`chip ${data.display?.audio_ready ? 'bg-emerald-500/20 text-emerald-200' : 'bg-rose-500/30 text-rose-100 animate-pulse'}`}
                title={`${data.display?.audio_device_label ?? ''} — ${ar ? 'فتح شاشة الانتظار لتفعيل الصوت' : 'open waiting display to enable sound'}`}>🔊 {data.display?.audio_ready ? t('audioReady') : t('audioOff')}</button>
            ) : (
              <span className={`chip ${data.display?.audio_ready ? 'bg-emerald-500/20 text-emerald-200' : 'bg-rose-500/30 text-rose-100'}`}
                title={data.display?.audio_device_label ?? ''}>🔊 {data.display?.audio_ready ? t('audioReady') : t('audioOff')}</span>
            )}
            <button onClick={toggle} className="chip bg-white/10">{ar ? 'EN' : 'ع'}</button>
            <button
              onClick={() => setDialog({ type: 'confirm', text: ar ? 'تسجيل الخروج من لوحة الاستقبال؟ يمكن الدخول مرة أخرى بحساب المساعد أو المدير.' : 'Sign out of reception? Sign back in as assistant or admin.', run: signOut })}
              className="chip gap-1 bg-rose-500/25 text-rose-100 hover:bg-rose-500/40"
              title={t('logout')} aria-label={t('logout')}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="rtl:-scale-x-100">
                <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 16l-4-4 4-4" /><path d="M6 12h10" />
              </svg>
              {t('logout')}
            </button>
          </div>
        </div>
        {data.day?.paused && <div className="bg-amber-500 py-1 text-center text-xs font-bold text-ink-950">{t('paused')}</div>}
        {data.sheet_source === 'demo' && <div className="bg-amber-100 py-0.5 text-center text-[11px] text-amber-900">{t('demo')}</div>}
        {!syncOk && (sync?.error || data.day?.last_sync_error) && (
          <div className="bg-rose-600/90 px-3 py-1.5 text-center text-xs text-white" dir="auto">
            ⚠ {ar ? 'تعذّر قراءة الشيت: ' : 'Sheet read failed: '}{sync?.error || data.day?.last_sync_error}
            {ar ? ' — افتح /api/health للتشخيص' : ' — open /api/health'}
          </div>
        )}
      </header>

      <main className="mx-auto max-w-[1600px] space-y-2.5 px-3 pt-2.5 sm:px-5">
        {/* current patient (number + code + name) · next three · live counters */}
        {(() => {
          const live = entries.filter((e) => e.status !== 'cancelled');
          const kind = (e: Entry, k: string) => normalizeAr(e.procedure ?? '').includes(normalizeAr(k));
          const doneN = live.filter((e) => e.status === 'done').length;
          const waitingN = live.filter((e) => e.status === 'waiting' || e.status === 'booked').length;
          const nextUp = entries.filter((e) => e.status === 'waiting').sort((a, b) => (a.queue_number ?? 1e9) - (b.queue_number ?? 1e9)).slice(0, 3);
          const cards: [string, number, string, string][] = [
            ['إجمالي المرضى', live.length, '👥', 'bg-blue-700'],
            ['كشف', live.filter((e) => kind(e, 'كشف')).length, '🩺', 'bg-teal-600'],
            ['استشارة', live.filter((e) => kind(e, 'استشارة')).length, '💬', 'bg-purple-600'],
            ['في الانتظار', waitingN, '⏳', 'bg-amber-500'],
            ['تم الكشف', doneN, '✔', 'bg-emerald-600'],
            ['المتبقون', live.length - doneN, '➜', 'bg-orange-500'],
          ];
          const curDone = current?.status === 'done';
          return (
            <section className={`grid items-start gap-2 ${data.role === 'admin' ? 'lg:grid-cols-[1.25fr_2fr]' : ''}`}>
              <div className="card relative overflow-hidden bg-gradient-to-br from-ink-900 to-ink-700 px-3 py-1.5 text-white ring-0">
                <div className="flex items-center justify-between text-xs font-semibold text-gold-300">
                  <span>{curDone ? (ar ? 'آخر مريض (تم الكشف)' : 'Last patient (seen)') : t('current')}</span>
                  {current && <span className="text-white/60">{SL[current.status as Status]}{current.called_count > 1 ? ` · ×${N(current.called_count)}` : ''}</span>}
                </div>
                {current ? (
                  <div className="mt-0.5 flex items-center gap-4">
                    <div key={current.id} className={`num animate-pop font-black leading-none ${curDone ? 'text-white/40' : 'text-gold-400'} ${current.queue_number ? 'text-4xl sm:text-5xl' : 'text-2xl'}`}>
                      {current.queue_number ? N(current.queue_number) : '✓'}</div>
                    <div className="min-w-0">
                      {current.patient_code && <CodeChip code={String(current.patient_code)} big proc={current.procedure} />}
                      <div className="mt-0.5 truncate text-base font-bold">{current.patient_name}</div>
                      {current.procedure && <div className="mt-1"><ProcChip p={current.procedure} /></div>}
                    </div>
                  </div>) : <div className="text-sm text-white/50">{t('noCurrent')}</div>}
                <div className="mt-1 border-t border-white/10 pt-1 text-[11px]">
                  <span className="text-white/50">{ar ? 'التالي:' : 'Next:'} </span>
                  {nextUp.length ? nextUp.map((e, i) => (
                    <span key={e.id} className={`me-3 ${i === 0 ? 'font-bold text-gold-300' : 'text-white/80'}`}>
                      <span className="num">{N(e.queue_number)}</span> {String(e.patient_name || '').split(' ').slice(0, 2).join(' ')}</span>))
                    : <span className="text-white/40">{ar ? 'لا يوجد منتظرون' : 'nobody waiting'}</span>}
                  {inRoom.length > 0 && <span className="ms-2 text-violet-200">· {t('inRoom')}: {inRoom.map((e) => N(e.queue_number ?? e.patient_code)).join('، ')}</span>}
                  {s.avg_consult_min > 0 && <span className="ms-2 text-white/40">· {t('avg')} ≈ {N(Math.round(s.avg_consult_min))} {t('min')}</span>}
                </div>
              </div>
              {data.role === 'admin' && <div className="space-y-2">
              <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 lg:grid-cols-3 xl:grid-cols-6">   {/* counters: doctor/admin only, hidden from reception staff */}
                {cards.map(([label, n, icon, bg]) => (
                  <div key={label} className={`${bg} flex items-center justify-between gap-1 rounded-lg px-2 py-1 text-white shadow-sm`}>
                    <span className="truncate text-[11px] font-semibold opacity-90">{icon} {label}</span>
                    <span className="num text-lg font-black leading-none">{N(n)}</span>
                  </div>))}
              </div>
              {controls}
              </div>}
            </section>);
        })()}

        {data.role !== 'admin' && controls}
        <section className="toolbar flex flex-wrap items-center gap-1.5">
          <button className="btn-ghost" onClick={async () => {
            setBusy('sync');
            // pressed on a PC that is set as «هذا الجهاز» → that PC sends the list; otherwise ask the sending PC
            const me = thisPc && pcs?.sources.find((x) => x.name === thisPc);
            const j: any = me && pcs?.owner !== thisPc ? await doSync(true, thisPc) : await doSync(true);
            await load();
            if (j?.requested) {
              const who = j.label || j.owner;
              if (!j.owner) flash('لا يوجد جهاز يرسل القائمة اليوم – شغّل جهاز العيادة', 'err');
              else if ((j.seen_seconds_ago ?? 0) > 180) flash(`${who} متوقف منذ ${Math.round(j.seen_seconds_ago / 60)} دقيقة – اختر جهازاً آخر`, 'err');
              else flash(`تم طلب التحديث من ${who} – خلال ثوانٍ`);
              [5000, 10000, 16000].forEach((ms) => setTimeout(load, ms));
              loadPcs();
            } else if (j && !j.ok && j.error) flash(String(j.detail || j.error), 'err');
            setBusy(null);
          }} disabled={!!busy}>⟳ {t('refresh')}{thisPc && pcs ? <span className="text-xs text-slate-400">({pcs.sources.find((x) => x.name === thisPc)?.label ?? thisPc})</span> : null}</button>
          {(isAdmin || data.day?.paused) && <button className="btn-ghost" onClick={() => act(data.day?.paused ? 'resume' : 'pause')} disabled={!!busy}>{data.day?.paused ? `▶ ${t('resume')}` : `⏸ ${t('pause')}`}</button>}
          <button className="btn-ghost" disabled={!data.last_action || !!busy} title={data.last_action ? ACTION_AR[data.last_action.action] : ''}
            onClick={() => setDialog({ type: 'confirm', text: `التراجع عن آخر إجراء: «${ACTION_AR[data.last_action.action]}» (${data.last_action.actor ?? ''})؟`, run: () => act('undo') })}>
            ↶ {t('undo')}{data.last_action ? <span className="text-xs text-slate-400">({ACTION_AR[data.last_action.action]})</span> : null}</button>
          <button className="btn-ghost" onClick={() => setDialog({ type: 'walkin' })}>＋ {t('walkin')}</button>
          {isAdmin && <Link className="btn-ghost" href={`/summary/${clinic}`}>📋 {t('summary')}</Link>}
          {isAdmin && <Link className="btn-ghost font-bold text-amber-700" href="/report" title="التحصيل والمصروفات والصافي لكل شهر">📊 {ar ? 'التقرير الشهري' : 'Monthly'}</Link>}
          {data.role === 'admin' && <button className="btn-ghost text-rose-700 ring-rose-200" disabled={!!busy}
            title={ar ? 'حذف بيانات التجربة لهذا اليوم (للمدير فقط)' : 'clear test data (admin)'}
            onClick={async () => {
              const d = String(data.today ?? '').slice(0, 10);
              if (!d) return;
              if (!confirm(`مسح كل بيانات ${data.clinic?.name_ar ?? clinic} ليوم ${fmtDate(d, true)}؟\nالمرضى، النداءات، السجل، روابط الحجز.\nلا يمكن التراجع.`)) return;
              if ((prompt('للتأكيد اكتب: مسح') ?? '').trim() !== 'مسح') { flash('لم يتم المسح', 'err'); return; }
              setBusy('clear');
              try {
                const j = await (await fetch(`/api/admin/summary?clinic=${clinic}&date=${d}`, { method: 'DELETE' })).json();
                if (j.ok) flash('🗑 تم مسح بيانات اليوم'); else flash(String(j.detail || j.error || 'تعذّر'), 'err');
              } catch { flash('تعذر الاتصال بالخادم', 'err'); }
              await load(); setBusy(null);
            }}>🗑 {ar ? 'مسح بيانات اليوم' : 'Clear day'}</button>}
          {BOOKING_PAGES[clinic] && <button className="btn-ghost" onClick={() => openBookingPage(BOOKING_PAGES[clinic])}
            title={ar ? 'يفتح جدول الحجز في نافذة على يسار الشاشة' : 'opens the booking page on the left'}>📅 {ar ? 'جدول الحجز' : 'Bookings'}</button>}
          {isAdmin && <a className="btn-ghost" href={`/doctor/${clinic}`} target="pq_doctor" title={ar ? 'لوحة رسائل الطبيب للمساعد' : 'doctor → assistant'}>🩺 {ar ? 'رسائل الطبيب' : 'Doctor pad'}</a>}
          <button className="btn-ghost" onClick={() => setWa({ phone: '', name: '' })} title={ar ? 'انسخ الرقم من جدول الحجز والصقه هنا' : 'paste a number'}>💬 {ar ? 'واتساب' : 'WhatsApp'}</button>
          {tvKey && (
            <button onClick={openTv}
              className={`btn-ghost gap-2 ${data.display?.audio_ready ? '' : 'ring-2 ring-rose-400 bg-rose-50 text-rose-800'}`}
              title={ar ? 'يفتح شاشة الانتظار (التلفزيون) — اضغط عليها مرة لتفعيل الصوت' : 'opens the TV waiting display — click it once to enable sound'}>
              <img src="/apps/display-192.png" alt="" className="h-4 w-4 rounded" />
              <span>{ar ? 'شاشة الانتظار' : 'Waiting display'}<span className="ms-1 text-[10px] font-normal text-slate-500">{data.display?.audio_ready ? (ar ? '· الصوت مفعّل' : '· sound on') : (ar ? '· بالصوت' : '· sound')}</span></span>
            </button>
          )}
          {isAdmin ? (
            <button className={`btn ms-auto font-bold ${data.booking_order ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
              title={data.booking_order ? 'الدور مرتب حسب جدول الحجز – المحجوزون أولاً بترتيب الحجز ثم غير المحجوزين. اضغط للرجوع لترتيب أوراكل' : 'الدور مرتب حسب أوراكل (التسجيل). اضغط للترتيب حسب جدول الحجز'}
              disabled={!!busy} onClick={async () => {
                const on = !data.booking_order;
                setBusy('border');
                const j = await (await fetch('/api/booking-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, on }) })).json().catch(() => ({}));
                setBusy(null);
                if (j.ok) flash(on ? `🔢 الترتيب حسب الحجز${j.changed ? ` – أعيد ترقيم ${j.changed}` : ''}` : '🔢 الترتيب حسب أوراكل'); else flash(String(j.detail || j.error || 'تعذّر'), 'err');
                load();
              }}>🔢 {data.booking_order ? 'الترتيب: حسب الحجز ✓' : 'الترتيب: حسب أوراكل'}</button>
          ) : (
            <span className="ms-auto self-center text-[11px] text-slate-400">
              {data.booking_order ? 'الترتيب حسب جدول الحجز' : data.policy === 'time' ? 'ترتيب حسب الموعد' : data.policy === 'checkin' ? 'ترتيب حسب الوصول' : 'أرقام يدوية'}
            </span>)}
        </section>

        {/* one slim line: session + list source (wraps on small screens) */}
        <div className="flex flex-wrap items-stretch gap-2">
        {/* clinic session: the list stays the same across midnight until the session is ended */}
        {sess !== undefined && (() => {
          const wd = (d: string) => new Intl.DateTimeFormat('ar-EG', { weekday: 'long', timeZone: 'UTC' }).format(new Date(d + 'T12:00:00Z'));
          const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
          const sd = sess ? String(sess.date).slice(0, 10) : '';
          const other = sess && sess.clinic !== clinic;
          return (
            <section className={`flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-xl px-3 py-1.5 text-xs ring-1 ${!sess ? 'bg-slate-50 ring-slate-200' : other ? 'bg-amber-50 ring-amber-200' : 'bg-emerald-50 ring-emerald-200'}`}>
              {sess ? (<>
                <span className="font-bold text-emerald-800">● {ar ? 'الجلسة المفتوحة:' : 'Open session:'}</span>
                <span className="font-semibold">{sess.clinic_name ?? sess.clinic}</span>
                <span className="num">{wd(sd)} {fmtDate(sd, ar)}</span>
                <span className="text-slate-500">· {ar ? 'بدأت' : 'started'} {fmtTs12(sess.started_at, ar ? 'ar' : 'en')}{sess.auto ? (ar ? ' (تلقائياً)' : ' (auto)') : ''}</span>
                {sd < todayIso && <span className="rounded-full bg-indigo-600 px-2 py-0.5 font-semibold text-white">{ar ? 'مستمرة بعد منتصف الليل' : 'continues past midnight'}</span>}
                {other && <span className="font-semibold text-amber-800">{ar ? '– هذه الصفحة لعيادة أخرى' : '– this page is another clinic'}</span>}
              </>) : <span className="text-slate-500">{ar ? 'لا توجد جلسة مفتوحة – تبدأ تلقائياً مع أول قائمة' : 'No open session'}</span>}
              {isAdmin && <span className="ms-auto flex flex-wrap items-center gap-1.5">
                {newSess !== null ? (<>
                  <input type="date" className="rounded-lg border border-slate-300 px-2 py-1" value={newSess} max={todayIso}
                    onChange={(e) => setNewSess(e.target.value)} />
                  <button className="btn-primary px-3 py-1 text-xs" disabled={!!busy || !newSess}
                    onClick={() => sessionAct({ action: 'start', clinic, date: newSess }, 'بدأت جلسة جديدة')}>{ar ? 'بدء الجلسة' : 'Start'}</button>
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setNewSess(null)}>{ar ? 'إلغاء' : 'Cancel'}</button>
                </>) : (<>
                  <button className="btn-ghost px-3 py-1 text-xs" disabled={!!busy} onClick={() => setNewSess(todayIso)}>＋ {ar ? 'جلسة جديدة' : 'New session'}</button>
                  {sess && <button className="btn-ghost px-3 py-1 text-xs text-rose-700" disabled={!!busy}
                    onClick={() => setDialog({ type: 'confirm', text: `إنهاء جلسة ${sess.clinic_name ?? ''} (${fmtDate(sd, true)})؟ المرضى يُحفظون في الأرشيف ولا يُحذفون.`,
                      run: () => sessionAct({ action: 'end' }, 'تم إنهاء الجلسة') })}>■ {ar ? 'إنهاء الجلسة' : 'End session'}</button>}
                </>)}
              </span>}
            </section>);
        })()}

        {/* push mode: which PC sends today's list – tap to choose (stays all day), «تلقائي» = by priority, 📍 = this browser's PC */}
        {pcs && pcs.sources.length > 0 && (() => {
          const own = pcs.sources.find((x) => x.name === pcs.owner);
          const stale = own && (pcs.ownerAgo ?? 0) > 90;
          return (<>
          {own && (own.error || stale) && (
            <div className="basis-full rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800 ring-1 ring-rose-200" dir="auto">
              ⚠ {own.label}: {own.error ? own.error : `لم يرسل القائمة منذ ${Math.round((pcs.ownerAgo ?? 0) / 60)} دقيقة`}
              {!own.online ? ' — الجهاز غير متصل' : ''}
            </div>)}
          <section className="flex flex-wrap items-center gap-1.5 rounded-xl bg-white px-2 py-1 text-xs ring-1 ring-slate-200">
            <span className="font-semibold text-slate-500">{ar ? 'المصدر:' : 'Source:'}</span>
            <button className={`rounded-full px-2.5 py-1 ring-1 ${!pcs.pinned ? 'bg-emerald-600 text-white ring-emerald-600' : 'bg-white text-slate-700 ring-slate-200'}`}
              disabled={!!busy || !pcs.pinned} title="الجهاز الأعلى أولوية المتصل يرسل القائمة"
              onClick={async () => {
                setBusy('pc');
                const j: any = await doSync(true, 'auto');
                if (j?.ok) { flash(`تلقائي حسب الأولوية – ${j.label ?? ''}`); [5000, 10000, 16000].forEach((ms) => setTimeout(load, ms)); }
                else flash(String(j?.error || j?.detail || 'تعذّر'), 'err');
                await loadPcs(); setBusy(null);
              }}>⚙ {ar ? 'تلقائي' : 'Auto'}</button>
            {pcs.sources.map((pc) => {
              const isOwner = pc.name === pcs.owner;
              return (
                <span key={pc.name} className={`inline-flex items-center overflow-hidden rounded-full ring-1 ${isOwner ? 'bg-emerald-600 text-white ring-emerald-600' : 'bg-white text-slate-700 ring-slate-200'}`}>
                  <button className="px-2.5 py-1 disabled:opacity-60" disabled={!!busy || isOwner}
                        title={pc.error || (pc.online ? '' : (ar ? 'غير متصل' : 'offline'))}
                    onClick={() => setDialog({ type: 'confirm', text: `تحويل قائمة اليوم إلى «${pc.label}»؟ يبقى هو المصدر طوال اليوم حتى تختار جهازاً آخر أو «تلقائي» (القائمة من قاعدة بيانات هذا الجهاز)`, run: async () => {
                      setBusy('pc');
                      const j: any = await doSync(true, pc.name);
                      if (j?.ok) { flash(`تم التحويل إلى ${pc.label} – القائمة خلال ثوانٍ`); [5000, 10000, 16000].forEach((ms) => setTimeout(load, ms)); }
                      else flash(String(j?.error || j?.detail || 'تعذّر التحويل'), 'err');
                      await loadPcs(); setBusy(null);
                    } })}>
                    <span className={pc.error ? 'text-rose-500' : pc.online ? 'text-emerald-400' : 'text-slate-400'}>●</span> {pc.label}
                    {isOwner ? (pcs.pinned ? (ar ? ' · مختار' : ' · chosen') : (ar ? ' · يرسل الآن' : ' · sending')) : ''}
                  </button>
                  <button className={`border-s px-1.5 py-1 ${isOwner ? 'border-white/30' : 'border-slate-200'} ${thisPc === pc.name ? '' : 'opacity-30'}`}
                    title={ar ? 'هذا الجهاز' : 'this PC'}
                    onClick={() => { const v = thisPc === pc.name ? '' : pc.name; setThisPc(v); try { v ? localStorage.setItem('queue.thisPc', v) : localStorage.removeItem('queue.thisPc'); } catch {} }}>📍</button>
                </span>);
            })}
          </section>
          </>);
        })()}

        </div>

        {/* list + (left side) today's online bookings, read-only guide */}
        <div className={`grid items-start gap-3 ${data.bookings?.length ? 'xl:grid-cols-[1fr_380px]' : ''}`}>
        <section className="card min-w-0 overflow-visible">
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 p-3">
            <input ref={searchRef} className="input max-w-sm" value={q} onChange={(e) => setQ(e.target.value)}
              placeholder={ar ? 'بحث بالكود أو الاسم أو الرقم – Enter للنداء  ( / )' : t('search')}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') { setQ(''); (ev.target as HTMLInputElement).blur(); return; }
                if (ev.key !== 'Enter') return;
                const dq = toWesternDigits(q).replace(/\D/g, '');
                const exact = entries.filter((e) => (dq && (String(e.patient_code ?? '') === dq || String(e.queue_number ?? '') === dq)));
                const pool = (exact.length ? exact : shown).filter((e) => ['waiting', 'absent', 'postponed', 'booked', 'called'].includes(e.status));
                if (pool.length !== 1) { flash(pool.length ? (ar ? `${pool.length} نتائج – اكتب الكود كاملاً` : 'several matches') : (ar ? 'لا يوجد مريض بهذا الكود' : 'no match'), 'err'); return; }
                const e = pool[0];
                if (e.status === 'called') act('repeat'); else act('call', e.id);
                setQ('');
              }} />
            <button className="chip bg-slate-100 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-200" title="حجم صفوف القائمة – تلقائي يضبطها لتظهر القائمة كاملة"
              onClick={() => { const order = ['auto', 'normal', 'compact', 'dense'] as const; const v = order[(order.indexOf(densMode) + 1) % 4]; setDensMode(v); try { localStorage.setItem('pq_density', v); } catch {} }}>
              📏 {({ auto: 'تلقائي', normal: 'عادي', compact: 'مضغوط', dense: 'مكثف' } as const)[densMode]}{densMode === 'auto' && <span className="opacity-60"> · {({ normal: 'عادي', compact: 'مضغوط', dense: 'مكثف' } as const)[autoDens]}</span>}</button>
            <div className="flex flex-wrap gap-1 text-xs">
              {(['active', 'waiting', 'called', 'in_room', 'absent', 'postponed', 'done', 'cancelled', 'all'] as const).map((f) => {
                const c = f === 'active' ? s.total - s.done - s.cancelled : f === 'all' ? s.total : s[f];
                return (
                  <Fragment key={f}>
                  <button onClick={() => setFilter(f as any)}
                    className={f === 'active'
                      ? `rounded-lg bg-emerald-600 px-4 py-2 text-base font-black text-white shadow-sm hover:bg-emerald-700 ${filter === f ? 'ring-4 ring-emerald-200' : 'opacity-80'}`
                      : `chip px-3 py-1.5 ${filter === f ? 'bg-ink-800 text-white' : 'bg-slate-100 text-slate-600'}`}>
                    {f === 'active' ? (ar ? 'الحاليون' : 'Active') : f === 'all' ? t('all') : SL[f as Status]}{data.role === 'admin' && <span className="num opacity-70"> {N(c)}</span>}
                  </button>
                  {/* beside «الحاليون»: how many كشف / استشارة among the current patients (admin only, like the other counts) */}
                  {f === 'active' && data.role === 'admin' && (() => {
                    const cur = entries.filter((e) => !['done', 'cancelled'].includes(e.status));
                    const nK = cur.filter((e) => /كشف/.test(e.procedure ?? '')).length;
                    const nC = cur.filter((e) => /استشار/.test(e.procedure ?? '')).length;
                    return (<>
                      <span className="rounded-md bg-[#6b3e26] px-2.5 py-1.5 text-xs font-black text-white">كشف <span className="num">{N(nK)}</span></span>
                      <span className="rounded-md bg-sky-500 px-2.5 py-1.5 text-xs font-black text-white">استشارة <span className="num">{N(nC)}</span></span>
                    </>);
                  })()}
                  </Fragment>);
              })}
              {data.role === 'admin' && (() => {          // money total for today (كشف only; استشارة free) – admin only
                const T = payTotals(entries, data.fee ?? 0);
                const setFee = async () => {
                  const v = prompt(`سعر الكشف في ${data.clinic?.name_ar ?? ''} (جنيه):\n(السعر الجديد يُطبق من اليوم – الأيام السابقة تحتفظ بسعرها)`, String(data.fee || ''));
                  if (v === null) return;
                  const j = await (await fetch('/api/fee', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, fee: toWesternDigits(v) }) })).json().catch(() => ({}));
                  if (j.ok) { flash(`سعر الكشف: ${egp(j.fee)}`); load(); } else flash('سعر غير صحيح', 'err');
                };
                if (!T.fee) return <button onClick={setFee} className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-black text-amber-300 shadow">💰 حدّد سعر الكشف</button>;
                const pill = (icon: string, label: string, n: number, sum: number, cls: string) => (
                  <span className={`flex flex-col items-center rounded-lg px-2.5 py-1 leading-tight ${cls}`} title={`${label}: ${n} كشف = ${egp(sum)}`}>
                    <span className="text-[11px] font-bold opacity-90">{icon} {label}</span>
                    <span className="num text-lg font-black">{n}</span>
                  </span>);
                return (
                  <button onClick={setFee} title={`سعر الكشف ${egp(T.fee)} – اضغط للتغيير`}
                    className="flex items-stretch gap-1.5 rounded-xl bg-slate-900 p-1.5 text-white shadow-md ring-1 ring-amber-400/40 transition hover:ring-amber-400">
                    <span className="flex flex-col justify-center rounded-lg bg-gradient-to-b from-amber-300 to-amber-500 px-3 text-ink-950">
                      <span className="text-[11px] font-bold">💰 إجمالي اليوم</span>
                      <span className="num text-2xl font-black leading-none">{egp(T.total)}</span>
                      <span className="num text-[10px] font-semibold opacity-75">{T.paid} كشف × {Math.round(T.fee)}</span>
                    </span>
                    {pill('💵', 'كاش', T.fawry, T.fawrySum, 'bg-gradient-to-b from-[#16A34A] to-[#14532D]')}
                    {pill('📱', 'انستاباي', T.instapay, T.instapaySum, 'bg-gradient-to-b from-[#8A3FC8] to-[#4B1E78]')}
                    {pill('↩', 'مرتجع', T.refund, T.refundSum, T.refund ? 'bg-rose-600' : 'bg-white/10 text-white/60')}
                  </button>);
              })()}
              {data.role === 'admin' && data.policy === 'checkin' && s.booked > 0 && <span className="chip bg-slate-100 text-slate-500">{SL.booked}: {N(s.booked)}</span>}
            </div>
          </div>

          {(() => {
            const und = (data.bookings?.length ?? 0) > 0 ? entries.filter((x) => x.status === 'waiting' && !x.booked_time && !x.no_booking) : [];
            return und.length > 0 && (
              <div className="flex items-center gap-2 border-y border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-bold text-amber-900">
                ⚠ {und.length} مريض بدون تحديد الحجز – اختر لكل واحد «🚫 بدون حجز» أو «🔗 ربط بحجز» حتى يُرتب الدور صحيحاً
              </div>);
          })()}
          <div ref={listRef} className={`divide-y divide-slate-100 dens-${dens}`}>
            {shown.length === 0 && <div className="p-8 text-center text-sm text-slate-400">{t('emptyQueue')}</div>}
            {shown.map((e) => (
              <Row key={e.id} clinic={clinic} reload={load} e={e} N={N} ar={ar} lang={lang} SL={SL} isCurrent={e.id === current?.id} busy={busy} policy={data.policy}
                open={menu === e.id} setOpen={(o: boolean) => setMenu(o ? e.id : null)} act={act}
                askNumber={() => setDialog({ type: 'number', entry: e })}
                confirm={(text: string, run: () => void) => setDialog({ type: 'confirm', text, run })}
                linkBooking={() => setLinkFor(e)} hasFeed={(data.bookings?.length ?? 0) > 0}
                whatsApp={(phone: string) => setWa({ phone, name: e.patient_name ?? '' })}
                notify={flash}
                unlinkBooking={async () => { await fetch('/api/booking-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, entry_id: e.id, unlink: true }) }); load(); }} />
            ))}
          </div>
        </section>
          {data.bookings?.length > 0 && <BookingsGuide list={data.bookings} ar={ar} onWhatsApp={(phone: string, name: string) => setWa({ phone, name })} />}
        </div>
      </main>

      {toast && (
        <div className={`fixed inset-x-3 bottom-4 z-50 mx-auto flex max-w-lg items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold shadow-xl ${toast.kind === 'ok' ? 'bg-ink-900 text-white' : 'bg-rose-600 text-white'}`}>
          <span className="flex-1">{toast.msg}</span>
          {toast.undo && <button className="rounded-lg bg-white/15 px-3 py-1" onClick={() => { setToast(null); act('undo'); }}>{t('undo')}</button>}
        </div>)}

      {dialog && <Dialog dialog={dialog} close={() => setDialog(null)} act={act} policy={data.policy} />}
      <DoctorMessages clinic={clinic} msgs={data.messages ?? []} reload={load} />
      {linkFor && <BookingLinkDialog clinic={clinic} entry={linkFor} bookings={data.bookings ?? []} close={() => setLinkFor(null)}
        done={(msg: string) => { setLinkFor(null); flash(msg); load(); }} />}
      {wa && <WhatsAppBox init={wa} clinicName={data.clinic.name_ar} room={data.room_label} close={() => setWa(null)} />}
    </div>
  );
}

function Row({ clinic, reload, e, N, ar, lang, SL, isCurrent, busy, policy, open, setOpen, act, askNumber, confirm, linkBooking, unlinkBooking, hasFeed, whatsApp, notify }: any) {
  const undecided = hasFeed && !e.booked_time && !e.no_booking && e.status === 'waiting';
  // queue-number badge: colour tells the state at a glance
  const isNext = e.status === 'waiting' && e.position === 0;
  const [numCls, numTip] = isCurrent ? ['bg-gradient-to-b from-amber-300 to-amber-500 text-ink-950 ring-2 ring-amber-300', 'الحالي']
    : e.status === 'in_room' ? ['bg-gradient-to-b from-emerald-500 to-emerald-700 text-white', 'داخل الكشف']
    : e.status === 'called' ? ['bg-gradient-to-b from-amber-400 to-orange-500 text-white', 'تم النداء']
    : isNext ? ['bg-gradient-to-b from-emerald-500 to-emerald-700 text-white ring-2 ring-emerald-300 animate-pulse', 'التالي']
    : e.status === 'waiting' && e.booked_time ? ['bg-gradient-to-b from-indigo-500 to-indigo-700 text-white', 'منتظر – محجوز']
    : e.status === 'waiting' ? ['bg-gradient-to-b from-slate-600 to-slate-800 text-white', 'منتظر – بدون حجز']
    : ['done', 'cancelled'].includes(e.status) ? ['bg-slate-100 text-slate-400', '']
    : ['bg-gradient-to-b from-rose-400 to-rose-600 text-white', ''];                  // absent / postponed
  const confirmNoBooking = async () => {
    const j = await (await fetch('/api/booking-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, entry_id: e.id, no_booking: true }) })).json().catch(() => ({}));
    if (j.ok) notify?.(`🚫 ${e.patient_name}: بدون حجز – في آخر الترتيب`); else notify?.(String(j.detail || j.error || 'تعذّر'), 'err');
    reload();
  };
  const st = e.status as Status;
  const primary: [string, string, any?][] = [];
  if (st === 'booked') primary.push(['checkin', 'تسجيل وصول']);
  if (st === 'waiting') primary.push(['call', 'نداء']);
  if (st === 'called') primary.push(['in_room', 'دخول']);
  if (st === 'in_room') primary.push(['done', 'إنهاء']);
  if (st === 'absent' || st === 'postponed') primary.push(['return_waiting', 'إرجاع']);

  const more: [string, string, any?][] = [];
  // first item: call THIS patient now (out of order) – also from the ⋯ menu
  if (['waiting', 'booked'].includes(st)) more.push(['call', '📢 نداء هذا المريض']);
  if (['waiting'].includes(st)) more.push(['move', '⬆ تقديم', { dir: 'up' }], ['move', '⬇ تأخير', { dir: 'down' }]);
  if (['waiting', 'called', 'absent', 'postponed', 'booked', 'cancelled'].includes(st)) more.push(['emergency', '🚑 أولوية طارئة']);
  if (['called', 'absent', 'postponed'].includes(st)) more.push(['call', '📢 إعادة نداء هذا المريض']);
  if (['absent', 'postponed', 'called'].includes(st)) more.push(['return_waiting', 'إرجاع لمكانه في الدور', { position: 'original' }], ['return_waiting', 'إرجاع كالتالي مباشرة', { position: 'next' }]);
  if (st === 'cancelled') more.push(['return_waiting', 'استعادة إلى الانتظار']);
  if (['waiting', 'called'].includes(st)) more.push(['skip', 'غائب (تخطي)'], ['in_room', 'دخول الكشف']);
  if (['waiting', 'called', 'absent', 'booked'].includes(st)) more.push(['postpone', 'تأجيل']);
  if (['waiting', 'booked'].includes(st) || policy === 'manual') more.push(['__number', 'تعيين رقم الدور']);
  if (!['done', 'cancelled'].includes(st)) more.push(['cancel', 'إلغاء الحجز']);
  more.push(['__link', e.booked_via === 'link' ? '📅 تغيير الحجز الإلكتروني المرتبط' : '📅 ربط بحجز إلكتروني (باسم آخر)']);
  if (e.booked_via === 'link' || e.no_booking) more.push(['__unlink', e.no_booking ? 'إلغاء «بدون حجز» (إعادة التحديد)' : 'إلغاء ربط الحجز']);

  const run = ([a, , args]: [string, string, any?]) => {
    if (a === '__number') return askNumber();
    if (a === '__link') return linkBooking();
    if (a === '__unlink') return confirm(e.no_booking ? `إعادة تحديد حجز ${e.patient_name}؟` : `إلغاء ربط ${e.patient_name} بالحجز الإلكتروني؟`, unlinkBooking);
    if (a === 'cancel') return confirm(`إلغاء دور ${e.patient_name}؟`, () => act('cancel', e.id));
    if (a === 'call' && undecided) return notify?.(`⚠ حدّد أولاً لـ ${e.patient_name}: «بدون حجز» أو «ربط بحجز»`, 'err');
    // «نداء»: act() copies the patient code (to paste in Oracle) and shows it in the message
    act(a, e.id, args ?? {});
  };

  return (
    <div className={`qrow flex items-center gap-3 border-s-4 px-3 py-2.5 ${
      isCurrent && st !== 'done' ? 'border-emerald-500 bg-emerald-50' :
      e.priority ? 'border-rose-500 bg-rose-50/40' :
      st === 'waiting' ? 'border-sky-400' : st === 'called' ? 'border-amber-400 bg-amber-50/50' : st === 'in_room' ? 'border-violet-500 bg-violet-50/50' :
      st === 'absent' || st === 'postponed' ? 'border-rose-300' : 'border-transparent'} ${st === 'cancelled' || st === 'done' ? 'bg-slate-50 opacity-55' : ''}`}>
      <div title={numTip} className={`qnum num grid h-12 w-12 shrink-0 place-items-center rounded-xl text-2xl font-black shadow-sm ${numCls}`}>{N(e.queue_number)}</div>
      {/* fixed columns beside the number: code (click = copy) + the main action (نداء / دخول …) */}
      <div className="qcols flex shrink-0 items-center gap-1.5">
        <span className="inline-flex w-[5.6rem] justify-center">{e.patient_code ? <CodeChip code={String(e.patient_code)} proc={e.procedure} /> : <span className="text-xs text-slate-300">—</span>}</span>
        <span className="inline-flex w-[4.6rem] justify-center">{primary.map((p) => (
          <button key={p[0]} className="btn-primary w-full shrink-0 px-2 py-2 text-sm" disabled={!!busy} onClick={() => run(p)}>{p[1]}</button>))}</span>
      </div>
      <div className="qbody min-w-0 flex-1">
        <div className="qline1 flex flex-wrap items-center gap-1.5">
          <span className="truncate font-bold text-ink-900">{e.patient_name || '—'}</span>
          {isKashf(e.procedure) ? <PayChip clinic={clinic} e={e} notify={notify} reload={reload} />
            : /استشار/.test(e.procedure ?? '') && <span className="qpay inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-sm font-bold text-slate-500 ring-1 ring-slate-200" title="الاستشارة مجانية – لا تحتاج طريقة دفع">🆓 مجاني</span>}
          {e.priority && <span className="chip bg-rose-600 text-white">طارئ</span>}
          {e.source === 'walkin' && <span className="chip bg-teal-50 text-teal-700">بدون حجز</span>}
          {e.dup_hint && <span className="chip bg-amber-100 text-amber-800" title={`حجز آخر اليوم: ${e.dup_hint}`}>⚠ مكرر</span>}
          {e.booked_time && <span className="chip bg-indigo-600 font-bold text-white" title={e.booked_name ? `محجوز باسم: ${e.booked_name}` : 'له حجز إلكتروني اليوم'}>
            📅 محجوز {cleanTime(e.booked_time)}{e.booked_serial ? <span className="num"> · #{N(e.booked_serial)}</span> : null}</span>}
          {e.booked_name && <span className="text-xs text-indigo-700">(باسم {e.booked_name})</span>}
          {e.sheet_number != null && e.queue_number != null && e.sheet_number !== e.queue_number && (
            <span className="num text-[11px] text-slate-400" title="رقم التسجيل في أوراكل – الدور هنا مرتب حسب جدول الحجز">أوراكل {e.sheet_number}</span>)}
          {hasFeed && !e.booked_time && !['done', 'cancelled'].includes(st) && (e.no_booking
            ? <button onClick={linkBooking} className="chip bg-slate-200 px-2.5 py-1 text-sm font-bold text-slate-700 hover:bg-indigo-100"
                title="تم تأكيد أنه بدون حجز (في آخر الترتيب) – اضغط إن وُجد له حجز باسم آخر">🚫 بدون حجز ✓</button>
            : <span className="inline-flex animate-pulse items-center gap-1 rounded-full bg-amber-100 p-0.5 ring-2 ring-amber-400 hover:animate-none" title="لا يوجد حجز بنفس الكود – اختر إجبارياً حتى يُوضع في مكانه الصحيح">
                <span className="px-1.5 text-xs font-black text-amber-900">⚠ حدّد:</span>
                <button onClick={confirmNoBooking} className="rounded-full bg-rose-600 px-3 py-1 text-sm font-black text-white hover:bg-rose-700">🚫 بدون حجز</button>
                <button onClick={linkBooking} className="rounded-full bg-indigo-600 px-3 py-1 text-sm font-black text-white hover:bg-indigo-700">🔗 ربط بحجز</button>
              </span>)}
        </div>
        <div className="qline2 mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-slate-500">
          <span className="num">{fmtTime12(e.appt_time, lang)}</span>
          {e.procedure && <ProcChip p={e.procedure} />}
          {!e.patient_code && e.booking_id && <span className="num" dir="ltr">#{e.booking_id}</span>}
          {e.wa_phone
            ? <button className="num font-semibold text-emerald-700 hover:underline" dir="ltr" onClick={() => whatsApp(e.wa_phone)} title={ar ? 'واتساب برسالة جاهزة (رقم الحجز الإلكتروني)' : 'WhatsApp'}>🟢 {e.wa_phone.replace(/^20/, '0')}</button>
            : e.phone && <button className="num text-sky-700 hover:underline" dir="ltr" onClick={() => whatsApp(e.phone)} title={ar ? 'واتساب برسالة جاهزة' : 'WhatsApp'}>{e.phone}</button>}
          {['called', 'in_room'].includes(st) && e.called_at && (() => { const m = Math.max(0, Math.round((Date.now() - new Date(e.called_at).getTime()) / 60000));
            return <span className="rounded-md bg-emerald-600 px-1.5 font-bold text-white">⏱ {m < 1 ? 'بدأ الآن' : `منذ ${N(m)} ${m === 1 ? 'دقيقة' : m === 2 ? 'دقيقتان' : m <= 10 ? 'دقائق' : 'دقيقة'}`}</span>; })()}
          {st === 'waiting' && (() => { const m = Math.max(0, Math.round((Date.now() - new Date(e.checked_in_at ?? e.created_at).getTime()) / 60000));
            return m > 0 ? <span className={m >= 60 ? 'font-semibold text-rose-600' : 'text-slate-500'}>⏱ {ar ? 'ينتظر' : 'waiting'} {N(m)} د</span> : null; })()}
          {e.est_wait_min !== null && <span className="qopt text-violet-700">≈ {N(e.est_wait_min)} د ({ar ? 'تقديري' : 'est.'})</span>}
          {e.called_at && <span className="qopt">نداء {fmtTs12(e.called_at, lang)}</span>}
        </div>
      </div>
      <span className={`chip hidden shrink-0 sm:inline-flex ${STATUS_STYLE[st]}`}>{SL[st]}</span>
      <div className="relative shrink-0">
        <button className="btn-ghost px-3 py-2" onClick={() => setOpen(!open)} aria-label="more">⋯</button>
        {open && (<>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute end-0 z-50 mt-1 w-56 overflow-hidden rounded-xl bg-white py-1 shadow-xl ring-1 ring-slate-200">
            <div className={`px-3 py-1.5 text-[11px] sm:hidden ${STATUS_STYLE[st]}`}>{SL[st]}</div>
            {more.map((m, i) => (
              <button key={i} className="block w-full px-3 py-2 text-start text-sm hover:bg-slate-50 disabled:opacity-40" disabled={!!busy} onClick={() => run(m)}>{m[1]}</button>))}
          </div></>)}
      </div>
    </div>
  );
}

function Dialog({ dialog, close, act, policy }: any) {
  const [a, setA] = useState(''); const [b, setB] = useState(''); const [c, setC] = useState(''); const [n, setN] = useState('');
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-ink-950/50 p-4" onClick={close}>
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        {dialog.type === 'confirm' && (<>
          <p className="mb-5 font-semibold text-ink-900">{dialog.text}</p>
          <div className="flex gap-2"><button className="btn-primary flex-1" onClick={() => { dialog.run(); close(); }}>تأكيد</button><button className="btn-ghost flex-1" onClick={close}>إلغاء</button></div>
        </>)}
        {dialog.type === 'walkin' && (
          <form onSubmit={(e) => { e.preventDefault(); act('add_walkin', null, { name: a, phone: b, procedure: c, number: n }); close(); }}>
            <h3 className="mb-4 font-display text-lg font-bold">إضافة مريض بدون حجز</h3>
            <label className="label">الاسم</label><input className="input mb-3" value={a} onChange={(e) => setA(e.target.value)} required autoFocus />
            <label className="label">رقم واتساب</label><input className="input mb-3" dir="ltr" inputMode="tel" value={b} onChange={(e) => setB(e.target.value)} />
            <label className="label">الإجراء</label><input className="input mb-3" value={c} onChange={(e) => setC(e.target.value)} placeholder="كشف / استشارة" />
            {policy === 'manual' && (<><label className="label">رقم الدور</label><input className="input mb-3" inputMode="numeric" value={n} onChange={(e) => setN(toWesternDigits(e.target.value))} /></>)}
            <div className="mt-2 flex gap-2"><button className="btn-primary flex-1">إضافة</button><button type="button" className="btn-ghost flex-1" onClick={close}>إلغاء</button></div>
          </form>)}
        {dialog.type === 'number' && (
          <form onSubmit={(e) => { e.preventDefault(); act('set_number', dialog.entry.id, { number: Number(toWesternDigits(n)) }); close(); }}>
            <h3 className="mb-1 font-display text-lg font-bold">تعيين رقم الدور</h3>
            <p className="mb-4 text-sm text-slate-500">{dialog.entry.patient_name}</p>
            <input className="input mb-4 text-center text-3xl font-bold num" inputMode="numeric" value={n} onChange={(e) => setN(e.target.value)} autoFocus required />
            <div className="flex gap-2"><button className="btn-primary flex-1">حفظ</button><button type="button" className="btn-ghost flex-1" onClick={close}>إلغاء</button></div>
          </form>)}
      </div>
    </div>
  );
}

// Read-only guide: today's online bookings.
//   green  = recorded in Oracle's list (same patient code)
//   yellow = came under another name (linked by hand)
//   white  = not arrived / not entered yet
function BookingsGuide({ list, ar, onWhatsApp }: { list: any[]; ar: boolean; onWhatsApp: (phone: string, name: string) => void }) {
  const [open, setOpen] = useState(true);
  const [f, setF] = useState<'all' | 'waiting' | 'in'>('all');
  const [copied, setCopied] = useState<number | null>(null);
  const nCode = list.filter((b) => b.match === 'code').length;
  const nLink = list.filter((b) => b.match === 'link').length;
  const nNot = list.length - nCode - nLink;
  const shown = list.filter((b) => f === 'all' || (f === 'waiting' ? !b.match : !!b.match));
  const now = (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Cairo' })); return d.getHours() * 60 + d.getMinutes(); })();
  const mins = (t: string) => { const m = String(t).match(/(\d{1,2}):(\d{2})/); if (!m) return 1e9; let h = Number(m[1]) % 12; if (/pm/i.test(t)) h += 12; return h * 60 + Number(m[2]); };
  const copy = (b: any) => { try { navigator.clipboard.writeText(b.phone.replace(/^20/, '0')); setCopied(b.serial); setTimeout(() => setCopied(null), 1500); } catch {} };
  const tab = (k: typeof f, label: string, n: number, cls: string) => (
    <button onClick={() => setF(k)} className={`flex-1 rounded-lg px-2 py-1 text-[11px] font-bold transition ${f === k ? cls : 'text-slate-500 hover:bg-slate-100'}`}>{label} <span className="num">{n}</span></button>);
  return (
    <aside className="card sticky top-20 overflow-hidden xl:max-h-[calc(100dvh-6rem)] xl:overflow-y-auto">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between bg-gradient-to-l from-[#0b3f7a] to-[#1d5fa8] px-4 py-2.5 text-white">
        <span className="text-sm font-bold">📅 {ar ? 'الحجز الإلكتروني' : 'Online bookings'} <span className="num font-normal opacity-80">({list.length})</span></span>
        <span className="text-xs opacity-80">{open ? '▾' : '▸'}</span>
      </button>
      {open && (<>
        <div className="sticky top-0 z-10 space-y-2 border-b border-slate-100 bg-white/95 px-3 py-2 backdrop-blur">
          <div className="flex gap-1.5 text-[11px]">
            <span className="flex-1 rounded-lg bg-emerald-700 px-2 py-1 text-center font-bold text-white">✓ مسجل <b className="num">{nCode}</b></span>
            <span className="flex-1 rounded-lg bg-amber-400 px-2 py-1 text-center font-bold text-black">↔ باسم آخر <b className="num">{nLink}</b></span>
            <span className="flex-1 rounded-lg bg-slate-50 px-2 py-1 text-center font-semibold text-slate-600">⏳ لم يصل <b className="num">{nNot}</b></span>
          </div>
          <div className="flex gap-1 rounded-xl bg-slate-50 p-1">
            {tab('all', 'الكل', list.length, 'bg-white text-ink-900 shadow-sm')}
            {tab('waiting', 'لم يصل', nNot, 'bg-white text-slate-700 shadow-sm')}
            {tab('in', 'وصل', nCode + nLink, 'bg-white text-emerald-700 shadow-sm')}
          </div>
        </div>
        <ul className="space-y-1.5 p-2">
          {shown.map((b) => {
            const late = !b.match && mins(b.time) < now - 15;            // booked time passed 15 min ago, not arrived
            // dark green + bold white = recorded · dark yellow + bold black = another name · white = not arrived
            const tone = b.match === 'code' ? 'bg-emerald-700 ring-emerald-800 text-white' : b.match === 'link' ? 'bg-amber-400 ring-amber-500 text-black' : 'bg-white ring-slate-200 text-ink-900';
            const dark = !!b.match;
            const sub = b.match === 'code' ? 'text-white/80' : b.match === 'link' ? 'text-black/70' : 'text-slate-400';
            const kashf = /كشف/.test(b.procedure);
            return (
              <li key={b.serial} className={`rounded-xl px-3 py-2 ring-1 ${tone}`}>
                <div className="flex items-center gap-2">
                  <span className={`num w-7 shrink-0 text-center text-xs font-bold ${sub}`}>#{b.serial}</span>
                  <span className={`num shrink-0 rounded-md px-1.5 py-0.5 text-xs font-black ${late ? 'bg-rose-100 text-rose-700' : dark ? 'bg-black/15' : 'bg-slate-100 text-slate-700'}`} dir="ltr">
                    {String(b.time).replace(/:00(?=\s*[ap]m)/i, '').toUpperCase()}</span>
                  <span className={`min-w-0 flex-1 truncate text-[13px] ${dark ? 'font-black' : 'font-bold'}`}>{b.name}</span>
                  <span className="shrink-0 text-base font-black">{b.match === 'code' ? '✓' : b.match === 'link' ? '↔' : <span className="text-slate-300">○</span>}</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 ps-9 text-[11px]">
                  <span className={`rounded-full px-2 py-px font-bold ${dark ? 'bg-black/15' : kashf ? 'bg-[#6b3e26] text-white' : 'bg-sky-500 text-white'}`}>{b.procedure || '—'}</span>
                  {/^\d+$/.test(b.code) ? <span className={`num rounded-full px-2 py-px font-black ${dark ? 'bg-black/15' : 'bg-blue-100 text-blue-800'}`} dir="ltr">{b.code}</span>
                    : b.code ? <span className={`rounded-full px-2 py-px ${dark ? 'bg-black/10' : 'bg-slate-100 text-slate-500'}`}>{b.code}</span> : null}
                  {b.match === 'link' && b.linked_to && <span className="truncate font-black">← {b.linked_to}</span>}
                  <span className="ms-auto flex items-center gap-1">
                    {b.phone ? (<>
                      <button onClick={() => copy(b)} className={`num rounded-md px-1.5 py-0.5 font-bold ${dark ? 'hover:bg-black/15' : 'text-slate-600 hover:bg-slate-100'}`} dir="ltr" title="نسخ الرقم">
                        {copied === b.serial ? '✓ تم النسخ' : b.phone.replace(/^20/, '0')}</button>
                      <button onClick={() => onWhatsApp(b.phone, b.name)} className="rounded-md bg-emerald-500 px-1.5 py-0.5 font-bold text-white hover:bg-emerald-600" title="واتساب برسالة جاهزة">WA</button>
                    </>) : <span className={sub}>—</span>}
                  </span>
                </div>
              </li>);
          })}
          {!shown.length && <li className="py-6 text-center text-xs text-slate-400">لا يوجد</li>}
        </ul>
      </>)}
    </aside>
  );
}

// Your existing online-booking pages, shown read-only beside the list (no extra script needed)
const BOOKING_PAGES: Record<string, string> = {
  heliopolis: 'https://script.google.com/macros/s/AKfycbyQJc5z3lW2PHEnX-3TMMQTYJQ2_2JM5vLaePhZfNTIJz8CpBKaoph84q0R4rtyWtc/exec',  // Sat / Sun / Tue
  toukh: 'https://script.google.com/macros/s/AKfycbyiLRlx9aNNEcOxV3PtBz-JqRS23g-HC9hjN1Zu034-EAiqC6cW9MkSdFI3vjwpZHg/exec',       // Friday
};

// opens the booking page as a narrow window docked on the LEFT of the screen (Google does not allow embedding it)
function openBookingPage(url: string) {
  const w = Math.min(900, Math.round(screen.availWidth * 0.5)), h = screen.availHeight;   // wide enough for the phone column
  const win = window.open(url, 'pq_bookings', `popup=yes,left=0,top=0,width=${w},height=${h}`);
  win?.focus();
}

// Quick WhatsApp: paste/type any number (01…, 201…, +20 1…) → choose a ready message → opens WhatsApp
const WA_TEMPLATES: [string, (n: string, c: string, r: string) => string][] = [
  ['تذكير بالموعد', (n, c) => `السلام عليكم ${n}\nنذكّركم بموعدكم اليوم في ${c} – عيادة أ.د. على قطب.\nبرجاء الحضور قبل الموعد بـ ١٥ دقيقة.`],
  ['اقترب دورك', (n, c, r) => `السلام عليكم ${n}\nاقترب دوركم الآن في ${c}، برجاء التواجد بالقرب من ${r}.`],
  ['دورك الآن', (n, c, r) => `السلام عليكم ${n}\nدوركم الآن – برجاء التوجه إلى ${r} فوراً.`],
  ['تأخير الطبيب', (n, c) => `السلام عليكم ${n}\nنعتذر، سيتأخر بدء الكشف اليوم في ${c} قليلاً. سنبلغكم عند اقتراب دوركم.`],
  ['تأكيد الحجز', (n, c) => `السلام عليكم ${n}\nتم تأكيد حجزكم في ${c} – عيادة أ.د. على قطب.`],
  ['فاتك دورك', (n) => `السلام عليكم ${n}\nتم نداء رقمكم ولم تكونوا موجودين. برجاء التوجه للاستقبال فور وصولكم وسيتم إدخالكم بعد المريض الحالي.`],
  ['موقع العيادة', (n, c) => `السلام عليكم ${n}\nموقع ${c} – عيادة أ.د. على قطب:\n${MAPS[c] ?? MAPS['عيادة مصر الجديدة']}`],
  ['إحضار الأشعة', (n) => `السلام عليكم ${n}\nبرجاء إحضار جميع الأشعات (الرنين / المقطعية) والتقارير والتحاليل السابقة معكم في موعد الكشف.`],
  ['تأجيل الموعد', (n) => `السلام عليكم ${n}\nنعتذر، تم تأجيل موعدكم. برجاء الرد على هذه الرسالة لاختيار موعد جديد مناسب لكم.`],
  ['إلغاء العيادة', (n) => `السلام عليكم ${n}\nنعتذر لظرف طارئ، تم إلغاء عيادة اليوم. سيتم التواصل معكم لتحديد موعد بديل.`],
  ['رسالة فارغة', () => ''],
];
const MAPS: Record<string, string> = {
  'عيادة مصر الجديدة': 'https://maps.app.goo.gl/kneM2xHcoW8rMNJ5A',
  'مصر الجديدة': 'https://maps.app.goo.gl/kneM2xHcoW8rMNJ5A',
  'عيادة طوخ': 'https://maps.app.goo.gl/UGxQ1xMsdCmEj2oS7',
  'طوخ': 'https://maps.app.goo.gl/UGxQ1xMsdCmEj2oS7',
  'وادي النيل': 'https://maps.app.goo.gl/HtfDCkk2QfTLGgNU7',
};
function waNumber(raw: string): string {
  let d = toWesternDigits(raw).replace(/\D/g, '');
  if (/^01\d{9}$/.test(d)) d = '2' + d;
  if (/^1\d{9}$/.test(d)) d = '20' + d;
  return /^201\d{9}$/.test(d) ? d : '';
}
function WhatsAppBox({ init, clinicName, room, close }: { init: { phone: string; name: string }; clinicName: string; room: string; close: () => void }) {
  const [phone, setPhone] = useState(init.phone);
  const [name, setName] = useState(init.name);
  const [ti, setTi] = useState(0);
  const [text, setText] = useState('');
  useEffect(() => { setText(WA_TEMPLATES[ti][1](name ? `أ/ ${name}` : '', clinicName, room)); }, [ti, name, clinicName, room]);
  const [warn, setWarn] = useState('');
  useEffect(() => { const d = toWesternDigits(init.phone).replace(/\D/g, ''); if (init.phone && !waNumber(init.phone) && d.length) setWarn('هذا رقم أرضي غالباً – لا يعمل على واتساب'); }, [init.phone]);
  useEffect(() => {                       // paste from clipboard automatically if it holds a phone number
    if (init.phone) return;
    navigator.clipboard?.readText?.().then((t) => { if (waNumber(t)) setPhone(t.trim()); }).catch(() => {});
  }, [init.phone]);
  const num = waNumber(phone);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-ink-950/50 p-3" onClick={close}>
      <div className="card w-full max-w-md space-y-3 p-5" onClick={(e) => e.stopPropagation()} dir="rtl">
        <h3 className="font-bold">💬 إرسال واتساب</h3>
        <input className="input num" dir="ltr" autoFocus placeholder="01xxxxxxxxx  أو  201xxxxxxxxx" value={phone} onChange={(e) => setPhone(e.target.value)} />
        <div className={`text-xs ${num ? 'text-emerald-700' : 'text-rose-600'}`}>{num ? `✓ ${num}` : warn || 'الصق الرقم من جدول الحجز (Ctrl+V)'}</div>
        <input className="input" placeholder="اسم المريض (اختياري)" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="flex flex-wrap gap-1.5">
          {WA_TEMPLATES.map(([l], i) => (
            <button key={l} onClick={() => setTi(i)} className={`chip px-3 py-1 ${ti === i ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700'}`}>{l}</button>))}
        </div>
        <textarea className="input min-h-[110px]" value={text} onChange={(e) => setText(e.target.value)} />
        <div className="flex gap-2">
          <a className={`btn-primary flex-1 text-center ${num ? '' : 'pointer-events-none opacity-40'}`} target="_blank" rel="noreferrer"
            href={num ? `https://wa.me/${num}${text ? `?text=${encodeURIComponent(text)}` : ''}` : undefined} onClick={() => setTimeout(close, 300)}>فتح واتساب</a>
          <button className="btn-ghost" onClick={close}>إغلاق</button>
        </div>
      </div>
    </div>
  );
}

// Doctor → assistant messages: loud banner + repeating chime until «تم ✓»
function DoctorMessages({ clinic, msgs, reload }: { clinic: string; msgs: any[]; reload: () => void }) {
  const ctx = useRef<AudioContext | null>(null);
  const quietUntil = useRef(0);
  useEffect(() => {                                   // the browser allows sound after the first click on the page
    const unlock = () => { try { ctx.current ??= new AudioContext(); ctx.current.resume(); } catch {} };
    window.addEventListener('pointerdown', unlock); return () => window.removeEventListener('pointerdown', unlock);
  }, []);
  useEffect(() => {
    if (!msgs.length) return;
    // LOUD, annoying alarm ring (square waves 1000/1400 Hz through a compressor = maximum loudness),
    // non-stop until «تم ✓»; gets faster after 15 s. Pauses only while a voice note plays.
    const started = Date.now();
    const out = (c: AudioContext) => {
      const comp = c.createDynamicsCompressor(); comp.threshold.value = -30; comp.ratio.value = 12;
      const master = c.createGain(); master.gain.value = 1.6; master.connect(comp).connect(c.destination); return master;
    };
    const beep = (c: AudioContext, dest: AudioNode, f: number, t: number, d: number) => {
      const o = c.createOscillator(), g = c.createGain(); o.type = 'square'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.9, t + 0.01);
      g.gain.setValueAtTime(0.9, t + d - 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(dest); o.start(t); o.stop(t + d);
    };
    let id: any;
    const ring = () => {
      const c = ctx.current;
      if (c && Date.now() >= quietUntil.current) {
        c.resume().catch(() => {});
        const dest = out(c), t = c.currentTime;
        for (let i = 0; i < 6; i++) beep(c, dest, i % 2 ? 1400 : 1000, t + i * 0.13, 0.12);   // «ti-ta-ti-ta-ti-ta»
      }
      id = setTimeout(ring, Date.now() - started > 15000 ? 700 : 1100);
    };
    ring();
    const title = document.title; let on = false;
    const blink = setInterval(() => { on = !on; document.title = on ? '🔔 رسالة من الطبيب' : title; }, 800);
    try { if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification('رسالة من الطبيب', { body: msgs[0].body }); } catch {}
    return () => { clearTimeout(id); clearInterval(blink); document.title = title; };
  }, [msgs.length, msgs]);
  useEffect(() => { try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch {} }, []);
  // voice notes play by themselves once (after the chime); ▶ plays again
  const played = useRef<Set<number>>(new Set());
  const play = (m: any) => {
    try {
      const a = new Audio(`/api/staff-msg/voice?clinic=${clinic}&id=${m.id}`);
      quietUntil.current = Date.now() + 65_000;                       // ring pauses while the doctor's voice plays
      a.onended = a.onerror = () => { quietUntil.current = 0; };
      a.play().catch(() => { quietUntil.current = 0; });
    } catch {}
  };
  useEffect(() => {
    for (const m of msgs) if (m.audio_path && !played.current.has(m.id)) { played.current.add(m.id); setTimeout(() => play(m), 900); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [msgs]);
  if (!msgs.length) return null;
  const ack = async (id: number) => {
    await fetch('/api/staff-msg', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, ack: id }) }).catch(() => {});
    reload();
  };
  const time = (t: string) => new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', hour: 'numeric', minute: '2-digit' }).format(new Date(t));
  return (
    <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-rose-950/90 p-4 backdrop-blur-sm">
      <div className="pointer-events-none absolute inset-0 animate-pulse bg-rose-600/40" />
      {msgs.slice(0, 3).map((m) => (
        <div key={m.id} className="relative flex w-full max-w-4xl items-center gap-4 rounded-3xl bg-rose-600 px-6 py-6 text-white shadow-2xl ring-8 ring-yellow-300">
          <span className="animate-bounce text-6xl">🔔</span>
          <div className="flex-1">
            <div className="text-3xl font-black leading-tight sm:text-4xl">{m.body}</div>
            <div className="text-xs opacity-80">{m.from_label ?? 'الطبيب'} · {time(m.created_at)}</div>
          </div>
          {m.audio_path && <button onClick={() => play(m)} className="rounded-xl bg-white/20 px-4 py-2 text-lg font-black">▶</button>}
          <button onClick={() => ack(m.id)} autoFocus className="rounded-2xl bg-white px-8 py-5 text-3xl font-black text-rose-700 shadow-xl hover:bg-yellow-100">تم ✓</button>
        </div>))}
    </div>
  );
}

// «📅 ربط بحجز»: choose the online booking (any name) this patient came on – from the list, or typed by hand
function BookingLinkDialog({ clinic, entry, bookings, close, done }: { clinic: string; entry: Entry; bookings: any[]; close: () => void; done: (m: string) => void }) {
  const [q, setQ] = useState('');
  const [serial, setSerial] = useState(''); const [time, setTime] = useState(''); const [name, setName] = useState(''); const [phone, setPhone] = useState('');
  const [err, setErr] = useState('');
  const nq = normalizeAr(toWesternDigits(q));
  const list = bookings.filter((b) => !nq || String(b.serial) === nq || normalizeAr(b.name).includes(nq) || String(b.phone).includes(nq) || String(b.code).includes(nq));
  const save = async (body: any) => {
    setErr('');
    const j = await (await fetch('/api/booking-link', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinic, entry_id: entry.id, ...body }) })).json().catch(() => ({ ok: false, error: 'network' }));
    if (j.ok) done(`تم ربط ${entry.patient_name} بحجز ${j.link?.b_time ?? ''}`); else setErr(String(j.detail || j.error));
  };
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-ink-950/50 p-3" onClick={close}>
      <div className="card flex max-h-[90dvh] w-full max-w-lg flex-col p-5" onClick={(ev) => ev.stopPropagation()} dir="rtl">
        <h3 className="font-bold">📅 ربط «{entry.patient_name}» بحجز إلكتروني</h3>
        <p className="mb-2 text-xs text-slate-500">اختر الحجز الذي جاء عليه المريض حتى لو باسم آخر (أخ، ابن …).</p>
        {bookings.length > 0 ? (<>
          <input className="input mb-2" autoFocus placeholder="بحث برقم الحجز (#) أو الاسم أو التليفون" value={q} onChange={(ev) => setQ(ev.target.value)} />
          <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto rounded-xl ring-1 ring-slate-200">
            {list.map((b) => (
              <button key={b.serial} onClick={() => save({ serial: b.serial })} className={`flex w-full items-center gap-3 px-3 py-2 text-start text-sm hover:bg-indigo-50 ${b.in_list ? 'opacity-50' : ''}`}>
                <span className="num w-8 shrink-0 font-black text-indigo-700">#{b.serial}</span>
                <span className="w-16 shrink-0 font-semibold" dir="ltr">{String(b.time).replace(/:00(?=\s*[ap]m)/i, '').toUpperCase()}</span>
                <span className="min-w-0 flex-1 truncate font-semibold">{b.name}</span>
                <span className="text-xs text-slate-500">{b.in_list ? '✓ مسجل' : b.procedure}</span>
              </button>))}
          </div>
        </>) : (
          <div className="space-y-2">
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">اكتب البيانات من نافذة «📅 جدول الحجز»:</p>
            <div className="grid grid-cols-2 gap-2">
              <input className="input num" dir="ltr" autoFocus placeholder="رقم الحجز #" value={serial} onChange={(ev) => setSerial(ev.target.value)} />
              <input className="input" dir="ltr" placeholder="الوقت مثل 8:30 PM" value={time} onChange={(ev) => setTime(ev.target.value)} />
            </div>
            <input className="input" placeholder="محجوز باسم (مثل حسين علي)" value={name} onChange={(ev) => setName(ev.target.value)} />
            <input className="input num" dir="ltr" placeholder="رقم الواتساب في الحجز (اختياري)" value={phone} onChange={(ev) => setPhone(ev.target.value)} />
            <button className="btn-primary w-full" onClick={() => save({ serial: toWesternDigits(serial), time: time.toUpperCase(), name, phone: toWesternDigits(phone) })}>ربط</button>
          </div>)}
        {err && <p className="mt-2 text-sm text-rose-600">{err}</p>}
        <button className="btn-ghost mt-3" onClick={close}>إغلاق</button>
      </div>
    </div>
  );
}

// patient code: western digits (662691), click = copy
// code colour follows the visit type: كشف = brown/white, استشارة = sky blue/black (blue when unknown)
function CodeChip({ code, big, proc }: { code: string; big?: boolean; proc?: string | null }) {
  const [ok, setOk] = useState(false);
  const c = toWesternDigits(code);
  const tone = /كشف/.test(proc ?? '') ? 'bg-[#6b3e26] text-white hover:bg-[#5a321e]'
    : /استشار/.test(proc ?? '') ? 'bg-sky-400 text-black hover:bg-sky-300'
    : 'bg-blue-700 text-white hover:bg-blue-800';
  return (
    <button type="button" dir="ltr" title="كود المريض – اضغط للنسخ"
      onClick={(ev) => { ev.stopPropagation(); copyText(c); setOk(true); setTimeout(() => setOk(false), 1200); }}
      className={`${big ? '' : 'qcode'} rounded-lg px-2 py-0.5 font-black leading-tight tracking-wide transition ${ok ? 'bg-emerald-600 text-white' : tone} ${big ? 'text-2xl' : 'text-lg'}`}>
      {ok ? '✓ نُسخ' : c}</button>
  );
}

// كشف = brown, استشارة = yellow – bold and large
function ProcChip({ p }: { p: string }) {
  const kashf = /كشف/.test(p), cons = /استشار/.test(p);
  return (
    <span className={`qproc rounded-md px-2 py-0.5 text-sm font-black ${kashf ? 'bg-[#6b3e26] text-white' : cons ? 'bg-sky-500 text-white' : 'bg-slate-100 text-slate-700'}`}>{p}</span>
  );
}

// "1:40:00 pm" / "PM 01:40" → "1:40 PM"
function cleanTime(t: string): string {
  const m = String(t).match(/(\d{1,2}):(\d{2})/); if (!m) return t;
  const ap = /pm|م/i.test(t) ? 'PM' : /am|ص/i.test(t) ? 'AM' : '';
  return `${Number(m[1])}:${m[2]}${ap ? ' ' + ap : ''}`;
}

// payment mark: كاش (default) / انستاباي / تم رد الكشف – tap to change for this patient
function PayChip({ clinic, e, notify, reload }: { clinic: string; e: any; notify?: (s: string, k?: any) => void; reload: () => void }) {
  const [m, setM] = useState<PayMethod>(payOf(e.payment));
  const [open, setOpen] = useState(false);
  useEffect(() => { setM(payOf(e.payment)); }, [e.payment]);
  const pick = async (x: PayMethod) => {
    setOpen(false); if (x === m) return;
    const prev = m; setM(x);
    try {
      const j = await (await fetch('/api/payment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clinic, entry_id: e.id, method: x }) })).json();
      if (!j.ok) throw new Error(j.detail || j.error);
      notify?.(`${PAY[x].icon} ${e.patient_name}: ${PAY[x].ar}`);
      reload();
    } catch (err: any) { setM(prev); notify?.(`تعذّر حفظ طريقة الدفع: ${err?.message || ''}`, 'err'); }
  };
  const p = PAY[m];
  return (
    <span className="relative inline-flex">
      <button onClick={() => setOpen(!open)} title="طريقة الدفع – اضغط للتغيير"
        className={`qpay inline-flex items-center gap-1.5 rounded-full py-1 pe-2.5 ps-1 text-sm font-black leading-none shadow-sm transition hover:scale-105 hover:shadow ${p.cls}`}>
        <span className={`qpay-i grid h-6 w-6 place-items-center rounded-full text-xs bg-white/25`}>{p.icon}</span>
        {p.ar}<span className="text-[10px] opacity-60">▼</span></button>
      {open && (<>
        <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
        <div className="absolute start-0 top-full z-50 mt-1 w-40 overflow-hidden rounded-xl bg-white py-1 shadow-xl ring-1 ring-slate-200">
          {PAY_ORDER.map((x) => (
            <button key={x} onClick={() => pick(x)} className={`flex w-full items-center gap-2 px-3 py-2 text-start text-sm hover:bg-slate-50 ${x === m ? 'font-bold' : ''}`}>
              <span className={`grid h-6 w-6 place-items-center rounded-md text-xs ${PAY[x].cls}`}>{PAY[x].icon}</span>{PAY[x].ar}{x === m ? ' ✓' : ''}
            </button>))}
        </div></>)}
    </span>
  );
}

// copy text reliably: Clipboard API, falling back to a hidden textarea (older Edge / installed app without permission)
function copyText(t: string) {
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch {}
  };
  try { navigator.clipboard?.writeText ? navigator.clipboard.writeText(t).catch(fallback) : fallback(); } catch { fallback(); }
}
