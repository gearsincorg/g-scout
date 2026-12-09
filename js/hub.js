// Hub mode: scan and merge scout records, keep the schedule, summarize teams.
//
// Coach mode is this same screen, read-only: the Teams and Matches views of a copy
// of the hub's data, plus a Get data tab that scans the hub's Send to coach code
// (bulk.js). No scanning of scouts, no schedule editing.

import { h, clear, toast, modal, download, pickFile, fmtTime, homeButton } from './ui.js';
import { snapshot, updateSnapshot, extrasKey, arrived, encodeBulk, decodeBulk, applyBulk } from './bulk.js';
import * as db from './db.js';
import { asciiJSON, makeFrames, showFrames, scanPanel, qrSize } from './qr.js';
import { SLOTS, SLOT_NAMES, compact, expand, sameMatches, parseTyped, toTyped, fetchFTCScout, fromFtcEventsJson } from './schedule.js';
import { config, fields, summarize, fmtMetric, matchOrder, toCSV } from './records.js';
import { resetDevice } from './reset.js';
import { zoneGrid, zoneCounts, zoneText } from './zones.js';

let root, body, tab, records = [], sched = {}, teams = {}, meta, scanLog = [], activePanel, coach = false, lastSync;
let sortBy = config.defaultSort, sortDir = -1, search = '';

const HUB_TABS = [['scan', 'Scan'], ['cover', 'Coverage'], ['teams', 'Teams'], ['sched', 'Schedule'], ['data', 'Data']];
const COACH_TABS = [['teams', 'Teams'], ['cover', 'Matches'], ['sync', 'Get data']];
const tabKey = () => (coach ? 'coachTab' : 'hubTab');

export async function mountHub(el, opts = {}) {
  root = el;
  coach = !!opts.coach;
  await reload();
  meta = (await db.getKV('hub')) || { season: config.season, code: '' };
  const TABS = coach ? COACH_TABS : HUB_TABS;
  tab = await db.getKV(tabKey());
  if (!TABS.some(([id]) => id === tab)) tab = coach && !records.length ? 'sync' : TABS[0][0];
  const dual = !coach && await db.getKV('dual');
  body = h('div', { class: 'page' });
  const nav = h('nav', { class: 'tabs' }, TABS.map(([id, label]) =>
    h('button', { class: 'tab' + (tab === id ? ' on' : ''), 'data-tab': id, onclick: () => show(id) }, label)));
  clear(root).append(h('header', { class: 'hub-head' + (coach ? ' coach' : '') },
    h('div', { class: 'big-title' }, coach ? 'Coach' : 'Hub'),
    h('div', { class: 'sub', id: 'hub-sub' }),
    dual ? h('button', { class: 'btn small switch', onclick: () => (location.hash = '#scout') }, 'Scout ▶') : null,
    homeButton()), nav, body);
  show(tab);
}

// Called when leaving the hub screen: make sure the camera is off.
export function unmountHub() {
  if (activePanel) { activePanel.stop(); activePanel = null; }
}

async function reload() {
  records = await db.allRecords();
  sched = { Q: await db.getKV('sched:Q'), P: await db.getKV('sched:P') };
  teams = (await db.getKV('teams')) || {};
  if (coach) lastSync = await db.getKV('coachSync');
}

function subtitle() {
  const s = document.getElementById('hub-sub');
  if (s) s.textContent = `${(sched.Q || sched.P || {}).ev || meta.code || 'no event'} · ${records.length} records` +
    (coach ? (lastSync ? ` · from hub ${fmtTime(lastSync.exported || lastSync.at)}` : ' · not synced') : '');
}

function show(id) {
  if (activePanel) { activePanel.stop(); activePanel = null; }
  tab = id; db.setKV(tabKey(), id);
  root.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === id));
  clear(body);
  body.classList.toggle('wide', id === 'teams');   // the Teams table may use a big screen's full width
  subtitle();
  ({ scan, cover, teams: teamsTab, sched: schedTab, data, sync })[id]();
}

