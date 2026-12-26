// history.js - historikk per time: henting, CSV, les på nytt
// Del av appen (app.js). Delt ut fra app.js 2026-11-22, funksjonene er uendret.
import * as P from './protocol.js';
import * as L from './logic.js';
import { gattQ, onStatus, readDiag } from './ble.js';
import { $, connected, HIST_TIMEOUT_MS, log, settings, state, t } from './core.js';
import { demoHistory } from './demo.js';
import { syncSettingsOnConnect } from './settingsui.js';
import { render } from './view.js';
import { fetchAllHistory, pushAfterHistory, syncOn } from './sync.js';

let histGen = 0;
export function cancelHistory() { histGen++; state.histBusy = false; }

export function histMsg(text) { $('hist-note').textContent = text; $('hist-status').textContent = text; }

const HIST_ROUNDS = 4;            // første henting og inntil tre forsøk på det som mangler

// Henter n timer fra og med first inn i byHour
async function fetchRange(first, n, byHour, total) {
  await new Promise((resolve, reject) => {
    const ch = state.chars.histData;
    let left = n;
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${byHour.size}/${total}`)); }, HIST_TIMEOUT_MS);
    const onData = (ev) => {
      const p = P.parseHistPacket(ev.target.value);
      // Sluttpakken (0 poster) har timenummeret etter den siste. En forsinket sluttpakke fra forrige ønske hoppes over.
      if (p.done) { if (p.first === first + n) { cleanup(); resolve(); } return; }
      for (const r of p.records) {
        if (r.hour >= first && r.hour < first + n && !byHour.has(r.hour)) left--;
        byHour.set(r.hour, r);
      }
      histMsg(t('hist.fetching', { n: byHour.size, total }));
      // Sluttpakken kan gå tapt. Ferdig når alle er mottatt.
      if (left <= 0) { cleanup(); resolve(); }
    };
    const cleanup = () => { clearTimeout(timer); ch.removeEventListener('characteristicvaluechanged', onData); };
    ch.addEventListener('characteristicvaluechanged', onData);
    gattQ(() => ch.startNotifications())
      .then(() => gattQ(() => state.chars.histCtl.writeValueWithResponse(P.buildHistRequest(first, n))))
      .catch((e) => { cleanup(); reject(e); });
  });
}

export async function fetchHistory() {
  if (state.locked) return;
  if (state.demo) return demoHistory();
  if (state.histBusy || !connected()) return;
  state.histBusy = true;
  const gen = ++histGen;          // en avbrutt henting (frakobling) skal ikke frigjøre en ny (gjennomgang M13)
  try {
    const info = await gattQ(async () => P.parseHistInfo(await state.chars.histInfo.readValue()));
    const readAt = Date.now();
    const count = info.next - info.oldest;
    if (count <= 0) { state.histInfo = info; state.history = []; histMsg(t('hist.empty')); render(); return; }
    const byHour = new Map();
    const alive = () => gen === histGen && connected();
    // En pakke kan gå tapt (varsler kvitteres ikke). Timene som mangler, hentes på nytt.
    for (let round = 0; round < HIST_ROUNDS && alive(); round++) {
      const gaps = L.missingRanges(byHour, info.oldest, info.next);
      if (!gaps.length) break;
      if (round) log(`Historikk: ${count - byHour.size} timer mangler, hentes på nytt`);
      for (const [first, n] of gaps) {
        if (!alive()) break;
        await fetchRange(first, n, byHour, count);
      }
    }
    if (gen !== histGen) return;             // frakoblet underveis
    const got = [...byHour.values()].sort((x, y) => x.hour - y.hour);
    state.histInfo = info;
    state.histReadAt = readAt;
    state.history = got.map((r) => ({ ...r, time: P.hourToTimeMs(r.hour, info, readAt) }));
    log(`Historikk: ${got.length} av ${count} poster`);
    pushAfterHistory();   // til serveren (sync.js)
    render();
    $('hist-status').textContent = t('hist.got', { n: got.length });
  } catch (e) {
    log(`Historikk feilet: ${e.message}`);
    histMsg(t('hist.failed', { msg: e.message }));
  } finally {
    if (gen === histGen) state.histBusy = false;
  }
}

// CSV med hele historikken som er lagret på serveren for måleren (også det måleren
// har skrevet over). Uten serveren: det som er hentet fra måleren denne gangen.
export async function downloadCsv() {
  const lines = ['tid;time_nr;temperatur_c;fuktighet_pst;status'];
  let rows = null;
  if (syncOn()) {
    $('hist-status').textContent = t('hist.csvFetching');
    rows = await fetchAllHistory();
  }
  if (rows) for (const r of rows) lines.push([r[1], r[0], r[2] === null ? '' : r[2] / 10, r[3] ?? '', P.flagNames(r[4], P.HIST_FLAGS).join(',')].join(';'));
  else for (const r of state.history) lines.push([new Date(r.time).toISOString(), r.hour, r.tempC ?? '', r.rh ?? '', P.flagNames(r.flags, P.HIST_FLAGS).join(',')].join(';'));
  $('hist-status').textContent = t('hist.csvDone', { n: lines.length - 1 });
  if (lines.length === 1) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' }));
  a.download = `${state.device?.name || 'dg'}-historikk.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// «Les på nytt» erstatter sveip ned (som laster siden på nytt og kobler fra).
export async function refreshAll() {
  if (state.demo) { demoHistory(); return; }
  if (!connected()) return;
  try {
    onStatus(await gattQ(() => state.chars.status.readValue()));
    await readDiag();
    if (state.chars.set && !settings.pending[state.devId]) await syncSettingsOnConnect();
  } catch (e) { log(`Les på nytt: ${e.message}`); }
  fetchHistory();
}
