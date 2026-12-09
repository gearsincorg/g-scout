// Hub → coach bulk transfer: everything the hub holds (records, schedules, team
// names) as one QR message of kind 'C'. The data is deflated and base64'd where
// the browser can (payload starts with 'Z'), which cuts the number of QR parts to
// about a third; otherwise it goes as plain JSON (payload starts with 'J').
//
// Two kinds of send:
//   Full     everything; the coach's records, schedules and team names are replaced.
//   Updates  only records the hub took in since its last send to a coach (`since`), plus
//            the schedules / team names if they changed. The coach merges them, and refuses
//            an update that starts after the data it has (it missed a send): Full fixes that.
// A record's arrival time on the hub is `h` (db.mergeRecord), or `u` for older records.

import * as db from './db.js';
import { asciiJSON } from './qr.js';
import { config } from './records.js';

export const snapshot = ({ sched, teams, records }) =>
  ({ app: 'g-scout', kind: 'backup', exported: Date.now(), config: config.id, sched, teams, records });

// Short fingerprint of the schedules and team names, to tell whether an update needs them.
export function extrasKey(sched, teams) {
  const s = JSON.stringify({ sched, teams });
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) | 0;
  return s.length + ':' + x;
}

export const arrived = r => r.h || r.u || 0;

// last = what the hub stored at its last send: { at, key }.
export function updateSnapshot({ sched, teams, records }, last) {
  const out = { app: 'g-scout', kind: 'update', exported: Date.now(), since: last.at, config: config.id,
    records: records.filter(r => arrived(r) > last.at) };
  if (extrasKey(sched, teams) !== last.key) Object.assign(out, { sched, teams });
  return out;
}

const canZip = () => typeof CompressionStream === 'function';
const pipe = (bytes, stream) => new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();

export async function encodeBulk(obj) {
  const json = asciiJSON(obj);
  if (!canZip()) return 'J' + json;
  const z = new Uint8Array(await pipe(new TextEncoder().encode(json), new CompressionStream('deflate-raw')));
  let bin = '';
  for (let i = 0; i < z.length; i += 0x8000) bin += String.fromCharCode(...z.subarray(i, i + 0x8000));
  return 'Z' + btoa(bin);
}

export async function decodeBulk(text) {
  if (text[0] === 'J') return JSON.parse(text.slice(1));
  if (text[0] !== 'Z') throw new Error('Not a hub data code');
  if (typeof DecompressionStream !== 'function')
    throw new Error('This browser is too old to unpack hub data. Update it, or load a backup file from the hub instead.');
  const bin = atob(text.slice(1));
  const z = Uint8Array.from(bin, c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(await pipe(z, new DecompressionStream('deflate-raw'))));
}

// Replace this device's data with a hub snapshot (or a hub backup file, which has
// the same shape). Asks first if records here would be lost. Returns the number of
// records now on the device, or null if the user cancelled.
export async function applyBulk(b) {
  if (!b || !Array.isArray(b.records)) throw new Error('That is not hub data');
  if (b.config && b.config !== config.id) throw new Error(`That data is for ${b.config}, but this app is set up for ${config.id}`);
  if (b.kind === 'update') return applyUpdate(b);
  const ids = new Set(b.records.map(r => r.id));
  const lost = (await db.allRecords()).filter(r => !ids.has(r.id)).length;
  if (lost && !confirm(`${lost} record${lost === 1 ? '' : 's'} on this device ${lost === 1 ? 'is' : 'are'} not in the hub's copy and will be removed. Replace this device's data with the hub's?`)) return null;
  await db.replaceRecords(b.records);
  for (const l of ['Q', 'P']) {
    const s = b.sched && b.sched[l];
    if (s) await db.setKV('sched:' + l, s); else await db.delKV('sched:' + l);
  }
  await db.setKV('teams', b.teams || {});
  await db.setKV('coachSync', { at: Date.now(), exported: b.exported || null, n: b.records.length });
  return b.records.length;
}

async function applyUpdate(b) {
  const last = await db.getKV('coachSync');
  if (!last || !last.exported || last.exported < b.since)
    throw new Error('This device missed an earlier send, so it can’t take updates only. On the hub, send Full.');
  let n = 0;
  for (const r of b.records) {
    const old = await db.getRecord(r.id);
    if (!old || old.u < r.u) { await db.putRecord(r); n++; }
  }
  if (b.sched) for (const l of ['Q', 'P']) {
    const s = b.sched[l];
    if (s) await db.setKV('sched:' + l, s); else await db.delKV('sched:' + l);
  }
  if (b.teams) await db.setKV('teams', b.teams);
  const total = (await db.allRecords()).length;
  await db.setKV('coachSync', { at: Date.now(), exported: b.exported, n: total });
  return { update: true, n, total };
}
