/* Lor Health, phone edition.
 *
 * Everything is stored on this phone in IndexedDB. Nothing is sent over the
 * network: the only way data leaves is the locked file "Send to PC" makes.
 *
 * An entry: {id, type, date 'YYYY-MM-DD', time 'HH:MM', tz, data, rev,
 *            deleted, sent_rev, updated_at}
 * rev goes up on every edit or delete, so the PC can tell a newer version of
 * an entry it already has from one it has never seen.
 */
'use strict';

const APP_VERSION = '1.4.0';
const FILE_MAGIC = 'LHP1';
const ITERATIONS = 600000;
const TZ = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'America/Chicago';

const TYPE_LABEL = { meal: 'Meal', water: 'Water', symptom: 'Symptom', dose: 'Medication',
  reading: 'Reading', activity: 'Activity', sleep: 'Sleep', say: 'Spoken note',
  period: 'Period' };
// the same list as Reproductive health on the PC
const CYCLE_SYMPTOMS = ['Cramps', 'Headache', 'Bloating', 'Breast tenderness', 'Back pain',
  'Mood changes', 'Fatigue', 'Hot flashes', 'Night sweats'];
const FLOWS = [['spotting', 'Spotting'], ['light', 'Light'], ['medium', 'Medium'], ['heavy', 'Heavy']];
const SAY_MAX = 2000;
const READINGS = {
  weight: { label: 'Weight', units: ['lb', 'kg'] },
  bp: { label: 'Blood pressure', units: ['mmHg'] },
  pulse: { label: 'Pulse', units: ['bpm'] },
  glucose: { label: 'Blood sugar', units: ['mg/dL', 'mmol/L'] },
  temperature: { label: 'Temperature', units: ['°F', '°C'] },
  oxygen: { label: 'Oxygen level', units: ['%'] },
};
const ACTIVITIES = ['Walk', 'Run', 'Bike', 'Swim', 'Yoga', 'Strength', 'Stretching'];