// ---- scan ----------------------------------------------------------------------
function scan() {
  const log = h('div', { class: 'list log' });
  const drawLog = () => clear(log).append(...scanLog.slice(0, 30).map(l => h('div', { class: 'list-row ' + l.cls }, l.text)));
  activePanel = scanPanel(async (kind, data) => {
    let obj;
    try { obj = JSON.parse(data); } catch (e) { throw new Error('Could not read that code’s data'); }
    if (kind === 'S') { const s = await saveSchedule(expand(obj)); return `Schedule ${s.ev} version ${s.v}`; }
    const list = Array.isArray(obj) ? obj : [obj];
    const counts = { new: 0, updated: 0, same: 0 };
    for (const r of list) {
      const res = await db.mergeRecord(r);
      counts[res]++;
      scanLog.unshift({ cls: res, text: `${r.m} · ${SLOT_NAMES[r.s] || r.s} · Team ${r.t} · ${r.sc || r.dev} — ${res === 'same' ? 'already had it' : res}` });
    }
    await reload(); drawLog(); subtitle();
    const msg = list.length === 1 ? scanLog[0].text : `${counts.new} new, ${counts.updated} updated, ${counts.same} already had`;
    toast(msg, 'ok');
    if (navigator.vibrate) navigator.vibrate(80);
    return msg;
  });
  drawLog();
  body.append(h('p', { class: 'muted' }, 'Scan record codes from scout devices. Scanning the same code twice is harmless; an edited record replaces the older copy.'),
    activePanel, h('h3', {}, 'Recent scans'), log);
}

