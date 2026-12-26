// sync.js - lagring på serveren per måler (2026-11-23): navn, perioder, notater og historikk.
// Serveren: admin/dgadmin/data.py. Tilgang med koden på måleren (siste fire tegn i
// serienummeret). Uten nett legges endringer i en kø i nettleseren og sendes senere.
// Nettleseren er bare en buffer: det som står på serveren og i måleren, gjelder.
import * as LIC from './license.js';
import * as P from './protocol.js';
import * as L from './logic.js';
import { $, devInfo, fmt, fmtDay, log, setDevInfo, settings, state, store, t } from './core.js';

const QKEY = 'sync.q';
const BATCH = 2000;
let flushing = false;
let nameTimer = 0;

const base = (serial) => { const c = LIC.config(); return c ? `${c.server}/api/v1/data/${serial}` : null; };
const kode = (serial) => serial.slice(-4);
export const syncOn = () => !!(LIC.config() && state.serial && !state.demo);

// ---------- kø ----------
// Hver post har egen ID, så bare posten som er kvittert, fjernes (gjennomgang NV5).
const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
function queue() { return store.get(QKEY, []); }
function enqueue(serial, path, body, key, upto) {
  let q = queue();
  if (key) q = q.filter((x) => x.key !== `${serial}:${key}`);   // bare siste versjon av navn og notat
  q.push({ id: newId(), serial, path, body, key: key ? `${serial}:${key}` : null, upto: upto ?? null });
  store.set(QKEY, q);
  flush();
}

// Historikk er lastet opp til og med denne timen når serveren har svart 200 (gjennomgang V4)
function ackHistory(serial, upto) {
  const k = 'dev.' + serial.slice(-4), d = store.get(k, {});
  if ((d.syncedHour ?? -1) < upto) store.set(k, Object.assign(d, { syncedHour: upto }));
}

export async function flush() {
  if (flushing || !navigator.onLine) return;
  flushing = true;
  const held = [];                                 // svart 402: legges tilbake i køen etterpå
  try {
    let q = queue();
    if (q.some((x) => !x.id)) { q = q.map((x) => (x.id ? x : { ...x, id: newId() })); store.set(QKEY, q); }   // fra eldre versjon
    while (q.length) {
      const it = q[0], url = base(it.serial);
      if (!url) break;
      let res;
      try {
        res = await fetch(url + it.path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kode: kode(it.serial), ...it.body }) });
      } catch (e) { break; }                       // uten nett: prøv igjen senere
      if (res.status === 429 || res.status >= 500) break;
      // Posten kan være erstattet av en nyere mens den var på vei. Da er den ute av køen, og den nye sendes etterpå.
      q = queue();
      const inQueue = q.some((x) => x.id === it.id);
      q = q.filter((x) => x.id !== it.id);
      if (res.status === 402) {
        // uten tilgang akkurat nå (abonnementet gikk ut mens køen ventet): prøv igjen senere (gjennomgang V4)
        log(`Lagring venter på abonnement (402) ${it.path}`);
        if (inQueue) held.push(it);
      } else if (res.ok) {
        if (it.upto !== null && it.upto !== undefined) ackHistory(it.serial, it.upto);
      } else log(`Lagring på serveren avvist (${res.status}) ${it.path}`);
      store.set(QKEY, q);
    }
  } finally {
    if (held.length) { const q = queue(); store.set(QKEY, q.concat(held.filter((h) => !h.key || !q.some((x) => x.key === h.key)))); }
    flushing = false;
  }
}
window.addEventListener('online', () => flush());

// ---------- etter tilkobling: hent navn, perioder og notater ----------
export async function pullOverview() {
  if (!syncOn()) return;
  const serial = state.serial;
  try {
    const res = await fetch(`${base(serial)}?kode=${kode(serial)}`, { cache: 'no-store' });
    if (!res.ok) { log(`Henting fra serveren: ${res.status}`); return; }
    const d = await res.json();
    if (state.serial !== serial) return;          // byttet måler i mellomtiden
    state.server = d;
    const local = devInfo().name || '';
    if (d.name && d.name !== local) { setDevInfo({ name: d.name }); $('dev-name').value = d.name; }
    else if (!d.name && local) pushName(local);
    renderPeriods();
  } catch (e) { log(`Henting fra serveren feilet: ${e.message}`); }
}

// Hele historikken fra serveren, i biter på 20 000 timer: [[time, tid, temp/10, fukt, status]] eller null.
export async function fetchAllHistory() {
  const serial = state.serial;
  const out = [];
  let from = 0;
  try {
    for (;;) {
      const res = await fetch(`${base(serial)}/historikk?kode=${kode(serial)}&fra=${from}`, { cache: 'no-store' });
      if (!res.ok) return null;
      const d = await res.json();
      out.push(...d.rows);
      if (!d.more || !d.rows.length) return out;
      from = d.rows[d.rows.length - 1][0] + 1;
    }
  } catch (e) { log(`CSV fra serveren feilet: ${e.message}`); return null; }
}

// ---------- navn ----------
export function pushName(name) {
  if (!syncOn()) return;
  const serial = state.serial;
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => enqueue(serial, '/navn', { name }, 'navn'), 1000);
}