// ---------------------------------------------------------------- storage
const DB = (() => {
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('lor-health', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        const s = db.createObjectStore('entries', { keyPath: 'id' });
        s.createIndex('date', 'date');
        db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function run(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const s = tx.objectStore(store);
      let out;
      Promise.resolve(fn(s)).then(v => { out = v; });
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return {
    put: e => run('entries', 'readwrite', s => s.put(e)),
    putMany: list => run('entries', 'readwrite', s => { list.forEach(e => s.put(e)); }),
    get: id => run('entries', 'readonly', s => req2p(s.get(id))),
    all: () => run('entries', 'readonly', s => req2p(s.getAll())),
    byDate: d => run('entries', 'readonly', s => req2p(s.index('date').getAll(d))),
    kvGet: k => run('kv', 'readonly', s => req2p(s.get(k))),
    kvSet: (k, v) => run('kv', 'readwrite', s => s.put(v, k)),
  };
})();

// ---------------------------------------------------------------- helpers
const $ = sel => document.querySelector(sel);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const nowTime = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const todayIso = () => isoDate(new Date());
const parseIso = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseIso(s); d.setDate(d.getDate() + n); return isoDate(d); };
const num = v => { const x = parseFloat(String(v).replace(',', '.')); return Number.isFinite(x) ? x : null; };
const fmt = (x, dp = 0) => x == null ? '' : Number(x).toLocaleString(undefined, { maximumFractionDigits: dp });
const newId = () => (crypto.randomUUID ? crypto.randomUUID() :
  ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c =>
    (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));
function time12(t) {
  if (!t) return '';
  let [h, m] = t.split(':').map(Number);
  const ap = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return `${h}:${pad(m)}${ap}`;
}
function mealForTime(t) {
  const [h, m] = t.split(':').map(Number);
  const x = h * 60 + m;
  if (x < 630) return 'breakfast';
  if (x < 900) return 'lunch';
  if (x < 1260) return 'dinner';
  return 'snack';
}

// ---------------------------------------------------------------- state
const state = {
  day: todayIso(),
  foods: null,          // [{code,name,kcal,basis,unit,servings,_words}]
  common: {},
  setup: null,          // from the PC
  pass: null,           // remembered passphrase, if the person chose to
  editing: null,        // entry being edited in the sheet
  undo: null,
};

// ---------------------------------------------------------------- foods
let foodsLoading = null;
function loadFoods() {
  if (state.foods) return Promise.resolve(state.foods);
  if (!foodsLoading) foodsLoading = buildFoods().finally(() => { foodsLoading = null; });
  return foodsLoading;
}
async function buildFoods() {
  const list = [];
  const seen = new Set();
  const setupFoods = (state.setup && state.setup.foods) || [];
  for (const f of setupFoods) {
    list.push({ code: f.code, name: f.brand ? `${f.name} (${f.brand})` : f.name, kcal: f.kcal,
      basis: f.basis || 100, unit: f.basis_unit || 'g', servings: f.servings || [], mine: true });
    seen.add(f.code);
  }
  try {
    const res = await fetch('foods.json');
    const data = await res.json();
    for (const [code, name, kcal, unit, servings] of data.foods) {
      if (seen.has(code)) continue;
      list.push({ code, name, kcal, basis: 100, unit: unit || 'g', servings: servings || [] });
    }
    state.common = data.common || {};
  } catch (e) {
    console.warn('food list not available', e);
  }
  for (const f of list) {
    f._lower = f.name.toLowerCase();
    f._words = f._lower.split(/[^a-z0-9']+/).filter(Boolean);
  }
  state.foods = list;
  return list;
}

function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 3 && w.endsWith('es') && /(ch|sh|x|ss|o)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function searchFoods(q, recent) {
  const foods = state.foods || [];
  q = q.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/[^a-z0-9']+/).filter(Boolean).map(stem);
  if (!tokens.length) return [];
  const common = state.common[q] || state.common[stem(q)] || [];
  const recentCodes = new Map(recent.map((c, i) => [c, i]));
  const scored = [];
  for (const f of foods) {
    let ok = true, firstPos = 99;
    for (const t of tokens) {
      const i = f._words.findIndex(w => w.startsWith(t));
      if (i < 0) { ok = false; break; }
      firstPos = Math.min(firstPos, i);
    }
    if (!ok) continue;
    let score = firstPos * 10 + f.name.length / 8;
    const ci = common.findIndex(p => f._lower.startsWith(p));
    if (ci >= 0) score -= 400 - ci * 10;
    if (recentCodes.has(f.code)) score -= 600 - recentCodes.get(f.code);
    if (f.mine) score -= 300;
    if (/\braw\b/.test(f._lower) && !q.includes('raw')) score += 3;
    scored.push([score, f]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  return scored.slice(0, 8).map(x => x[1]);
}

function itemGrams(item) {
  if (item.unit === 'g' || item.unit === 'mL') return item.quantity;
  if (item.unit === 'serving') return null;
  const s = (item.servings || []).find(x => x[0] === item.unit);
  return s ? item.quantity * s[1] : null;
}
function itemKcal(item) {
  if (item.kcal_per == null) return item.kcal != null && !item.code ? item.kcal * item.quantity : null;
  if (item.basis_unit === 'serving') {
    return item.unit === 'serving' ? item.kcal_per * item.quantity / (item.basis || 1) : null;
  }
  const g = itemGrams(item);
  return g == null ? null : item.kcal_per * g / (item.basis || 100);
}

// ---------------------------------------------------------------- crypto
const enc = new TextEncoder();
const dec = new TextDecoder();
async function keyFor(pass, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(obj, pass, kind) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = new Uint8Array(37);
  header.set(enc.encode(FILE_MAGIC), 0);
  header[4] = kind.charCodeAt(0);
  header.set(salt, 5);
  new DataView(header.buffer).setUint32(21, ITERATIONS, false);
  header.set(iv, 25);
  const key = await keyFor(pass, salt, ITERATIONS);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(37 + ct.length);
  out.set(header, 0);
  out.set(ct, 37);
  return out;
}
// Chrome on Android will only share some file types (pictures, PDFs, text…).
// The same locked bytes, written as base64 text between two marker lines, can
// be shared there. The PC reads both forms; the encryption is unchanged.
const ARMOR_BEGIN = '-----BEGIN LOR HEALTH FILE-----';
const ARMOR_END = '-----END LOR HEALTH FILE-----';
function armor(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const b64 = btoa(s).replace(/(.{76})/g, '$1\n').replace(/\n$/, '');
  return 'Lor Health phone file, locked with your passphrase.\n' +
    'Import it on the PC: Phone > Choose the file from the phone.\n\n' +
    `${ARMOR_BEGIN}\n${b64}\n${ARMOR_END}\n`;
}
async function unseal(bytes, pass, kind) {
  if (bytes.length < 53 || dec.decode(bytes.slice(0, 4)) !== FILE_MAGIC) {
    throw new Error('This is not a file from the health app.');
  }
  if (String.fromCharCode(bytes[4]) !== kind) {
    throw new Error(kind === 'S' ? 'This file was made by this phone, not by the PC.'
      : 'This file was made by the PC.');
  }
  const header = bytes.slice(0, 37);
  const salt = bytes.slice(5, 21);
  const iterations = new DataView(header.buffer).getUint32(21, false);
  const iv = bytes.slice(25, 37);
  if (iterations < 10000 || iterations > 5000000) throw new Error("This file's settings look damaged.");
  const key = await keyFor(pass, salt, iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: header }, key, bytes.slice(37));
  } catch (e) {
    throw new Error('Wrong passphrase, or the file was damaged on the way.');
  }
  return JSON.parse(dec.decode(plain));
}

// ---------------------------------------------------------------- entries
async function saveEntry(entry) {
  const now = new Date().toISOString();
  if (!entry.id) {
    Object.assign(entry, { id: newId(), rev: 1, deleted: false, sent_rev: 0, tz: TZ });
  } else {
    entry.rev = (entry.rev || 1) + 1;
  }
  entry.updated_at = now;
  await DB.put(entry);
  askPersist();
  return entry;
}

async function removeEntry(entry) {
  entry.deleted = true;
  await saveEntry(entry);
  state.undo = entry;
  toast(`${TYPE_LABEL[entry.type]} deleted`, async () => {
    entry.deleted = false;
    await saveEntry(entry);
    render();
  });
}

function describe(e) {
  const d = e.data || {};
  switch (e.type) {
    case 'meal': {
      const kcal = (d.items || []).reduce((a, i) => a + (itemKcal(i) || 0), 0);
      return { title: (d.meal || 'meal').replace(/^./, c => c.toUpperCase()),
        detail: (d.items || []).map(i => i.name).join(', '),
        kcal };
    }
    case 'water': return { title: 'Water', detail: `${fmt(d.ml)} mL` };
    case 'symptom': return { title: d.name, detail: [d.severity != null ? `Severity ${d.severity} of 10` : '', d.note].filter(Boolean).join(' · ') };
    case 'dose': return { title: d.name, detail: [d.status === 'skipped' ? 'Skipped' : 'Taken',
      d.amount ? `${fmt(d.amount, 2)} ${d.unit || ''}` : ''].filter(Boolean).join(' · ') };
    case 'reading': {
      const r = READINGS[d.kind] || { label: d.kind };
      const v = d.kind === 'bp' ? `${fmt(d.value)}/${fmt(d.value2)} mmHg` : `${fmt(d.value, 1)} ${d.unit || ''}`;
      return { title: r.label, detail: v };
    }
    case 'activity': return { title: d.activity, detail: [`${fmt(d.minutes)} min`, d.intensity].filter(Boolean).join(' · ') };
    case 'sleep': {
      const mins = sleepMinutes(e);
      return { title: 'Sleep', detail: `${time12(d.bed_time)} to ${time12(e.time)}` +
        (mins ? ` · ${Math.floor(mins / 60)} h ${mins % 60} min` : '') +
        (d.quality ? ` · quality ${d.quality} of 5` : '') };
    }
    case 'period': {
      const flow = (FLOWS.find(f => f[0] === d.flow) || [null, ''])[1];
      return { title: 'Period', detail: [flow ? `${flow} flow`.replace('Spotting flow', 'Spotting') : '',
        ...(d.symptoms || []), d.note].filter(Boolean).join(' · ') };
    }
    case 'say': {
      const s = (d.text || '').replace(/\s+/g, ' ').trim();
      return { title: 'Said', detail: s.length > 90 ? s.slice(0, 89) + '…' : s };
    }
  }
  return { title: e.type, detail: '' };
}
function sleepMinutes(e) {
  const d = e.data || {};
  if (!d.bed_date || !d.bed_time) return null;
  const a = new Date(`${d.bed_date}T${d.bed_time}`), b = new Date(`${e.date}T${e.time}`);
  const m = Math.round((b - a) / 60000);
  return m > 0 ? m : null;
}

// ---------------------------------------------------------------- render
async function render() {
  const d = state.day, t = todayIso();
  const names = { [t]: 'Today', [addDays(t, -1)]: 'Yesterday', [addDays(t, 1)]: 'Tomorrow' };
  const dt = parseIso(d);
  $('#dayName').textContent = names[d] || dt.toLocaleDateString(undefined, { weekday: 'long' });
  $('#dayDate').textContent = dt.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  $('#nextDay').disabled = d >= t;
  $('#dayPicker').value = d;

  const list = (await DB.byDate(d)).filter(e => !e.deleted).sort((a, b) => a.time.localeCompare(b.time));
  let kcal = 0, water = 0;
  const ul = $('#entries');
  ul.innerHTML = '';
  for (const e of list) {
    const info = describe(e);
    if (e.type === 'meal') kcal += info.kcal || 0;
    if (e.type === 'water') water += e.data.ml || 0;
    const li = document.createElement('li');
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.innerHTML = `<span class="time">${e.type === 'period' ? 'All day' : esc(time12(e.time))}</span>
      <span class="bar" style="background:var(--c-${esc(e.type)})"></span>
      <span class="what"><b>${esc(info.title)}</b><span>${esc(info.detail)}${
        info.kcal ? ` · ${fmt(info.kcal)} kcal` : ''}</span></span>
      ${e.sent_rev >= e.rev ? '<span class="sent" title="On the PC">✓ PC</span>' : ''}
      <span class="chev">›</span>`;
    li.addEventListener('click', () => openForm(e.type, e));
    ul.appendChild(li);
  }
  $('#tKcal').textContent = fmt(kcal);
  $('#tWater').textContent = fmt(water);
  $('#tCount').textContent = list.length;
  $('#emptyDay').hidden = list.length > 0;
  renderSyncBadge();
}

async function unsent() {
  return (await DB.all()).filter(e => (e.sent_rev || 0) < e.rev && !(e.deleted && !e.sent_rev));
}
async function renderSyncBadge() {
  const n = (await unsent()).length;
  const b = $('#unsentBadge');
  b.hidden = n === 0;
  b.textContent = n;
}

// entries made on this phone that have never gone to the PC: these can be
// deleted outright, several at a time, and nothing about them is ever sent
async function neverSent() {
  return (await DB.all()).filter(e => !e.deleted && !(e.sent_rev || 0))
    .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
}
function shortDate(iso) {
  const t = todayIso();
  if (iso === t) return 'Today';
  if (iso === addDays(t, -1)) return 'Yesterday';
  return parseIso(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
async function renderUnsent() {
  const list = await neverSent();
  const changes = (await unsent()).length - list.length;
  $('#unsentCard').hidden = !list.length && !changes;
  const ul = $('#unsentList');
  ul.innerHTML = '';
  for (const e of list) {
    const info = describe(e);
    const li = document.createElement('li');
    const at = e.type === 'period' ? 'all day' : time12(e.time);
    const named = `${info.title}, ${shortDate(e.date)} ${at}`;
    li.innerHTML = `<label><input type="checkbox" data-id="${esc(e.id)}" aria-label="${esc(named)}">
      <span class="bar" style="background:var(--c-${esc(e.type)})"></span>
      <span class="when">${esc(shortDate(e.date))}<br>${esc(at)}</span>
      <span class="what"><b>${esc(info.title)}</b><span>${esc(info.detail)}</span></span></label>`;
    ul.appendChild(li);
  }
  $('#unsentNote').textContent = (list.length
    ? `${list.length} ${list.length === 1 ? 'entry' : 'entries'} made here and not sent. ` +
      'Tick the ones you do not want and delete them; they will never go to the PC.'
    : '') + (changes > 0
    ? ` ${changes} ${changes === 1 ? 'change' : 'changes'} to entries already on the PC will go ` +
      'with the next send (change or delete those from the day they are on).' : '');
  $('#unsentAll').hidden = !list.length;
  $('#unsentDelete').hidden = !list.length;
  ul.onchange = updateUnsentTools;
  updateUnsentTools();
}
function unsentTicked() {
  return [...document.querySelectorAll('#unsentList input:checked')].map(b => b.dataset.id);
}
function updateUnsentTools() {
  const boxes = document.querySelectorAll('#unsentList input');
  const n = unsentTicked().length;
  $('#unsentDelete').disabled = n === 0;
  $('#unsentDelete').textContent = n ? `Delete selected (${n})` : 'Delete selected';
  $('#unsentAll').textContent = boxes.length && n === boxes.length ? 'Select none' : 'Select all';
}
function toggleUnsentAll() {
  const boxes = [...document.querySelectorAll('#unsentList input')];
  const on = !(boxes.length && boxes.every(b => b.checked));
  boxes.forEach(b => { b.checked = on; });
  updateUnsentTools();
}
async function deleteUnsent(ids, ask = true) {
  ids = ids || unsentTicked();
  if (!ids.length) return 0;
  const n = ids.length;
  if (ask && !confirm(`Delete ${n} ${n === 1 ? 'entry' : 'entries'}? ` +
      'They have not been sent to the PC, so they will be gone from this phone.')) return 0;
  const all = await DB.all();
  const gone = all.filter(e => ids.includes(e.id) && !e.deleted && !(e.sent_rev || 0));
  const now = new Date().toISOString();
  for (const e of gone) { e.deleted = true; e.rev = (e.rev || 1) + 1; e.updated_at = now; }
  await DB.putMany(gone);
  toast(`${gone.length} ${gone.length === 1 ? 'entry' : 'entries'} deleted`, async () => {
    const back = new Date().toISOString();
    for (const e of gone) { e.deleted = false; e.rev += 1; e.updated_at = back; }
    await DB.putMany(gone);
    renderSync();
    render();
  });
  renderSync();
  render();
  return gone.length;
}

async function renderSync() {
  renderUnsent();
  $('#appVersion').textContent = `Lor Health phone app, version ${APP_VERSION}`;
  const pending = await unsent();
  const last = await DB.kvGet('lastSent');
  $('#syncStatus').textContent = pending.length
    ? `${pending.length} ${pending.length === 1 ? 'entry has' : 'entries have'} not reached the PC yet.`
    : 'Everything on this phone has been sent to the PC.';
  if (last) $('#syncStatus').textContent += ` Last sent ${new Date(last).toLocaleString()}.`;
  const s = state.setup;
  if (s) {
    $('#setupStatus').textContent = `Loaded from the PC on ${new Date(s.made_at).toLocaleDateString()}: ` +
      `${s.meds.length} medication${s.meds.length === 1 ? '' : 's'} and ${s.foods.length} of your foods. ` +
      'Load a new file after you change medications on the PC.';
  }
  $('#passStatus').textContent = state.pass ? 'A passphrase is saved on this phone.' :
    'No passphrase saved. You will be asked for one when you send or load a file.';
  if (navigator.storage && navigator.storage.persisted) {
    const p = await navigator.storage.persisted();
    $('#storageStatus').textContent = p ? 'This phone has agreed to keep the app’s data permanently.' :
      (isStandalone() ? '' : 'Tip: install the app on your Home Screen so the phone keeps its data.');
  }
}

// ---------------------------------------------------------------- sheet & forms
function openSheet(title, html, onSave, saveLabel = 'Save') {
  $('#sheetTitle').textContent = title;
  $('#sheetBody').innerHTML = html;
  $('#sheetSave').textContent = saveLabel;
  $('#sheetSave').onclick = async () => {
    // clear an earlier message first; removing it afterwards would also
    // remove a new one, since showError reuses the same element
    const old = $('#sheetBody .error');
    if (old) old.remove();
    try {
      const ok = await onSave();
      if (ok !== false) closeSheet();
    } catch (e) {
      showError(e.message || String(e));
    }
  };
  $('#scrim').hidden = false;
  $('#sheet').hidden = false;
  $('#sheetBody').scrollTop = 0;
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#scrim').hidden = true;
  $('#sheetBody').innerHTML = '';
  state.editing = null;
  render();
}
function showError(msg) {
  let el = $('#sheetBody .error');
  if (!el) {
    el = document.createElement('p');
    el.className = 'error';
    el.setAttribute('role', 'alert');
    $('#sheetBody').prepend(el);
  }
  el.textContent = msg;
  $('#sheetBody').scrollTop = 0;
}

function whenFields(e) {
  return `<div class="row">
    <label>Date<input type="date" id="fDate" value="${esc(e ? e.date : state.day)}" max="${todayIso()}"></label>
    <label>Time<input type="time" id="fTime" value="${esc(e ? e.time : (state.day === todayIso() ? nowTime() : '12:00'))}"></label>
  </div>`;
}
function deleteButton(e) {
  return e ? `<div class="danger-zone"><button class="link danger" id="fDelete">Delete this entry</button></div>` : '';
}
function readWhen() {
  const date = $('#fDate').value, time = $('#fTime').value;
  if (!date || !time) throw new Error('Pick a date and a time.');
  if (date > todayIso()) throw new Error('That date is in the future.');
  return { date, time };
}
function chipGroup(id, options, value) {
  return `<div class="chips" id="${id}" role="radiogroup">${options.map(([v, label]) =>
    `<button type="button" class="chip${String(v) === String(value) ? ' on' : ''}" data-v="${esc(v)}" role="radio" aria-checked="${String(v) === String(value)}">${esc(label)}</button>`).join('')}</div>`;
}
function wireChips(id, onPick) {
  const box = document.getElementById(id);
  box.addEventListener('click', ev => {
    const b = ev.target.closest('.chip');
    if (!b) return;
    const already = b.classList.contains('on');
    box.querySelectorAll('.chip').forEach(c => { c.classList.remove('on'); c.setAttribute('aria-checked', 'false'); });
    if (!(already && box.dataset.toggle)) { b.classList.add('on'); b.setAttribute('aria-checked', 'true'); }
    onPick && onPick(already && box.dataset.toggle ? null : b.dataset.v, b);
  });
}
const chipValue = id => { const b = document.querySelector(`#${id} .chip.on`); return b ? b.dataset.v : null; };
function wireDelete(e) {
  const b = $('#fDelete');
  if (!b) return;
  b.addEventListener('click', async () => {
    if (b.dataset.armed) {
      closeSheet();
      await removeEntry(e);
      render();
    } else {
      b.dataset.armed = '1';
      b.textContent = 'Tap again to delete';
    }
  });
}
function finish(type, existing, date, time, data) {
  const entry = existing || { type };
  Object.assign(entry, { date, time, data });
  return saveEntry(entry).then(saved => {
    if (saved.date !== state.day) state.day = saved.date;
    toast(existing ? 'Changes saved' : `${TYPE_LABEL[type]} saved`);
  });
}

function openForm(type, e) {
  state.editing = e || null;
  ({ meal: mealForm, water: waterForm, symptom: symptomForm, dose: doseForm,
    reading: readingForm, activity: activityForm, sleep: sleepForm, say: sayForm,
    period: periodForm })[type](e);
}

// --- meal
async function recentFoodCodes() {
  const all = (await DB.all()).filter(x => x.type === 'meal' && !x.deleted)
    .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  const seen = new Map();
  for (const m of all) for (const i of (m.data.items || [])) {
    const key = i.code || ('typed:' + i.name);
    if (!seen.has(key)) seen.set(key, i);
  }
  return [...seen.values()];
}

async function mealForm(e) {
  const d = e ? JSON.parse(JSON.stringify(e.data)) : { meal: null, items: [], note: '' };
  const html = `${whenFields(e)}
    <label>Which meal</label>
    ${chipGroup('fMeal', [['breakfast', 'Breakfast'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['snack', 'Snack']],
      d.meal || mealForTime(e ? e.time : nowTime()))}
    <label for="fSearch">Add a food</label>
    <input type="search" id="fSearch" placeholder="Search, for example egg or toast" autocomplete="off" enterkeyhint="search">
    <ul class="results" id="fResults"></ul>
    <div class="chips" id="fRecent"></div>
    <ul class="items" id="fItems"></ul>
    <p class="hint" id="fTotal"></p>
    <details id="fTyped"><summary class="link">Food not in the list?</summary>
      <div class="row">
        <label>Name<input type="text" id="fTName" placeholder="Grandma's soup"></label>
        <label>kcal (optional)<input type="number" inputmode="decimal" id="fTKcal" min="0"></label>
      </div>
      <button type="button" class="ghost wide" id="fTAdd">Add this food</button>
    </details>
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`;
  openSheet(e ? 'Edit meal' : 'Log a meal', html, async () => {
    const { date, time } = readWhen();
    if (!d.items.length) throw new Error('Add at least one food.');
    for (const i of d.items) if (!(i.quantity > 0)) throw new Error(`Enter an amount for ${i.name}.`);
    await finish('meal', e, date, time, { meal: chipValue('fMeal'), items: d.items, note: $('#fNote').value.trim() });
  });
  wireChips('fMeal');
  wireDelete(e);
  loadFoods();
  let recent = [];
  recentFoodCodes().then(r => { recent = r; drawRecent(); });

  function addFood(f) {
    let unit = 'g', qty = 100;
    if (f.unit === 'serving') { unit = 'serving'; qty = 1; }
    else if (f.servings && f.servings.length) {
      // a household portion reads better than "1 oz" when there is one
      const nice = f.servings.find(sv => !/^(fl oz|oz|g|lb|ml)\b/i.test(sv[0]));
      unit = (nice || f.servings[0])[0]; qty = 1;
    }
    else if (f.unit === 'mL') unit = 'mL';
    d.items.push({ code: f.code, name: f.name, quantity: qty, unit, servings: f.servings || [],
      kcal_per: f.kcal, basis: f.basis, basis_unit: f.unit });
    $('#fSearch').value = '';
    $('#fResults').innerHTML = '';
    drawItems();
  }
  function addRecent(i) {
    d.items.push(JSON.parse(JSON.stringify(i)));
    drawItems();
  }
  function drawRecent() {
    const box = $('#fRecent');
    const r = recent.filter(i => !d.items.some(x => (x.code || x.name) === (i.code || i.name))).slice(0, 8);
    box.innerHTML = r.length ? r.map((i, k) => `<button type="button" class="chip" data-k="${k}">+ ${esc(shortName(i.name))}</button>`).join('') : '';
    box.onclick = ev => { const b = ev.target.closest('.chip'); if (b) addRecent(r[+b.dataset.k]); };
  }
  function drawItems() {
    const ul = $('#fItems');
    ul.innerHTML = d.items.map((i, k) => {
      const units = i.code ? unitOptions(i) : ['serving'];
      return `<li data-k="${k}">
        <div class="name"><span>${esc(i.name)}</span><button type="button" class="x" data-rm="${k}" aria-label="Remove ${esc(i.name)}">×</button></div>
        <div class="row">
          <input type="number" inputmode="decimal" min="0" step="any" value="${esc(i.quantity)}" data-q="${k}" aria-label="Amount">
          <select data-u="${k}" aria-label="Unit">${units.map(u => `<option${u === i.unit ? ' selected' : ''}>${esc(u)}</option>`).join('')}</select>
          <span class="kcal" data-kc="${k}"></span>
        </div></li>`;
    }).join('');
    ul.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { d.items.splice(+b.dataset.rm, 1); drawItems(); });
    ul.querySelectorAll('[data-q]').forEach(inp => inp.oninput = () => { d.items[+inp.dataset.q].quantity = num(inp.value) || 0; drawKcal(); });
    ul.querySelectorAll('[data-u]').forEach(sel => sel.onchange = () => {
      const it = d.items[+sel.dataset.u];
      const old = itemGrams(it);
      it.unit = sel.value;
      // keep roughly the same portion when switching between grams and a serving
      if (old && it.unit === 'g') it.quantity = Math.round(old);
      else if (old && it.unit !== 'serving') { const s = it.servings.find(x => x[0] === it.unit); if (s) it.quantity = Math.round(old / s[1] * 4) / 4 || 1; }
      drawItems();
    });
    drawKcal();
    drawRecent();
  }
  function drawKcal() {
    let total = 0, known = true;
    d.items.forEach((i, k) => {
      const kc = itemKcal(i);
      const el = document.querySelector(`[data-kc="${k}"]`);
      if (el) el.textContent = kc == null ? '' : `${fmt(kc)} kcal`;
      if (kc == null) known = false; else total += kc;
    });
    $('#fTotal').textContent = d.items.length ? `About ${fmt(total)} kcal${known ? '' : ' (some foods have no calories listed)'}` : '';
  }
  let timer = null;
  $('#fSearch').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await loadFoods();
      const q = $('#fSearch').value;
      const hits = searchFoods(q, recent.map(i => i.code).filter(Boolean));
      const ul = $('#fResults');
      ul.innerHTML = hits.map((f, k) => `<li data-k="${k}" role="button">${esc(f.name)}<small>${
        f.kcal == null ? 'calories not listed' : f.unit === 'serving' ? `${fmt(f.kcal)} kcal per serving` : `${fmt(f.kcal)} kcal per 100 ${f.unit}`}${f.mine ? ' · your food' : ''}</small></li>`).join('') ||
        (q.trim() ? '<li>No match. Try a shorter word, or add it below.</li>' : '');
      ul.onclick = ev => { const li = ev.target.closest('li[data-k]'); if (li) addFood(hits[+li.dataset.k]); };
    }, 120);
  });
  $('#fTAdd').addEventListener('click', () => {
    const name = $('#fTName').value.trim();
    if (!name) { showError('Type the name of the food.'); return; }
    d.items.push({ code: null, name, quantity: 1, unit: 'serving', kcal: num($('#fTKcal').value) });
    $('#fTName').value = ''; $('#fTKcal').value = '';
    $('#fTyped').open = false;
    drawItems();
  });
  drawItems();
}
function unitOptions(i) {
  if (i.basis_unit === 'serving') return ['serving'];
  const base = i.basis_unit === 'mL' ? ['mL'] : ['g'];
  return [...(i.servings || []).map(s => s[0]), ...base];
}
function shortName(n) { const s = n.split(',').slice(0, 2).join(','); return s.length > 28 ? s.slice(0, 27) + '…' : s; }

// --- water
function waterForm(e) {
  const d = e ? e.data : { ml: 250 };
  openSheet(e ? 'Edit water' : 'Log water', `${whenFields(e)}
    <label>Amount (mL)<input type="number" inputmode="numeric" id="fMl" value="${esc(d.ml)}" min="1"></label>
    ${chipGroup('fMlPick', [[118, '4 oz'], [237, '8 oz'], [355, '12 oz'], [500, '500 mL'], [1000, '1 L']], '')}
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const ml = num($('#fMl').value);
    if (!(ml > 0) || ml > 10000) throw new Error('Enter how much water, in mL.');
    await finish('water', e, date, time, { ml: Math.round(ml) });
  });
  wireChips('fMlPick', v => { $('#fMl').value = v; });
  wireDelete(e);
}
async function quickWater(ml) {
  const time = state.day === todayIso() ? nowTime() : '12:00';
  await saveEntry({ type: 'water', date: state.day, time, data: { ml } });
  render();
  toast(`${ml} mL water saved`);
}

// --- spoken note: free words, read into entries on the PC (with a preview there)
function sayForm(e) {
  const d = e ? e.data : { text: '' };
  openSheet(e ? 'Edit what you said' : 'Say it', `${whenFields(e)}
    <label>What happened<textarea id="fSay" class="say-box" maxlength="${SAY_MAX}"
      placeholder="Tap the microphone on the keyboard and talk" autocapitalize="sentences"
      enterkeyhint="done">${esc(d.text || '')}</textarea></label>
    <p class="meta say-hint">Say it the way you would tell someone: <i>“Two eggs and toast
      for breakfast, took my metoprolol, headache about a 4.”</i> Say what each thing is and,
      if it wasn't just now, when. The PC turns this into entries and shows you each one
      before anything is saved.</p>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const text = $('#fSay').value.trim();
    if (!text) throw new Error('Say or type what happened first.');
    if (text.length > SAY_MAX) throw new Error('That is too long for one note. Split it in two.');
    await finish('say', e, date, time, { text });
  });
  const box = $('#fSay');
  setTimeout(() => { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }, 50);
  wireDelete(e);
}