// ---- coverage -----------------------------------------------------------------
function cover() {
  const have = new Map(); // "Q12|B1" -> records
  for (const r of records) {
    const k = r.m + '|' + r.s;
    if (!have.has(k)) have.set(k, []);
    have.get(k).push(r);
  }
  let any = false;
  for (const lvl of ['Q', 'P']) {
    const s = sched[lvl];
    if (!s) continue;
    any = true;
    let got = 0;
    const rows = s.matches.map(m => h('tr', {}, h('th', {}, m.label), SLOTS.map((slot, si) => {
      const rs = have.get(m.k + '|' + slot) || [];
      if (rs.length) got++;
      const wrongTeam = rs.some(r => r.t !== m.t[si]);
      return h('td', {
        class: (rs.length ? 'have' : 'miss') + (wrongTeam ? ' warn' : ''),
        title: wrongTeam ? 'Team number differs from schedule' : '',
        onclick: rs.length ? () => recordSheet(rs) : null,
      }, m.t[si] || '–', rs.length > 1 ? h('sup', {}, '×' + rs.length) : null);
    })));
    body.append(h('h3', {}, `${lvl === 'Q' ? 'Qualification' : 'Playoff'} · ${got} / ${s.matches.length * 4} slots scouted`),
      h('div', { class: 'scroll-x' }, h('table', { class: 'grid' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Match'), SLOTS.map(s => h('th', { class: s[0] === 'R' ? 'red' : 'blue' }, SLOT_NAMES[s])))),
        h('tbody', {}, rows))));
  }
  const known = new Set(['Q', 'P'].flatMap(l => (sched[l] ? sched[l].matches.map(m => m.k) : [])));
  const extra = records.filter(r => !known.has(r.m));
  if (extra.length) body.append(h('h3', {}, `Records not in the schedule (${extra.length})`),
    h('div', { class: 'list' }, extra.map(r => h('div', { class: 'list-row', onclick: () => recordSheet([r]) }, `${r.ev} ${r.m} · ${SLOT_NAMES[r.s]} · Team ${r.t}`))));
  if (!any && !extra.length) body.append(h('p', { class: 'muted' }, coach
    ? 'No schedule yet. Get the hub’s data on the Get data tab.'
    : 'Load a schedule (Schedule tab) to see coverage.'));
}

function recordSheet(rs) {
  modal(`${rs[0].m} · ${SLOT_NAMES[rs[0].s]}`, h('div', {}, rs.map(r => h('div', { class: 'card' },
    h('b', {}, `Team ${r.t}`), h('div', { class: 'muted' }, `${r.sc || '?'} · device ${r.dev} · ${fmtTime(r.u)}`),
    h('table', { class: 'kv' }, fields.filter(f => r.d[f.id] !== undefined).map(f =>
      h('tr', {}, h('th', {}, f.label), h('td', {}, fieldText(f, r.d[f.id])))))))));
}

const fieldText = (f, v) => f.type === 'zones' ? zoneText(f, v) : f.type === 'choice' ? (f.options[v - 1] ?? '') : f.type === 'toggle' ? (v ? 'yes' : 'no') : (v ?? '');

// ---- teams / rankings ---------------------------------------------------------
// Metric columns come in runs of the same `group` (AUTO, TELEOP, ...); the table gets a
// coloured header row naming each run, and a divider before each run's first column.
const groupRuns = () => config.metrics.reduce((runs, m) => {
  const last = runs[runs.length - 1];
  if (last && last.g === m.group) last.n++; else runs.push({ g: m.group, n: 1 });
  return runs;
}, []);
const firstOfGroup = m => config.metrics.find(x => x.group === m.group) === m;
const gClass = (m, extra = '') => `g-${m.group}${firstOfGroup(m) ? ' gs' : ''}${extra}`;
const groupRow = lead => h('tr', { class: 'grp' }, h('th', { class: 'stick' }), lead > 1 ? h('th', { colspan: lead - 1 }) : null,
  groupRuns().map(r => h('th', { colspan: r.n, class: `g-${r.g} gs` }, config.groups[r.g] || '')));
const metricKey = () => ['Per-match averages unless marked %', ...config.metrics.filter(m => m.key).map(m => m.key)].join(' · ');
// One match's value in a metric column: true = ✓, false/null = blank.
const oneValue = v => v === true ? '✓' : v === false || v == null ? '' : v;

function teamsTab() {
  const out = h('div', {});
  const draw = () => {
    let rows = summarize(records);
    const q = search.trim().toLowerCase();
    if (q) rows = rows.filter(r => String(r.team).includes(q) || (teams[r.team] || '').toLowerCase().includes(q) ||
      r.records.some(x => (x.d.nt || '').toLowerCase().includes(q)));
    const val = r => (sortBy === 'team' ? r.team : sortBy === 'n' ? r.n : r.m[sortBy] ?? -Infinity);
    rows.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * sortDir);
    const th = (id, label, cls = '') => h('th', { class: `sort ${cls}` + (sortBy === id ? ' on' : ''), onclick: () => {
      sortDir = sortBy === id ? -sortDir : -1; sortBy = id; draw();
    } }, label, sortBy === id ? (sortDir < 0 ? ' ▼' : ' ▲') : '');
    const x = out.querySelector('.scroll-x')?.scrollLeft || 0;   // keep the sideways scroll across a re-sort
    clear(out).append(rows.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'rank grouped' },
      h('thead', {}, groupRow(2),
        h('tr', {}, th('team', 'Team', 'stick'), th('n', 'Mt'), config.metrics.map(m => th(m.id, m.label, gClass(m))))),
      h('tbody', {}, rows.map(r => h('tr', { onclick: () => teamSheet(r) },
        h('td', { class: 'stick' }, h('b', {}, r.team), teams[r.team] ? h('div', { class: 'tname' }, teams[r.team]) : null),
        h('td', {}, r.n), config.metrics.map(m => h('td', { class: firstOfGroup(m) ? 'gs' : null }, fmtMetric(m, r.m[m.id])))))))) :
      h('p', { class: 'muted' }, records.length ? 'No match for that search.'
        : coach ? 'No records yet. Get the hub’s data on the Get data tab.' : 'No records yet. Scan some on the Scan tab.'));
    const sx = out.querySelector('.scroll-x'); if (sx) sx.scrollLeft = x;
  };
  body.append(h('input', { type: 'search', class: 'search', placeholder: 'Search team number, name or notes', value: search,
    oninput: e => { search = e.target.value; draw(); } }), out,
    h('p', { class: 'muted small' }, `${metricKey()}. Tap a column to sort, a team for its matches.`));
  draw();
}