// ---------- periode og historikk, etter at historikken er hentet ----------
const isoHour = (ms) => new Date(Math.floor(ms / 3600e3) * 3600e3).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function currentPeriodBody() {
  const st = state.status;
  if (!st) return null;
  const byDays = settings.use === 'restaurant' && settings.restBy !== 'dg';
  const startMs = P.periodStartMs(state.histInfo, state.histReadAt);
  return {
    period: st.period,
    started_at: startMs ? new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
    mode: settings.use === 'restaurant' ? 'restaurant' : 'vilt',
    target: byDays ? settings.targetDays : settings.targetVilt,
    unit: byDays ? 'dager' : 'dg',
    value: Math.round(st.dg * 100) / 100,
  };
}

export function pushAfterHistory() {
  if (!syncOn() || state.locked) return;
  const serial = state.serial;
  let done = devInfo().syncedHour ?? -1;
  // timetelleren i måleren startet på nytt (tømt flash): last opp alt igjen
  if (state.histInfo && state.histInfo.next - 1 < done) done = -1;
  // Ikke forbi et hull: timene etter det sendes når de manglende er hentet, ellers blir hullet stående på serveren
  const from = Math.max(done + 1, state.histInfo ? state.histInfo.oldest : 0);
  const rows = L.untilGap(state.history.filter((r) => r.hour > done), from).map((r) => [r.hour, isoHour(r.time),
    r.tempC === null ? null : Math.round(r.tempC * 10), r.rh === null ? null : r.rh, r.flags & 127]);
  // Historikk for denne måleren som ennå ikke er kvittert, erstattes av den nye (som starter ved siste kvittering)
  store.set(QKEY, queue().filter((x) => !(x.serial === serial && x.path === '/historikk')));
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    enqueue(serial, '/historikk', { rows: part }, null, part[part.length - 1][0]);
  }
  const p = currentPeriodBody();
  if (p) enqueue(serial, '/periode', p, `periode${p.period}`);
}

// ---------- notat og vekt for perioden som pågår ----------
function curPeriodData() {
  const n = state.status ? state.status.period : null;
  return (state.server && state.server.periods || []).find((p) => p.period === n) || null;
}

function num(id) { const v = parseFloat($(id).value.replace(',', '.')); return Number.isFinite(v) && v >= 0 ? v : null; }

// Bare feltet som er endret, sendes; serveren beholder de andre (gjennomgang V5).
const NOTE_FIELDS = { 'per-note': 'note', 'per-win': 'weight_in', 'per-wout': 'weight_out' };
const noteTimers = {};
function noteChanged(ev) {
  if (!syncOn() || !state.status || !state.server) return;   // feltene vises bare når serverdata er hentet
  const serial = state.serial, period = state.status.period;
  const id = ev.target.id, field = NOTE_FIELDS[id];
  const value = field === 'note' ? $(id).value : num(id);
  const p = curPeriodData();
  if (p) p[field] = value; else (state.server.periods = state.server.periods || []).unshift({ period, [field]: value, ended: false });
  renderShrink();
  clearTimeout(noteTimers[id]);
  noteTimers[id] = setTimeout(() => enqueue(serial, '/notat', { period, [field]: value }, `notat${period}:${field}`), 800);
}

function shrinkText(win, wout) {
  if (!win || wout === null || wout === undefined) return '';
  return t('per.shrink', { pct: fmt((win - wout) / win * 100) });
}

function renderShrink() { $('per-shrink').textContent = shrinkText(num('per-win'), num('per-wout')); }

export function initSync() {
  for (const id of ['per-note', 'per-win', 'per-wout']) $(id).addEventListener('input', noteChanged);
}

// Notatfeltene og lista over tidligere perioder (under «Perioden» i menyen)
export function renderPeriods() {
  const on = syncOn() && !state.locked && state.status && !!state.server;   // gjennomgang V5
  $('per-store').hidden = !on;
  if (!on) return;
  const p = curPeriodData();
  // ikke overskriv det brukeren skriver
  if (document.activeElement !== $('per-note')) $('per-note').value = p ? p.note || '' : '';
  if (document.activeElement !== $('per-win')) $('per-win').value = p && p.weight_in !== null && p.weight_in !== undefined ? String(p.weight_in).replace('.', ',') : '';
  if (document.activeElement !== $('per-wout')) $('per-wout').value = p && p.weight_out !== null && p.weight_out !== undefined ? String(p.weight_out).replace('.', ',') : '';
  renderShrink();
  const old = (state.server && state.server.periods || []).filter((x) => x.ended);
  const ul = $('per-old');
  ul.innerHTML = '';
  $('per-old-h').hidden = !old.length;
  for (const x of old) {
    const li = document.createElement('li');
    const head = document.createElement('strong');
    head.textContent = x.started_at ? fmtDay(new Date(x.started_at)) : t('per.unknownStart');
    const val = document.createElement('span');
    const parts = [];
    if (x.value !== null && x.value !== undefined) parts.push(`${fmt(x.value)} ${t('per.dg')}`);
    if (x.mode) parts.push(t(x.mode === 'restaurant' ? 'per.rest' : 'per.vilt'));
    const sh = shrinkText(x.weight_in, x.weight_out);
    if (sh) parts.push(sh);
    val.textContent = parts.join(' · ');
    li.append(head, val);
    if (x.note) { const n = document.createElement('p'); n.textContent = x.note; li.append(n); }
    ul.append(li);
  }
}