// --- symptom
async function symptomForm(e) {
  const d = e ? e.data : { name: '', severity: 5, note: '' };
  const phoneNames = [...new Set((await DB.all()).filter(x => x.type === 'symptom' && !x.deleted)
    .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time)).map(x => x.data.name))];
  const names = [...new Set([...phoneNames, ...((state.setup && state.setup.symptoms) || [])])].slice(0, 10);
  openSheet(e ? 'Edit symptom' : 'Log a symptom', `${whenFields(e)}
    <label>What is it<input type="text" id="fName" value="${esc(d.name)}" placeholder="Headache, nausea, cramps" autocapitalize="sentences"></label>
    ${names.length ? chipGroup('fNames', names.map(n => [n, n]), d.name) : ''}
    <label>How bad (0 none, 10 worst)</label>
    <div class="range-row"><input type="range" id="fSev" min="0" max="10" step="1" value="${esc(d.severity == null ? 5 : d.severity)}"><output id="fSevOut"></output></div>
    <label>Note<textarea id="fNote" placeholder="What you did about it, what helped">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const name = $('#fName').value.trim();
    if (!name) throw new Error('Say what the symptom is.');
    await finish('symptom', e, date, time, { name, severity: +$('#fSev').value, note: $('#fNote').value.trim() });
  });
  if (names.length) wireChips('fNames', v => { $('#fName').value = v; });
  const out = () => { $('#fSevOut').textContent = `${$('#fSev').value} / 10`; };
  $('#fSev').addEventListener('input', out); out();
  wireDelete(e);
}

// --- medication dose
function doseForm(e) {
  const d = e ? e.data : { name: '', status: 'taken' };
  const meds = (state.setup && state.setup.meds) || [];
  const medChips = meds.map((m, k) => [k, m.name + (m.strength ? ` ${m.strength}` : '')]);
  const picked = meds.findIndex(m => m.regimen_id === d.regimen_id || m.name === d.name);
  openSheet(e ? 'Edit medication' : 'Log a medication', `${whenFields(e)}
    ${meds.length ? `<label>Which medication</label>${chipGroup('fMeds', medChips, picked >= 0 ? picked : '')}` :
      '<p class="hint">Tip: use <b>Load from PC</b> on the Send to PC tab so your medications appear here to tap.</p>'}
    <label>Name<input type="text" id="fName" value="${esc(d.name)}" placeholder="Medication name" autocapitalize="words"></label>
    <p class="hint" id="fSched"></p>
    <div class="row">
      <label>Amount<input type="number" inputmode="decimal" id="fAmt" value="${esc(d.amount || '')}" placeholder="Usual dose"></label>
      <label>Unit<input type="text" id="fUnit" value="${esc(d.unit || '')}" placeholder="mg, tablet"></label>
    </div>
    <label>Did you take it</label>
    ${chipGroup('fStatus', [['taken', 'Taken'], ['skipped', 'Skipped']], d.status || 'taken')}
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const name = $('#fName').value.trim();
    if (!name) throw new Error('Pick or type the medication.');
    const k = chipValue('fMeds');
    const m = k != null ? meds[+k] : meds.find(x => x.name.toLowerCase() === name.toLowerCase());
    const amount = num($('#fAmt').value);
    await finish('dose', e, date, time, { name, regimen_id: m && m.name === name ? m.regimen_id : null,
      amount: amount || null, unit: $('#fUnit').value.trim() || null,
      status: chipValue('fStatus') || 'taken', note: $('#fNote').value.trim() });
  });
  const showSched = m => {
    $('#fSched').textContent = !m ? '' : m.schedule === 'prn' ? 'Taken as needed' :
      m.times && m.times.length ? `Scheduled at ${m.times.map(time12).join(', ')}` : '';
  };
  if (meds.length) {
    wireChips('fMeds', v => {
      const m = meds[+v];
      $('#fName').value = m.name;
      $('#fAmt').placeholder = m.amount ? fmt(m.amount, 2) : 'Usual dose';
      $('#fUnit').value = $('#fUnit').value || m.unit || '';
      showSched(m);
    });
    if (picked >= 0) showSched(meds[picked]);
  }
  wireChips('fStatus');
  wireDelete(e);
}

