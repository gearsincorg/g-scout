// Entry point: home screen (pick mode), routing, offline service worker.
//
// Roles: Scout, Hub, Hub + Scout ("dual"), or Coach. A dual device is a hub whose
// operator also scouts one slot: its scout records go straight into the hub
// database, and a button in each screen switches to the other. A coach device is
// a read-only copy of the hub's analytics, refreshed on demand from the hub by QR.

import { h, clear, toast } from './ui.js';
import * as db from './db.js';
import { mountScout, hasUnsavedChanges } from './scout.js';
import { mountHub, unmountHub } from './hub.js';
import { config } from './records.js';

const app = document.getElementById('app');
let firstRoute = true;

async function choose(role) {
  await db.setKV('dual', role === 'dual');
  location.hash = role === 'hub' || role === 'coach' ? '#' + role : '#scout';
}

async function route() {
  unmountHub(); // stop the hub camera if we're leaving the hub
  document.querySelectorAll('.modal').forEach(m => m.remove());
  let mode = location.hash.slice(1);
  if (!mode) {
    // Only a fresh launch reopens the remembered mode. Going Back to the bare
    // address means "home". replaceState records the mode without adding a
    // history entry, so Back from it leaves the app as usual.
    mode = firstRoute ? ((await db.getKV('mode')) || 'home') : 'home';
    if (mode !== 'home') history.replaceState(null, '', '#' + mode);
  }
  firstRoute = false;
  if (mode === 'scout') { await db.setKV('mode', 'scout'); return mountScout(app); }
  if (mode === 'hub') { await db.setKV('mode', 'hub'); return mountHub(app); }
  if (mode === 'coach') { await db.setKV('mode', 'coach'); return mountHub(app, { coach: true }); }
  await db.setKV('mode', 'home');
  clear(app).append(h('div', { class: 'page home' },
    h('h1', {}, 'G-SCOUT'),
    h('p', { class: 'muted' }, `${config.game} · works offline · data moves by QR code`),
    h('div', { class: 'home-grid' },
      h('button', { class: 'btn big home-btn', onclick: () => choose('scout') }, h('b', {}, 'Scout'), h('small', {}, 'Watch one robot per match and fill in the form')),
      h('button', { class: 'btn big home-btn', onclick: () => choose('hub') }, h('b', {}, 'Hub'), h('small', {}, 'Scan scouts’ codes, manage the schedule, see rankings')),
      h('button', { class: 'btn big home-btn wide-cell', onclick: () => choose('dual') }, h('b', {}, 'Hub + Scout'),
        h('small', {}, 'The hub device, whose operator also scouts one slot. Switch screens with one tap; your own matches save straight into the hub.')),
      h('button', { class: 'btn big home-btn wide-cell', onclick: () => choose('coach') }, h('b', {}, 'Coach'),
        h('small', {}, 'A read-only copy of the hub’s rankings and match data for reviewing. Get the latest from the hub by QR whenever you want.'))),
    h('p', { class: 'muted small' }, 'This device remembers the mode you pick. Install it to the home screen so it opens without a network.')));
}

window.addEventListener('hashchange', route);
route();
db.persist();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // An update installs in the background while the old version is on screen. When it takes
  // over, reload once so it shows now rather than on the next launch, unless that would lose
  // work: unsaved match changes, an open dialog, or the camera scanning (multi-part codes).
  const hadController = !!navigator.serviceWorker.controller;   // none on the very first install
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    const busy = hasUnsavedChanges() || document.querySelector('.modal')
      || [...document.querySelectorAll('video')].some(v => v.srcObject);
    if (busy) { toast('App updated. The new version loads next time it opens.'); return; }
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Service worker failed', e));
}
