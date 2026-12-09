// Hub → coach bulk transfer: everything the hub holds (records, schedules, team
// names) as one QR message of kind 'C'. The data is deflated and base64'd where
// the browser can (payload starts with 'Z'), which cuts the number of QR parts to
// about a third; otherwise it goes as plain JSON (payload starts with 'J').
//
// The coach keeps an exact copy of the hub: applying a snapshot replaces the
// coach's records, schedules and team names rather than merging into them.

import * as db from './db.js';
import { asciiJSON } from './qr.js';
import { config } from './records.js';

export const snapshot = ({ sched, teams, records }) =>
  ({ app: 'g-scout', kind: 'backup', exported: Date.now(), config: config.id, sched, teams, records });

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