// --- reading
function readingForm(e) {
  const d = e ? e.data : { kind: 'weight', value: '', unit: 'lb' };
  openSheet(e ? 'Edit reading' : 'Add a reading', `${whenFields(e)}
    <label>What did you measure</label>
    ${chipGroup('fKind', Object.entries(READINGS).map(([k, r]) => [k, r.label]), d.kind)}
    <div class="row" id="fVals"></div>
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const kind = chipValue('fKind');
    const value = num($('#fV1').value);
    if (value == null) throw new Error('Enter the value.');
    const data = { kind, value, unit: $('#fU') ? $('#fU').value : READINGS[kind].units[0], note: $('#fNote').value.trim() };
    if (kind === 'bp') {
      data.value2 = num($('#fV2').value);
      if (data.value2 == null) throw new Error('Enter both numbers, for example 120 over 80.');
      if (data.value2 >= value) throw new Error('The top number is usually the bigger one. Check the order.');
    }
    await finish('reading', e, date, time, data);
  });
  const draw = kind => {
    const r = READINGS[kind];
    const same = e && e.data.kind === kind;
    $('#fVals').innerHTML = kind === 'bp'
      ? `<label>Top (systolic)<input type="number" inputmode="numeric" id="fV1" value="${same ? esc(d.value) : ''}"></label>
         <label>Bottom (diastolic)<input type="number" inputmode="numeric" id="fV2" value="${same ? esc(d.value2) : ''}"></label>`
      : `<label>Value<input type="number" inputmode="decimal" step="any" id="fV1" value="${same ? esc(d.value) : ''}"></label>
         <label>Unit<select id="fU">${r.units.map(u => `<option${same && d.unit === u ? ' selected' : ''}>${esc(u)}</option>`).join('')}</select></label>`;
  };
  wireChips('fKind', v => draw(v || 'weight'));
  draw(d.kind);
  wireDelete(e);
}

// --- activity
function activityForm(e) {
  const d = e ? e.data : { activity: '', minutes: 30, intensity: 'moderate' };
  openSheet(e ? 'Edit activity' : 'Log activity', `${whenFields(e)}
    <label>What did you do</label>
    ${chipGroup('fActs', ACTIVITIES.map(a => [a, a]), d.activity)}
    <input type="text" id="fName" value="${esc(d.activity)}" placeholder="Or type it" aria-label="Activity" autocapitalize="sentences">
    <label>Minutes<input type="number" inputmode="numeric" id="fMin" value="${esc(d.minutes)}" min="1"></label>
    <label>How hard</label>
    ${chipGroup('fInt', [['light', 'Light'], ['moderate', 'Moderate'], ['vigorous', 'Vigorous']], d.intensity)}
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const activity = $('#fName').value.trim();
    const minutes = num($('#fMin').value);
    if (!activity) throw new Error('Pick or type the activity.');
    if (!(minutes > 0) || minutes > 1440) throw new Error('Enter how many minutes.');
    await finish('activity', e, date, time, { activity, minutes: Math.round(minutes),
      intensity: chipValue('fInt'), note: $('#fNote').value.trim() });
  });
  wireChips('fActs', v => { $('#fName').value = v; });
  wireChips('fInt');
  wireDelete(e);
}