function teamSheet(r) {
  // Averages as tiles, one coloured block per group, then the same columns match by match.
  modal(`Team ${r.team}${teams[r.team] ? ' · ' + teams[r.team] : ''} · ${r.n} match${r.n === 1 ? '' : 'es'}`, h('div', {},
    groupRuns().map(g => h('div', { class: `stat-group g-${g.g}` }, h('div', { class: 'stat-title' }, config.groups[g.g] || ''),
      h('div', { class: 'stats' }, config.metrics.filter(m => m.group === g.g).map(m =>
        h('div', { class: 'stat' }, h('div', { class: 'stat-v' }, fmtMetric(m, r.m[m.id])), h('div', { class: 'muted' }, m.full || m.label)))))),
    heatMaps(r),
    h('div', { class: 'scroll-x' }, h('table', { class: 'rank small grouped' },
      h('thead', {}, groupRow(1), h('tr', {}, h('th', { class: 'stick' }, 'Match'), config.metrics.map(m => h('th', { class: gClass(m) }, m.label)))),
      h('tbody', {}, r.records.map(x => h('tr', {}, h('td', { class: 'stick' }, x.m),
        config.metrics.map(m => h('td', { class: firstOfGroup(m) ? 'gs' : null }, m.one ? m.one(x.d || {}) : oneValue(m.fn(x.d || {}))))))))),
    h('p', { class: 'muted small' }, metricKey().replace('Per-match averages unless marked %', 'Top: per-match averages unless marked %; table: ✓ = yes')),
    h('h3', {}, 'Notes'),
    h('div', { class: 'list notes-list' }, r.records.filter(x => x.d.nt).map(x => h('div', { class: 'list-row' }, h('b', {}, x.m + ' '), x.d.nt)))), { wide: true });
}

// Heat maps from `zones` fields, added up over the team's matches (config.heatmaps;
// without it, one map per zones field).
function heatMaps(r) {
  const byId = Object.fromEntries(fields.map(f => [f.id, f]));
  const tintOf = f => config.sections.find(s => s.id === f.section)?.tint || 'perf';
  const maps = config.heatmaps || fields.filter(f => f.type === 'zones').map(f => ({ label: f.label, group: tintOf(f), fields: [f.id], unit: 'tap' }));
  if (!maps.length) return null;
  const g = maps.every(m => m.group === maps[0].group) ? maps[0].group : 'perf';
  return h('div', { class: `stat-group g-${g}` }, h('div', { class: 'stat-title' }, 'FIELD MAPS'),
    h('div', { class: 'zone-maps' }, maps.map(m => {
      const fs = m.fields.map(id => byId[id]).filter(Boolean);
      if (!fs.length) return null;
      const vals = r.records.flatMap(x => fs.map(f => (x.d || {})[f.id]));
      const n = zoneCounts(fs[0], vals);
      const taps = n.reduce((a, b) => a + b, 0);
      const used = r.records.filter(x => fs.some(f => (x.d || {})[f.id])).length;
      return h('div', { class: `zone-panel g-${m.group}` + (m.lead ? ' lead' : '') }, h('b', {}, m.label), zoneGrid(fs[0], n),
        h('div', { class: 'muted small center' }, `${taps} ${m.unit || 'tap'}${taps === 1 ? '' : 's'} in ${used} of ${r.n} matches`));
    })));
}

// ---- schedule -------------------------------------------------------------------
async function saveSchedule(s) {
  const old = sched[s.lvl];
  if (old && old.ev === s.ev && sameMatches(old, s)) { toast(`${s.lvl === 'Q' ? 'Quals' : 'Playoffs'} unchanged (v${old.v})`); return old; }
  s.v = Math.max(s.v || 0, old && old.ev === s.ev ? old.v + 1 : 1);
  sched[s.lvl] = s;
  await db.setKV('sched:' + s.lvl, s);
  toast(`${s.lvl === 'Q' ? 'Quals' : 'Playoffs'} saved as version ${s.v} (${s.matches.length} matches). Reissue the QR to scouts.`, 'ok');
  subtitle();
  return s;
}

async function saveImported(res) {
  if (res.teams && Object.keys(res.teams).length) { teams = { ...teams, ...res.teams }; await db.setKV('teams', teams); }
  if (res.name) { meta.name = res.name; await db.setKV('hub', meta); }
  const got = [];
  for (const l of ['Q', 'P']) if (res[l]) { await saveSchedule(res[l]); got.push(`${res[l].matches.length} ${l === 'Q' ? 'quals' : 'playoff'}`); }
  return got;
}