// --- sleep: the entry's own date and time are the wake-up
function sleepForm(e) {
  const wakeDate = e ? e.date : state.day;
  const d = e ? e.data : { bed_date: addDays(wakeDate, -1), bed_time: '22:30', quality: null };
  openSheet(e ? 'Edit sleep' : 'Log sleep', `
    <label>Went to bed</label>
    <div class="row">
      <input type="date" id="fBedDate" value="${esc(d.bed_date)}" aria-label="Bedtime date">
      <input type="time" id="fBedTime" value="${esc(d.bed_time)}" aria-label="Bedtime">
    </div>
    <label>Woke up</label>
    <div class="row">
      <input type="date" id="fDate" value="${esc(wakeDate)}" max="${todayIso()}" aria-label="Wake date">
      <input type="time" id="fTime" value="${esc(e ? e.time : '06:30')}" aria-label="Wake time">
    </div>
    <p class="hint" id="fDur"></p>
    <label>How well did you sleep (1 poor, 5 great)</label>
    ${chipGroup('fQ', [[1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5']], d.quality || '')}
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const { date, time } = readWhen();
    const bd = $('#fBedDate').value, bt = $('#fBedTime').value;
    if (!bd || !bt) throw new Error('Enter when you went to bed.');
    if (new Date(`${date}T${time}`) <= new Date(`${bd}T${bt}`)) throw new Error('Wake-up has to be after bedtime.');
    const q = chipValue('fQ');
    await finish('sleep', e, date, time, { bed_date: bd, bed_time: bt, quality: q ? +q : null, note: $('#fNote').value.trim() });
  });
  document.getElementById('fQ').dataset.toggle = '1';
  wireChips('fQ');
  const dur = () => {
    const m = Math.round((new Date(`${$('#fDate').value}T${$('#fTime').value}`) - new Date(`${$('#fBedDate').value}T${$('#fBedTime').value}`)) / 60000);
    $('#fDur').textContent = m > 0 ? `${Math.floor(m / 60)} h ${m % 60} min in bed` : '';
  };
  ['#fBedDate', '#fBedTime', '#fDate', '#fTime'].forEach(s => $(s).addEventListener('input', dur));
  dur();
  wireDelete(e);
}

// --- period: one entry per day; the PC works out when each period started
async function periodForm(e) {
  if (!e) {   // a day already logged opens as it is, to add to it
    e = (await DB.byDate(state.day)).find(x => x.type === 'period' && !x.deleted) || null;
    state.editing = e;
  }
  const d = e ? e.data : { flow: 'medium', symptoms: [], note: '' };
  const day = e ? e.date : state.day;
  openSheet(e ? 'Edit period day' : 'Period', `
    <label>Date<input type="date" id="fDate" value="${esc(day)}" max="${todayIso()}"></label>
    <p class="hint">Log the day it starts. Logging the days after it too is optional; the PC
      works out each period's start and your usual cycle from these days.</p>
    <label>Flow</label>
    ${chipGroup('fFlow', FLOWS, d.flow || '')}
    <label>Symptoms (tap any that apply)</label>
    <div class="chips" id="fSym">${CYCLE_SYMPTOMS.map(s =>
      `<button type="button" class="chip${(d.symptoms || []).includes(s) ? ' on' : ''}" data-v="${esc(s)}"
        aria-pressed="${(d.symptoms || []).includes(s)}">${esc(s)}</button>`).join('')}</div>
    <label>Note<textarea id="fNote" placeholder="Optional">${esc(d.note || '')}</textarea></label>
    ${deleteButton(e)}`, async () => {
    const date = $('#fDate').value;
    if (!date) throw new Error('Pick the date.');
    if (date > todayIso()) throw new Error('That date is in the future.');
    const flow = chipValue('fFlow');
    const symptoms = [...document.querySelectorAll('#fSym .chip.on')].map(b => b.dataset.v);
    const note = $('#fNote').value.trim();
    if (!flow && !symptoms.length && !note) throw new Error('Pick the flow, a symptom, or write a note.');
    // a second Period for the same day changes that day, as on the PC
    const same = (await DB.byDate(date)).find(x => x.type === 'period' && !x.deleted && (!e || x.id !== e.id));
    if (same && e) { e.deleted = true; await saveEntry(e); }
    await finish('period', same || e, date, '12:00', { flow, symptoms, note });
  });
  document.getElementById('fFlow').dataset.toggle = '1';
  wireChips('fFlow');
  $('#fSym').addEventListener('click', ev => {
    const b = ev.target.closest('.chip');
    if (!b) return;
    b.classList.toggle('on');
    b.setAttribute('aria-pressed', b.classList.contains('on'));
  });
  wireDelete(e);
}

// the Period button: on when the person turns it on here, or (until they
// choose) when Reproductive health is turned on on the PC
async function periodsOn() {
  const mine = await DB.kvGet('periods');
  if (mine === 'on' || mine === 'off') return mine === 'on';
  return !!(state.setup && state.setup.periods);
}
async function renderPeriodButton() {
  const on = await periodsOn();
  $('#addPeriod').hidden = !on;
  $('#trackPeriods').checked = on;
}

// ---------------------------------------------------------------- passphrase
function askPassphrase(purpose) {
  return new Promise((resolve, reject) => {
    if (state.pass) { resolve(state.pass); return; }
    openSheet('Passphrase', `<p class="meta">${esc(purpose)}</p>
      <label>Passphrase<input type="password" id="fPass" autocomplete="current-password"></label>`, async () => {
      const p = $('#fPass').value;
      if (p.length < 6) throw new Error('The passphrase is at least 6 characters.');
      resolve(p);
    }, 'OK');
    $('#sheetCancel').onclick = () => { closeSheet(); reject(new Error('cancelled')); $('#sheetCancel').onclick = closeSheet; };
    setTimeout(() => $('#fPass') && $('#fPass').focus(), 50);
  });
}

// ---------------------------------------------------------------- send / load
async function sendToPc() {
  const btn = $('#sendBtn');
  let pass;
  try { pass = await askPassphrase('Type the passphrase that locks the file. The PC asks for the same one.'); }
  catch (e) { return; }
  btn.disabled = true;
  btn.textContent = 'Locking the file…';
  try {
    const entries = await DB.all();
    const device = await deviceId();
    const payload = { format: 'lor-phone', version: 1, app: APP_VERSION, device,
      exported_at: new Date().toISOString(),
      entries: entries.map(({ sent_rev, ...rest }) => rest) };
    const bytes = await seal(payload, pass, 'E');
    const stamp = new Date();
    const base = `lor-phone-${isoDate(stamp)}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}`;
    const binary = new File([bytes], `${base}.lhp`, { type: 'application/octet-stream' });
    const canShare = f => !!(navigator.canShare && navigator.canShare({ files: [f] }));
    // iPhone shares the file as it is; Chrome on Android only shares it as
    // text, under a plain .txt name (a double extension can be refused)
    let file = canShare(binary) ? binary : null;
    if (!file) {
      const text = new File([armor(bytes)], `${base}.txt`, { type: 'text/plain' });
      if (canShare(text)) file = text;
    }
    if (file) offerShare(file, binary, entries);
    else saveToDownloads(binary);
  } catch (err) {
    toast(`Could not make the file: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send to PC';
    renderSync();
    renderSyncBadge();
  }
}

// The share menu may only open straight after a tap, and locking the file
// takes a moment, so by then the tap on "Send to PC" can count as stale
// (Android then refuses with "Permission denied"). The ready file is offered
// on a fresh tap instead, with Downloads as the way out if sharing is refused.
function offerShare(file, binary, entries) {
  openSheet('File ready', `<p class="meta">Your entries are locked into one file. Tap
      <b>Share…</b> and pick where it goes: <b>Quick Share</b> (straight to a Windows PC),
      <b>Drive</b>, <b>OneDrive</b>, <b>Files</b> or email.</p>
    <p class="meta">If the share menu does not open, save it to Downloads and share it from
      there.</p>
    <button type="button" class="ghost wide" id="fDownload">Save to Downloads instead</button>`,
  async () => {
    try {
      await navigator.share({ files: [file], title: 'Health entries for the PC' });
    } catch (err) {
      if (err.name === 'AbortError') return false;       // menu closed: try again or save
      showError(`The phone would not open the share menu (${err.message}). ` +
        'Tap “Save to Downloads instead”.');
      return false;
    }
    await markSent(entries);
    $('#sendNote').hidden = true;
    toast('Sent. On the PC, open Phone to import it.', null, 4000);
  }, 'Share…');
  $('#fDownload').onclick = () => { closeSheet(); saveToDownloads(binary); };
}