function schedQR(s) {
  const box = h('div', { class: 'qr-box' });
  const stop = showFrames(box, makeFrames('S', asciiJSON(compact(s))), qrSize());
  modal(`${s.ev} ${s.lvl === 'Q' ? 'quals' : 'playoffs'} · v${s.v}`,
    h('div', {}, h('p', { class: 'muted center' }, `${s.matches.length} matches. Scouts: Schedule → Start camera.`), box), { onClose: stop });
}

function schedTab() {
  const season = h('input', { type: 'number', value: meta.season, class: 'num-in' });
  const code = h('input', { type: 'text', value: meta.code, placeholder: 'e.g. USTXHOQ1', class: 'code-in' });
  const status = h('div', { class: 'muted' });
  const dl = h('button', { class: 'btn primary', onclick: async () => {
    meta.season = +season.value; meta.code = code.value.trim().toUpperCase(); await db.setKV('hub', meta);
    if (!meta.code) { toast('Enter an event code', 'err'); return; }
    status.textContent = 'Downloading…'; dl.disabled = true;
    try {
      const res = await fetchFTCScout(meta.season, meta.code);
      const got = await saveImported(res);
      status.textContent = got.length ? `${res.name}: ${got.join(', ')}.` : `${res.name}: no schedule published yet (${Object.keys(res.teams).length} teams listed).`;
      redraw();
    } catch (e) { status.textContent = 'Download failed: ' + e.message + ' (needs internet; do this before the event)'; }
    dl.disabled = false;
  } }, 'Download from FTCScout');

  const lvl = h('select', {}, h('option', { value: 'Q' }, 'Qualification'), h('option', { value: 'P' }, 'Playoff'));
  const ta = h('textarea', { rows: 8, class: 'mono', placeholder: '1 14523 9876 5432 1111\n2 …\n\nOne match per line: red1 red2 blue1 blue2 (match number or label first is optional). Add * after a surrogate.' });
  const typedSave = h('button', { class: 'btn primary', onclick: async () => {
    const ev = (code.value.trim() || meta.code || (sched.Q || {}).ev || 'EVENT').toUpperCase();
    const { schedule, errors } = parseTyped(ta.value, ev, lvl.value);
    if (errors.length) { toast(errors.slice(0, 3).join('; '), 'err'); return; }
    if (!schedule.matches.length) { toast('No matches entered', 'err'); return; }
    await saveSchedule(schedule); redraw();
  } }, 'Save typed schedule');
  const fileBtn = h('button', { class: 'btn', onclick: async () => {
    const f = await pickFile('.json,application/json');
    if (!f) return;
    try {
      const got = await saveImported(fromFtcEventsJson(JSON.parse(await f.text()), code.value.trim() || meta.code));
      status.textContent = got.length ? `Imported ${got.join(', ')} from ${f.name}.` : 'No matches found in that file.';
      redraw();
    } catch (e) { toast('Import failed: ' + e.message, 'err'); }
  } }, 'Import FTC API JSON file');

  const current = h('div', {});
  const redraw = () => clear(current).append(...['Q', 'P'].map(l => {
    const s = sched[l];
    if (!s) return h('div', { class: 'card muted' }, `${l === 'Q' ? 'Qualification' : 'Playoff'} schedule: not loaded`);
    return h('div', { class: 'card row wrap' },
      h('div', { class: 'grow' }, h('b', {}, `${l === 'Q' ? 'Qualification' : 'Playoff'} · ${s.ev}`), h('div', { class: 'muted' }, `version ${s.v} · ${s.matches.length} matches`)),
      h('button', { class: 'btn primary', onclick: () => schedQR(s) }, 'Show QR'),
      h('button', { class: 'btn', onclick: () => { lvl.value = l; ta.value = toTyped(s); ta.scrollIntoView({ behavior: 'smooth' }); } }, 'Edit'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!confirm(`Delete the ${l === 'Q' ? 'qualification' : 'playoff'} schedule?`)) return;
        sched[l] = null; await db.delKV('sched:' + l); redraw();
      } }, 'Delete'));
  }));
  redraw();

  body.append(h('h3', {}, 'Current schedules'), current,
    h('section', { class: 'card' }, h('h3', {}, 'Download (needs internet)'),
      h('div', { class: 'row wrap' }, h('label', { class: 'inline' }, 'Season ', season), h('label', { class: 'inline' }, 'Event ', code), dl),
      status,
      h('p', { class: 'muted small' }, 'Uses the public FTCScout API (no key). Season is the kickoff year: BIOBUZZ = 2026. Quals appear once the event publishes them; download again for playoffs. A changed schedule gets a new version number.')),
    h('section', { class: 'card' }, h('h3', {}, 'Type or paste'), h('label', { class: 'inline' }, 'Level ', lvl), ta,
      h('div', { class: 'row wrap' }, typedSave, fileBtn)));
}

// ---- data -------------------------------------------------------------------------
function data() {
  const persisted = h('span', {}, '…');
  db.persist().then(p => (persisted.textContent = p ? 'yes' : 'not granted — back up often'));
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  body.append(
    h('section', { class: 'card' },
      h('div', {}, `${records.length} records · ${new Set(records.map(r => r.t)).size} teams · from ${new Set(records.map(r => r.dev)).size} devices`),
      h('div', { class: 'muted' }, 'Storage protected from eviction: ', persisted),
      h('p', { class: 'muted small' }, 'iPads can clear web-app data after a while without use. Download a backup after each session and keep it on another device.')),
    coachCard(),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: () => download(`g-scout-backup-${stamp()}.json`,
        JSON.stringify(snapshot({ sched, teams, records }))) }, 'Download backup (JSON)'),
      h('button', { class: 'btn', onclick: () => download(`g-scout-${stamp()}.csv`, '﻿' + toCSV(records), 'text/csv') }, 'Download CSV'),
      h('button', { class: 'btn', onclick: async () => {
        const f = await pickFile('.json,application/json');
        if (!f) return;
        try {
          const b = JSON.parse(await f.text());
          const c = { new: 0, updated: 0, same: 0 };
          for (const r of b.records || []) c[await db.mergeRecord(r)]++;
          if (b.teams) await db.setKV('teams', { ...teams, ...b.teams });
          for (const l of ['Q', 'P']) {
            const s = b.sched && b.sched[l];
            if (s && (!sched[l] || sched[l].ev !== s.ev || sched[l].v < s.v)) await db.setKV('sched:' + l, s);
          }
          await reload(); show('data');
          toast(`Backup merged: ${c.new} new, ${c.updated} updated, ${c.same} unchanged`, 'ok');
        } catch (e) { toast('Import failed: ' + e.message, 'err'); }
      } }, 'Merge a backup file')),
    h('section', { class: 'card' }, h('h3', {}, 'Danger zone'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!confirm(`Delete all ${records.length} records on this hub? Download a backup first.`)) return;
        if (!confirm('Really delete them? This cannot be undone.')) return;
        await db.clearRecords(); await reload(); show('data');
      } }, 'Delete all records'), ' ',
      h('button', { class: 'btn danger', onclick: () => { if (activePanel) activePanel.stop(); resetDevice(); } }, 'Reset this device'),
      h('p', { class: 'muted small' }, 'Reset also erases schedules, team names and settings, and returns to the home screen.')));
}

// ---- hub → coach ------------------------------------------------------------------
function coachCard() {
  const card = h('section', { class: 'card' });
  db.getKV('coachSend').then(last => {
    const fresh = last ? records.filter(r => arrived(r) > last.at).length : 0;
    card.append(h('h3', {}, 'Send to coach'),
      h('p', { class: 'muted small' }, 'Shows this hub’s data as QR codes for a Coach device to scan on its Get data tab. ',
        h('b', {}, 'Full'), ' sends everything and replaces the coach’s copy. ',
        h('b', {}, 'Updates only'), ' sends just the records scanned since the last send, which takes seconds instead of a minute. ' +
        'Use Full the first time, for a coach that missed a send, or after records were deleted here.'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary', onclick: () => coachQR(false) }, `Full (${records.length} records)`),
        h('button', { class: 'btn primary', disabled: !last, onclick: () => coachQR(true) },
          last ? `Updates only (${fresh} record${fresh === 1 ? '' : 's'})` : 'Updates only')),
      h('p', { class: 'muted small' }, last ? `Last sent ${fmtTime(last.at)}.` : 'Nothing sent yet: send Full first.'));
  });
  return card;
}