function saveToDownloads(binary) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(binary);
  a.download = binary.name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  // a file left in Downloads has not gone anywhere yet: the entries stay
  // counted as waiting, so the phone never claims they reached the PC
  const note = $('#sendNote');
  note.hidden = false;
  note.innerHTML = `<b>${esc(binary.name)}</b> was saved in this phone’s <b>Downloads</b>
    folder, not sent yet. Open the <b>Files</b> app, go to <b>Downloads</b>, press and hold
    the file, tap <b>Share</b>, and pick Quick Share, Drive or Gmail.`;
  toast(`Saved as ${binary.name} in this phone’s Downloads folder. Share it from the Files app.`,
    null, 7000);
  renderSync();
}

async function markSent(entries) {
  for (const e of entries) e.sent_rev = e.rev;
  await DB.putMany(entries);
  await DB.kvSet('lastSent', new Date().toISOString());
  renderSync();
  renderSyncBadge();
}

async function loadSetup(file) {
  let pass;
  try { pass = await askPassphrase('Type the passphrase you used on the PC for this file.'); }
  catch (e) { return; }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const data = await unseal(bytes, pass, 'S');
    if (data.format !== 'lor-pc-setup') throw new Error('This file is not a set-up file from the PC.');
    state.setup = data;
    state.foods = null;
    await DB.kvSet('setup', data);
    renderPeriodButton();
    toast(`Loaded ${data.meds.length} medication${data.meds.length === 1 ? "" : "s"} and ${data.foods.length} food${data.foods.length === 1 ? "" : "s"} from the PC`);
  } catch (err) {
    toast(err.message);
  }
  renderSync();
}