async function coachQR(updatesOnly) {
  const last = await db.getKV('coachSend');
  const snap = updatesOnly && last ? updateSnapshot({ sched, teams, records }, last) : snapshot({ sched, teams, records });
  await db.setKV('coachSend', { at: snap.exported, key: extrasKey(sched, teams) });
  const frames = makeFrames('C', await encodeBulk(snap));
  const box = h('div', { class: 'qr-box' });
  const stop = showFrames(box, frames, qrSize(), 1000);
  const what = snap.kind === 'update'
    ? `Updates · ${snap.records.length} record${snap.records.length === 1 ? '' : 's'}${snap.sched ? ' + schedule' : ''}`
    : `Full · ${records.length} records`;
  modal(`Send to coach · ${what}`, h('div', {},
    h('p', { class: 'muted center' }, `${frames.length} code${frames.length === 1 ? '' : 's'}. Coach: Get data → Start camera. ` +
      (frames.length > 1 ? 'Keep it pointed here until every part is in; it takes about ' + Math.ceil(frames.length * 1.2) + ' s per round.' : '')),
    box), { onClose: () => { stop(); if (tab === 'data') show('data'); } });
}

// ---- coach: get data ----------------------------------------------------------------
function sync() {
  const info = h('div', {});
  const drawInfo = () => clear(info).append(lastSync
    ? h('div', {}, h('b', {}, `${records.length} records`), ` from the hub, as of ${fmtTime(lastSync.exported || lastSync.at)}`,
      h('div', { class: 'muted small' }, `Received ${fmtTime(lastSync.at)}`))
    : h('div', { class: 'muted' }, 'Nothing received from the hub yet.'));
  const done = async res => {
    await reload(); drawInfo(); subtitle();
    const msg = typeof res === 'object'
      ? `Updated: ${res.n} new or changed record${res.n === 1 ? '' : 's'}, ${res.total} in all`
      : `Updated: ${res} records from the hub`;
    toast(msg, 'ok');
    if (navigator.vibrate) navigator.vibrate(80);
    return msg;
  };
  activePanel = scanPanel(async (kind, data) => {
    if (kind === 'S') throw new Error('That is a schedule code. On the hub, open Data → Send to coach.');
    if (kind !== 'C') throw new Error('That is a scout’s code. On the hub, open Data → Send to coach.');
    const n = await applyBulk(await decodeBulk(data));
    return n == null ? 'Cancelled, nothing changed' : done(n);
  });
  drawInfo();
  body.append(h('section', { class: 'card' }, info),
    h('p', { class: 'muted' }, 'On the hub, open Data → Send to coach, then scan its codes here. A Full send replaces this device’s data with the hub’s; Updates only adds what the hub has scanned since its last send.'),
    activePanel,
    h('section', { class: 'card' }, h('h3', {}, 'Other ways'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn', onclick: async () => {
          const f = await pickFile('.json,application/json');
          if (!f) return;
          try {
            const n = await applyBulk(JSON.parse(await f.text()));
            if (n != null) await done(n);
          } catch (e) { toast('Load failed: ' + e.message, 'err'); }
        } }, 'Load a hub backup file'),
        h('button', { class: 'btn', onclick: () => download(`g-scout-coach-${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + toCSV(records), 'text/csv') }, 'Download CSV'))),
    h('section', { class: 'card' }, h('h3', {}, 'Danger zone'),
      h('button', { class: 'btn danger', onclick: () => { if (activePanel) activePanel.stop(); resetDevice(); } }, 'Reset this device'),
      h('p', { class: 'muted small' }, 'Erases this device’s copy and settings and returns to the home screen. The hub is not affected.')));
}