async function deviceId() {
  let id = await DB.kvGet('device');
  if (!id) { id = newId(); await DB.kvSet('device', id); }
  return id;
}

// ---------------------------------------------------------------- misc
let toastTimer = null;
function toast(text, undo, ms) {
  $('#toastText').textContent = text;
  const u = $('#toastUndo');
  u.hidden = !undo;
  u.onclick = async () => { $('#toast').hidden = true; if (undo) await undo(); };
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, ms || (undo ? 6000 : 2600));
}
let persistAsked = false;
async function askPersist() {
  if (persistAsked || !navigator.storage || !navigator.storage.persist) return;
  persistAsked = true;
  try { await navigator.storage.persist(); } catch (e) { /* not supported */ }
}
const isStandalone = () => window.navigator.standalone === true ||
  window.matchMedia('(display-mode: standalone)').matches;

// Which phone this is, so instructions name the right buttons. iPadOS reports
// itself as a Mac, so a Mac with a touch screen counts as an iPhone/iPad.
function platformOf(ua, touchPoints) {
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && touchPoints > 1)) return 'ios';
  return 'other';
}
const PLATFORM = platformOf(navigator.userAgent || '', navigator.maxTouchPoints || 0);
function showPlatformText() {
  document.querySelectorAll('[data-only]').forEach(el => { el.hidden = el.dataset.only !== PLATFORM; });
}

// Chrome on Android can install in one tap. It says so with this event; the
// Install button appears only then, and the steps above stay as the fallback.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', ev => {
  ev.preventDefault();
  installPrompt = ev;
  const b = document.getElementById('installNow');
  if (b) b.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  const banner = document.getElementById('installBanner');
  if (banner) banner.hidden = true;
});

function showView(id) {
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== id; });
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === id));
  document.querySelector('.top').style.visibility = id === 'viewToday' ? 'visible' : 'hidden';
  if (id === 'viewSync') renderSync();
  window.scrollTo(0, 0);
}

async function init() {
  state.setup = (await DB.kvGet('setup')) || null;
  state.pass = (await DB.kvGet('pass')) || null;

  $('#prevDay').onclick = () => { state.day = addDays(state.day, -1); render(); };
  $('#nextDay').onclick = () => { if (state.day < todayIso()) { state.day = addDays(state.day, 1); render(); } };
  $('#dayTitle').onclick = () => {
    const p = $('#dayPicker');
    if (p.showPicker) { try { p.showPicker(); return; } catch (e) { /* fall through */ } }
    state.day = todayIso(); render();
  };
  $('#dayPicker').max = todayIso();
  $('#dayPicker').onchange = ev => { if (ev.target.value) { state.day = ev.target.value > todayIso() ? todayIso() : ev.target.value; render(); } };
  document.querySelectorAll('[data-add]').forEach(b => b.onclick = () => openForm(b.dataset.add));
  $('#trackPeriods').onchange = async ev => {
    await DB.kvSet('periods', ev.target.checked ? 'on' : 'off');
    renderPeriodButton();
    toast(ev.target.checked ? 'Period button added to Today' : 'Period button hidden; entries are kept');
  };
  renderPeriodButton();
  document.querySelectorAll('[data-water]').forEach(b => b.onclick = () => quickWater(+b.dataset.water));
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => showView(b.dataset.view));
  $('#sheetCancel').onclick = closeSheet;
  $('#scrim').onclick = closeSheet;
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
  $('#sendBtn').onclick = sendToPc;
  $('#unsentAll').onclick = toggleUnsentAll;
  $('#unsentDelete').onclick = () => deleteUnsent();
  $('#setupFile').onchange = ev => { const f = ev.target.files[0]; ev.target.value = ''; if (f) loadSetup(f); };
  $('#passForm').onsubmit = async ev => {
    ev.preventDefault();
    const a = $('#pass1').value, b = $('#pass2').value;
    if (a.length < 6) { toast('Use at least 6 characters.'); return; }
    if (a !== b) { toast('The two passphrases do not match.'); return; }
    if ($('#passRemember').checked) { state.pass = a; await DB.kvSet('pass', a); }
    else { state.pass = null; await DB.kvSet('pass', null); }
    $('#pass1').value = ''; $('#pass2').value = '';
    toast('Passphrase saved');
    renderSync();
  };
  const hidden = await DB.kvGet('hideInstall');
  $('#installBanner').hidden = isStandalone() || !!hidden;
  $('#hideInstall').onclick = async () => { $('#installBanner').hidden = true; await DB.kvSet('hideInstall', true); };
  showPlatformText();
  $('#installNow').onclick = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const choice = await installPrompt.userChoice.catch(() => null);
    installPrompt = null;
    $('#installNow').hidden = true;
    if (choice && choice.outcome === 'accepted') $('#installBanner').hidden = true;
  };
  // the date rolls over while the app sits open overnight
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { $('#dayPicker').max = todayIso(); render(); } });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('offline cache unavailable', err));
  }
  await render();
}

init().catch(err => {
  document.body.insertAdjacentHTML('afterbegin',
    `<p class="banner">The app could not start: ${esc(err.message)}. If this is a private browsing tab, open it in a normal tab.</p>`);
});
