'use strict';
/*
 * LIFE OS (poche) : tout reste dans ce téléphone.
 * Les données sont chiffrées (AES-GCM 256) avec une clé dérivée du code
 * (PBKDF2-SHA-256, 310 000 tours) puis rangées dans IndexedDB.
 * Aucune requête réseau ne transporte de données.
 */

// ---------- Outils ----------
const $ = (s) => document.querySelector(s);
const enc = new TextEncoder();
const dec = new TextDecoder();
const PIN_LEN = 6;
const ITER = 310000;
const LOCK_AFTER_MS = 60 * 1000;
const PRAYERS = [
  ['fajr', 'Fajr', '🌄'],
  ['dhuhr', 'Dhuhr', '☀️'],
  ['asr', 'Asr', '🌤️'],
  ['maghrib', 'Maghrib', '🌇'],
  ['isha', 'Isha', '🌙'],
];
const h = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => crypto.randomUUID();
const money = new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' });
const fmt$ = (n) => money.format(Number(n) || 0);
const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));
const isoDay = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const today = () => isoDay();
const addDays = (iso, n) => {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return isoDay(d);
};
const longDate = (iso) =>
  new Date(iso + 'T12:00:00').toLocaleDateString('fr-CA', { weekday: 'long', day: 'numeric', month: 'long' });
const shortDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('fr-CA', { day: 'numeric', month: 'short' });
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 1800);
}

// ---------- Stockage (IndexedDB) ----------
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('lifeos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').get(k);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function kvSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    v === undefined ? tx.objectStore('kv').delete(k) : tx.objectStore('kv').put(v, k);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

// ---------- Chiffrement ----------
async function deriveKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
async function seal(obj, key, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { app: 'lifeos', v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}
async function open(vault, pin) {
  const salt = unb64(vault.salt);
  const key = await deriveKey(pin, salt);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, key, unb64(vault.ct));
  return { data: JSON.parse(dec.decode(pt)), key, salt };
}

// ---------- État ----------
let S = null; // données déchiffrées (en mémoire seulement quand déverrouillé)
let KEY = null;
let SALT = null;
let tab = 'accueil';
let day = today();
let hiddenAt = 0;

function blank() {
  return {
    journal: {},
    habits: [
      { id: uid(), name: 'Lecture' },
      { id: uid(), name: 'Marche' },
      { id: uid(), name: 'Étirements' },
    ],
    accounts: [],
    categories: [
      { id: uid(), name: 'Épicerie', kind: 'depense', budget: null },
      { id: uid(), name: 'Logement', kind: 'depense', budget: null },
      { id: uid(), name: 'Transport', kind: 'depense', budget: null },
      { id: uid(), name: 'Restaurants', kind: 'depense', budget: null },
      { id: uid(), name: 'Salaire', kind: 'revenu', budget: null },
    ],
    tx: [],
    recurring: [],
    savings: [],
    debts: [],
    weights: [],
    workouts: [],
    meals: {},
    goals: [],
    tasks: [],
    settings: { heightCm: null, waterGoal: 2000 },
  };
}
function normalize(d) {
  const b = blank();
  for (const k of Object.keys(b)) if (d[k] === undefined) d[k] = b[k];
  d.settings = { ...b.settings, ...d.settings };
  return d;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}
async function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!S || !KEY) return;
  await kvSet('vault', await seal(S, KEY, SALT));
}

// ---------- Verrou ----------
const lockState = { mode: 'unlock', entry: '', first: '', fails: 0, until: 0, busy: false };

async function showLock() {
  if (S) await flush();
  S = null;
  KEY = null;
  SALT = null;
  $('#app').classList.add('hidden');
  $('#sheet').open && $('#sheet').close();
  $('#lock').classList.remove('hidden');
  const vault = await kvGet('vault');
  const meta = (await kvGet('lockmeta')) || { fails: 0, until: 0 };
  lockState.fails = meta.fails;
  lockState.until = meta.until;
  lockState.mode = vault ? 'unlock' : 'create';
  lockState.entry = '';
  lockState.first = '';
  lockMsg();
  drawPad();
}
function lockMsg(txt) {
  const msgs = {
    unlock: 'Entre ton code',
    create: 'Choisis un code à 6 chiffres',
    confirm: 'Confirme ton code',
  };
  $('#lockMsg').textContent = txt || msgs[lockState.mode];
  $('#restoreBtn').classList.toggle('hidden', lockState.mode !== 'create');
  $('#dots').innerHTML = Array.from({ length: PIN_LEN }, (_, i) => `<span class="${i < lockState.entry.length ? 'on' : ''}"></span>`).join('');
}
function drawPad() {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'];
  $('#pad').innerHTML = keys
    .map((k) => (k ? `<button type="button" data-k="${k}" class="${k === '⌫' ? 'ghost' : ''}">${k}</button>` : '<span></span>'))
    .join('');
}
function fail(msg) {
  const d = $('#dots');
  d.classList.remove('shake');
  void d.offsetWidth;
  d.classList.add('shake');
  if (navigator.vibrate) navigator.vibrate(120);
  lockState.entry = '';
  lockMsg(msg);
}
$('#pad').addEventListener('click', (e) => press(e.target.closest('button')?.dataset.k));
document.addEventListener('keydown', (e) => {
  if ($('#lock').classList.contains('hidden') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^[0-9]$/.test(e.key)) press(e.key);
  else if (e.key === 'Backspace') press('⌫');
});
async function press(k) {
  if (!k || lockState.busy) return;
  const wait = lockState.until - Date.now();
  if (wait > 0) return lockMsg(`Trop d'essais. Réessaie dans ${Math.ceil(wait / 1000)} s`);
  if (k === '⌫') {
    lockState.entry = lockState.entry.slice(0, -1);
    return lockMsg();
  }
  if (lockState.entry.length >= PIN_LEN) return;
  lockState.entry += k;
  lockMsg();
  if (lockState.entry.length < PIN_LEN) return;

  const pin = lockState.entry;
  if (lockState.mode === 'create') {
    lockState.first = pin;
    lockState.mode = 'confirm';
    lockState.entry = '';
    return lockMsg();
  }
  if (lockState.mode === 'confirm') {
    if (pin !== lockState.first) {
      lockState.mode = 'create';
      return fail('Les codes ne correspondent pas. Recommence.');
    }
    lockState.busy = true;
    lockMsg('Création du coffre…');
    SALT = crypto.getRandomValues(new Uint8Array(16));
    KEY = await deriveKey(pin, SALT);
    S = blank();
    await flush();
    lockState.busy = false;
    return enter();
  }
  // Déverrouillage
  lockState.busy = true;
  lockMsg('Ouverture…');
  try {
    const r = await open(await kvGet('vault'), pin);
    S = normalize(r.data);
    KEY = r.key;
    SALT = r.salt;
    await kvSet('lockmeta', { fails: 0, until: 0 });
    lockState.busy = false;
    enter();
  } catch {
    lockState.busy = false;
    lockState.fails += 1;
    if (lockState.fails >= 5) lockState.until = Date.now() + Math.min(30000 * 2 ** (lockState.fails - 5), 15 * 60000);
    await kvSet('lockmeta', { fails: lockState.fails, until: lockState.until });
    fail('Code incorrect');
  }
}

function enter() {
  $('#lock').classList.add('hidden');
  $('#app').classList.remove('hidden');
  day = today();
  tab = 'accueil';
  render();
  if (navigator.storage?.persist) navigator.storage.persist();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    flush();
  } else if (S && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS) {
    showLock();
  }
});
window.addEventListener('pagehide', () => flush());

// ---------- Icônes ----------
const IC = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  book: '<path d="M4 19.5V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2v0a2 2 0 0 0 2 2h14"/><path d="M9 7h7"/>',
  wallet: '<rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18"/><path d="M16 15h2"/><path d="m6 6 9-3 1.5 3"/>',
  pulse: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>',
  gear: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  lock: '<rect x="4.5" y="11" width="15" height="10" rx="2.5"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  bell: '<path d="M6 8.5a6 6 0 0 1 12 0c0 6.5 2.5 8.5 2.5 8.5h-17S6 15 6 8.5"/><path d="M10.2 20.5a2 2 0 0 0 3.6 0"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"/>',
  left: '<path d="m14.5 18-6-6 6-6"/>',
  right: '<path d="m9.5 18 6-6-6-6"/>',
  spark: '<path d="M12 3c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7z"/>',
  send: '<path d="M5 12h13M13 6l6 6-6 6"/>',
  up: '<path d="M7 17 17 7M9 7h8v8"/>',
  down: '<path d="M7 7l10 10M17 9v8H9"/>',
  logo: '<path d="M5 19V5M5 19h14M9 15l3.5-4 3 2.5L19 8"/>',
};
const icon = (n, s = 20) =>
  `<svg class="ic" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[n]}</svg>`;
$('#qIc').innerHTML = icon('search', 18);
$('#bellIc').innerHTML = icon('bell', 19);
$('#lockLogo').innerHTML = icon('logo', 28);

// ---------- Rendu ----------
const TABS = [
  ['accueil', 'home', 'Accueil'],
  ['jour', 'book', 'Journal'],
  ['argent', 'wallet', 'Argent'],
  ['sante', 'pulse', 'Santé'],
  ['objectifs', 'target', 'Objectifs'],
  ['reglages', 'gear', 'Réglages'],
];
function render() {
  if (!S) return;
  $('#nav').innerHTML =
    `<div class="logo">${icon('logo', 22)}</div>` +
    TABS.map(
      ([id, ic, label]) =>
        `<button type="button" data-tab="${id}" class="${tab === id ? 'on' : ''}" title="${label}" aria-label="${label}">${icon(ic, 22)}<span>${label}</span></button>`,
    ).join('') +
    `<button type="button" class="navlock" data-tab="__lock" title="Verrouiller" aria-label="Verrouiller">${icon('lock', 22)}<span>Verrou</span></button>`;
  const views = { accueil: viewAccueil, jour: viewJour, argent: viewArgent, sante: viewSante, objectifs: viewObjectifs, reglages: viewReglages };
  const y = window.scrollY;
  const html = views[tab]();
  // Garde les valeurs affichées avant le rendu pour les animer vers les nouvelles.
  const prev = {};
  document.querySelectorAll('#view [data-ak]').forEach((el) => (prev[el.dataset.ak] = el.style.getPropertyValue(el.dataset.ap)));
  $('#view').innerHTML = ['accueil', 'objectifs'].includes(tab) ? html : `<div class="cols">${html}</div>`;
  document.querySelectorAll('#view [data-ak]').forEach((el) => {
    const prop = el.dataset.ap;
    const to = el.style.getPropertyValue(prop);
    const from = prev[el.dataset.ak];
    if (from == null || from === to) return;
    el.style.transition = 'none';
    el.style.setProperty(prop, from);
    void el.getBoundingClientRect();
    el.style.transition = '';
    el.style.setProperty(prop, to);
  });
  if (bumpKey) {
    const el = [...document.querySelectorAll('#view [data-act]')].find((x) => actKey(x) === bumpKey);
    el?.classList.add('bump');
    bumpKey = null;
  }
  drawHeader();
  window.scrollTo(0, y);
}
let bumpKey = null;
const actKey = (el) => `${el.dataset.act}|${el.dataset.f || ''}|${el.dataset.v || ''}`;
function go(t) {
  tab = t;
  render();
  window.scrollTo(0, 0);
  const v = $('#view');
  v.classList.remove('enter');
  void v.offsetWidth;
  v.classList.add('enter');
}
$('#nav').addEventListener('click', (e) => {
  const t = e.target.closest('button')?.dataset.tab;
  if (!t) return;
  if (t === '__lock') return showLock();
  go(t);
});
function setTitle(t, sub = '') {
  $('#title').textContent = t;
  $('#subtitle').textContent = sub;
}
function drawHeader() {
  const name = (S.settings.name || '').trim();
  $('#meName').textContent = name || 'Moi';
  $('#meAv').textContent = (name || 'M').slice(0, 1).toUpperCase();
  $('#bellDot').classList.toggle('hidden', !alerts().length);
}

// ----- Calculs partagés -----
const fmtK = (n) => {
  const a = Math.abs(n);
  if (a >= 1000) return `${(n / 1000).toLocaleString('fr-CA', { maximumFractionDigits: a >= 10000 ? 0 : 1 })} k$`;
  return `${Math.round(n).toLocaleString('fr-CA')} $`;
};
const pctTxt = (p) => `${p > 0 ? '+' : ''}${Math.round(p).toLocaleString('fr-CA')} %`;
function hasEntry(e) {
  return !!e && Object.values(e).some((v) => v !== null && v !== '' && v !== false && v !== 0 && !(Array.isArray(v) && !v.length));
}
function sumTx(type, from, to) {
  let s = 0;
  for (const t of S.tx) if (t.type === type && t.date >= from && t.date < to) s += Number(t.amount) || 0;
  return s;
}
const totalBalance = () => S.accounts.reduce((s, a) => s + balance(a.id), 0);
function mondayOf(iso) {
  const d = new Date(iso + 'T12:00:00');
  return addDays(iso, -((d.getDay() + 6) % 7));
}
function niceMax(v) {
  if (!(v > 0)) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const habitsDone = (e) => (e?.habits || []).filter((id) => S.habits.some((x) => x.id === id)).length;
const last7 = () => Array.from({ length: 7 }, (_, i) => addDays(today(), -i));
function discipline(days = last7()) {
  const n = S.habits.length;
  const v = days.map((d) => {
    const e = S.journal[d];
    const p = prayerCount(e) / 5;
    return n ? (p + habitsDone(e) / n) / 2 : p;
  });
  return Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100);
}
function catName(id) {
  return S.categories.find((c) => c.id === id)?.name || 'Sans catégorie';
}

// ----- Accueil -----
let flowMode = 'semaine';
let flowType = 'depense';
let flowSel = null;
let calMonth = null;
let donutDays = 30;
let askA = '';

function flowPeriods() {
  const t = today();
  const out = [];
  if (flowMode === 'semaine') {
    const m0 = mondayOf(t);
    for (let i = 7; i >= 0; i--) {
      const a = addDays(m0, -7 * i);
      out.push({ from: a, to: addDays(a, 7), label: shortDate(a).replace('.', ''), long: `semaine du ${shortDate(a)}` });
    }
  } else if (flowMode === 'mois') {
    const d = new Date();
    for (let i = 11; i >= 0; i--) {
      const a = new Date(d.getFullYear(), d.getMonth() - i, 1);
      const b = new Date(a.getFullYear(), a.getMonth() + 1, 1);
      out.push({
        from: isoDay(a),
        to: isoDay(b),
        label: a.toLocaleDateString('fr-CA', { month: 'short' }).replace('.', ''),
        long: a.toLocaleDateString('fr-CA', { month: 'long', year: 'numeric' }),
      });
    }
  } else {
    const y = new Date().getFullYear();
    for (let i = 3; i >= 0; i--) out.push({ from: `${y - i}-01-01`, to: `${y - i + 1}-01-01`, label: String(y - i), long: `année ${y - i}` });
  }
  return out.map((p) => ({ ...p, v: sumTx(flowType, p.from, p.to) }));
}

function cardFlow() {
  const P = flowPeriods();
  const sel = flowSel == null || flowSel >= P.length ? P.length - 1 : flowSel;
  const cur = P[sel];
  const prev = P[sel - 1];
  const pct = prev && prev.v ? ((cur.v - prev.v) / prev.v) * 100 : null;
  const good = flowType === 'depense' ? pct <= 0 : pct >= 0;
  const max = niceMax(Math.max(...P.map((p) => p.v)));
  const ticks = [1, 0.75, 0.5, 0.25, 0].map((f) => fmtK(max * f));
  return `<section class="card a-flow">
    <div class="ch">
      <h2>${flowType === 'depense' ? 'Dépenses' : 'Revenus'}</h2>
      <div class="acts">
        <div class="tabs">${[['semaine', 'Semaine'], ['mois', 'Mois'], ['annee', 'Année']]
          .map(([k, l]) => `<button type="button" data-act="flow-mode" data-v="${k}" class="${flowMode === k ? 'on' : ''}">${l}</button>`)
          .join('')}</div>
        <button type="button" class="sq" data-act="flow-type" title="Basculer dépenses / revenus" aria-label="Basculer dépenses / revenus">${icon('filter', 17)}</button>
      </div>
    </div>
    <div class="kpi"><b>${fmt$(cur.v)}</b>${pct == null ? '' : `<span class="pill ${good ? 'g' : 'r'}">${icon(pct >= 0 ? 'up' : 'down', 12)}${pctTxt(pct)}</span>`}<span>${h(cur.long)}${prev ? ' · vs période précédente' : ''}</span></div>
    <div class="flow">
      <div class="yax">${ticks.map((t) => `<span>${t}</span>`).join('')}</div>
      <div class="bars">${P.map(
        (p, i) => `<button type="button" class="b ${i === sel ? 'on' : ''}" data-act="flow-sel" data-v="${i}" aria-label="${h(p.long)} : ${fmt$(p.v)}">
          <span class="tr"><span class="col" style="height:${Math.max(2.5, (p.v / max) * 100)}%">${i === sel ? `<em>${fmtK(p.v)}</em>` : ''}</span></span>
          <small>${h(p.label)}</small></button>`,
      ).join('')}</div>
    </div>
  </section>`;
}

function cardCal() {
  const t = today();
  const m = calMonth || t.slice(0, 7);
  const [Y, M] = m.split('-').map(Number);
  const first = new Date(Y, M - 1, 1);
  const lead = (first.getDay() + 6) % 7;
  const days = new Date(Y, M, 0).getDate();
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<span></span>');
  for (let d = 1; d <= days; d++) {
    const iso = `${m}-${String(d).padStart(2, '0')}`;
    const e = S.journal[iso];
    const has = hasEntry(e);
    const pc = prayerCount(e);
    const cls = iso === t ? 'today' : iso > t ? 'fut' : has ? 'has' : 'miss';
    const dot = pc === 5 ? 'dg' : pc >= 3 ? 'db' : pc >= 1 ? 'do' : '';
    cells.push(`<button type="button" class="d ${cls}" data-act="calday" data-v="${iso}" aria-label="${longDate(iso)}">${d}${has ? `<i class="${dot}"></i>` : ''}</button>`);
  }
  const total = totalBalance();
  const net30 = sumTx('revenu', addDays(t, -29), addDays(t, 1)) - sumTx('depense', addDays(t, -29), addDays(t, 1));
  const before = total - net30;
  const pct = before ? (net30 / Math.abs(before)) * 100 : null;
  return `<section class="card a-cal">
    <div class="calh">
      <button type="button" class="sq" data-act="cal" data-v="-1" aria-label="Mois précédent">${icon('left', 17)}</button>
      <b>${first.toLocaleDateString('fr-CA', { month: 'long', year: 'numeric' })}</b>
      <button type="button" class="sq" data-act="cal" data-v="1" aria-label="Mois suivant">${icon('right', 17)}</button>
    </div>
    <div class="cal">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((x) => `<span class="wd">${x}</span>`).join('')}${cells.join('')}</div>
    <div class="legend"><span><i style="background:var(--green)"></i>5/5 prières</span><span><i style="background:var(--blue2)"></i>3–4</span><span><i style="background:var(--orange)"></i>1–2</span><span><i style="background:var(--hatch),var(--card2);border:1px solid var(--line2)"></i>rien noté</span></div>
    <div class="calf">
      <div><small>Solde total</small><b class="${total < 0 ? 'neg' : ''}">${fmt$(total)}</b></div>
      ${pct == null ? '<span class="pill n">30 jours</span>' : `<span class="pill ${pct >= 0 ? 'g' : 'r'}">${icon(pct >= 0 ? 'up' : 'down', 12)}${pctTxt(pct)} · 30 j</span>`}
    </div>
  </section>`;
}

function summaryHTML() {
  const t = today();
  const w = last7();
  const pr = w.reduce((s, d) => s + prayerCount(S.journal[d]), 0);
  const streak = prayerStreak();
  const m0 = t.slice(0, 8) + '01';
  const spent = sumTx('depense', m0, addDays(t, 1));
  const lm = new Date();
  lm.setDate(1);
  lm.setMonth(lm.getMonth() - 1);
  const lm0 = isoDay(lm);
  const lmSame = addDays(lm0, Number(t.slice(8)) - 1);
  const spentLm = sumTx('depense', lm0, addDays(lmSame, 1));
  const wo = w.filter((d) => S.journal[d]?.trained).length;
  const sl = avg(w.map((d) => S.journal[d]?.sleep));
  const next = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next))[0];
  const parts = [];
  parts.push(`Sur 7 jours : <b>${pr}/35 prières</b>${streak ? `, série de <b>${streak} jour${streak > 1 ? 's' : ''}</b> à 5/5` : ''}.`);
  if (spent || spentLm)
    parts.push(
      `Dépenses du mois : <b>${fmt$(spent)}</b>${spentLm ? ` (${pctTxt(((spent - spentLm) / spentLm) * 100)} vs le mois dernier à la même date)` : ''}.`,
    );
  parts.push(`<b>${wo}</b> entraînement${wo > 1 ? 's' : ''}${sl !== '–' ? `, sommeil moyen <b>${String(sl).replace('.', ',')} h</b>` : ''}.`);
  if (next) parts.push(`Prochain paiement : <b>${h(next.name)}</b> le ${shortDate(next.next).replace(/\.$/, '')}.`);
  return parts.join(' ');
}

function answer(q) {
  const n = norm(q);
  const t = today();
  const w = last7();
  const m0 = t.slice(0, 8) + '01';
  if (/gym|entrain|sport|muscu|seance|cardio/.test(n)) {
    const wk = S.workouts.filter((x) => x.date >= addDays(t, -6));
    const mo = S.workouts.filter((x) => x.date >= m0);
    return `${w.filter((d) => S.journal[d]?.trained).length} jour(s) d'entraînement sur 7 jours, ${mo.length} séance(s) notée(s) ce mois-ci${wk.length ? `, ${wk.reduce((s, x) => s + (Number(x.minutes) || 0), 0)} min cette semaine` : ''}.`;
  }
  if (/depens|argent|budget|achat|coute|cout/.test(n)) {
    const by = {};
    for (const x of S.tx) if (x.type === 'depense' && x.date >= m0) by[x.category] = (by[x.category] || 0) + Number(x.amount);
    const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
    return `Ce mois-ci tu as dépensé ${fmt$(sumTx('depense', m0, addDays(t, 1)))} et reçu ${fmt$(sumTx('revenu', m0, addDays(t, 1)))}.${top ? ` Plus gros poste : ${catName(top[0])} (${fmt$(top[1])}).` : ''}`;
  }
  if (/solde|compte|banque/.test(n)) return `Solde total : ${fmt$(totalBalance())} sur ${S.accounts.length} compte(s).`;
  if (/pri|salat|coran/.test(n)) {
    const pr = w.reduce((s, d) => s + prayerCount(S.journal[d]), 0);
    const qu = w.reduce((s, d) => s + (Number(S.journal[d]?.quran) || 0), 0);
    return `${pr}/35 prières sur 7 jours (${Math.round((pr / 35) * 100)} %), série actuelle : ${prayerStreak()} jour(s) à 5/5. Coran : ${qu} min sur 7 jours.`;
  }
  if (/somm|dorm|nuit/.test(n)) return `Sommeil moyen sur 7 jours : ${String(avg(w.map((d) => S.journal[d]?.sleep))).replace('.', ',')} h, qualité moyenne ${String(avg(w.map((d) => S.journal[d]?.sleepQ))).replace('.', ',')}/5.`;
  if (/habit/.test(n)) {
    if (!S.habits.length) return "Tu n'as pas encore d'habitudes. Ajoute-les dans Réglages.";
    return S.habits
      .map((x) => `${x.name} : ${w.filter((d) => (S.journal[d]?.habits || []).includes(x.id)).length}/7`)
      .join(' · ');
  }
  if (/poids|kg|maigr/.test(n)) {
    const ws = [...S.weights].sort((a, b) => a.date.localeCompare(b.date));
    const l = ws[ws.length - 1];
    const p = ws.filter((x) => x.date <= addDays(t, -30)).pop();
    return l ? `Dernière pesée : ${fmtN(l.kg)} kg le ${shortDate(l.date)}${p ? ` (${l.kg - p.kg > 0 ? '+' : ''}${fmtN(Math.round((l.kg - p.kg) * 10) / 10)} kg sur 30 jours)` : ''}.` : 'Aucune pesée notée.';
  }
  if (/tache|faire|retard/.test(n)) {
    const late = S.tasks.filter((x) => !x.done && x.due && x.due < t).length;
    const td = S.tasks.filter((x) => !x.done && x.due === t).length;
    return `${td} tâche(s) pour aujourd'hui, ${late} en retard, ${S.tasks.filter((x) => !x.done).length} ouverte(s) au total.`;
  }
  return summaryHTML().replace(/<[^>]+>/g, '');
}

function cardSum() {
  const w = last7();
  const pr = w.reduce((s, d) => s + prayerCount(S.journal[d]), 0);
  const prPct = Math.round((pr / 35) * 100);
  const n = S.habits.length;
  const hb = n ? Math.round((w.reduce((s, d) => s + habitsDone(S.journal[d]), 0) / (n * 7)) * 100) : null;
  const badge = (p) => (p == null ? '<span class="pill n">—</span>' : p >= 80 ? '<span class="pill g">Excellent</span>' : p >= 50 ? '<span class="pill b">En route</span>' : '<span class="pill o">À relancer</span>');
  return `<section class="card a-sum">
    <div class="ch"><h2>Résumé</h2><div class="acts"><button type="button" class="sq" data-act="report" title="Bilan du mois" aria-label="Bilan du mois">${icon('expand', 16)}</button></div></div>
    <p class="sumtxt">${summaryHTML()}</p>
    <div class="minis">
      <div class="mini"><small>Prières · 7 j</small><b>${prPct} %</b>${badge(prPct)}</div>
      <div class="mini"><small>Habitudes · 7 j</small><b>${hb == null ? '–' : hb + ' %'}</b>${badge(hb)}</div>
    </div>
    <form class="ask" data-form="ask"><input name="q" placeholder="Pose une question… (dépenses, prières, sommeil)" autocomplete="off" enterkeyhint="send"><button type="submit" aria-label="Demander">${icon('send', 17)}</button></form>
    ${askA ? `<div class="answer">${h(askA)}</div>` : `<div class="chipsq">${['Mes dépenses', 'Mes prières', 'Mon sommeil', 'Gym'].map((x) => `<button type="button" data-act="askq" data-v="${x}">${x}</button>`).join('')}</div>`}
  </section>`;
}

const DONUT_COLORS = ['#5B8DEF', '#A78BFA', '#4ADE80', '#F5A524', '#5E5E68'];
function cardDonut() {
  const t = today();
  const from = addDays(t, -(donutDays - 1));
  const by = new Map();
  for (const x of S.tx)
    if (x.type === 'depense' && x.date >= from && x.date <= t) by.set(x.category || '', (by.get(x.category || '') || 0) + (Number(x.amount) || 0));
  let rows = [...by.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ name: catName(k), v }));
  if (rows.length > 5) rows = [...rows.slice(0, 4), { name: 'Autres', v: rows.slice(4).reduce((s, r) => s + r.v, 0) }];
  const total = rows.reduce((s, r) => s + r.v, 0);
  const R = 42;
  const C = 2 * Math.PI * R;
  let acc = 0;
  const segs = total
    ? rows
        .map((r, i) => {
          const len = (r.v / total) * C;
          const gap = rows.length > 1 ? Math.min(3, len * 0.3) : 0;
          const s = `<circle cx="50" cy="50" r="${R}" fill="none" stroke="${DONUT_COLORS[i]}" stroke-width="11" stroke-linecap="butt" stroke-dasharray="${Math.max(0.01, len - gap)} ${C}" stroke-dashoffset="${-acc}"/>`;
          acc += len;
          return s;
        })
        .join('')
    : '';
  const top = rows[0];
  return `<section class="card a-donut">
    <div class="ch"><h2>Où va l'argent</h2>
      <select class="mini-sel" data-ui="donut" aria-label="Période">${[7, 30, 90].map((d) => `<option value="${d}" ${donutDays === d ? 'selected' : ''}>${d} jours</option>`).join('')}</select></div>
    <div class="donut">
      <div class="dwrap"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="${R}" fill="none" stroke="var(--card2)" stroke-width="11"/>${segs}</svg>
        <div class="dc"><b>${fmtK(total)}</b><small>dépensé</small></div></div>
      <div class="dleg">${
        rows.length
          ? rows.map((r, i) => `<div><i style="background:${DONUT_COLORS[i]}"></i><span>${h(r.name)}</span><em>${Math.round((r.v / total) * 100)} %</em><b>${fmt$(r.v)}</b></div>`).join('')
          : '<div class="empty">Aucune dépense sur cette période.</div>'
      }</div>
    </div>
    <div class="insight">${icon('spark', 15)}<span>${
      top ? `${h(top.name)} représente ${Math.round((top.v / total) * 100)} % de tes dépenses sur ${donutDays} jours.` : 'Ajoute tes dépenses dans Argent pour voir la répartition.'
    }</span></div>
  </section>`;
}

function cardPay() {
  const t = today();
  const sc = discipline();
  const N = 34;
  const on = Math.round((sc / 100) * N);
  const due = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next)).slice(0, 4);
  const st = (r) =>
    r.next < t ? '<span class="pill r">En retard</span>' : r.next <= addDays(t, 3) ? '<span class="pill o">Bientôt</span>' : '<span class="pill g">Prévu</span>';
  return `<section class="card a-pay">
    <div class="ch"><h2>Paiements à venir</h2><div class="acts"><button type="button" class="sq" data-act="rec-new" title="Ajouter" aria-label="Ajouter un paiement">${icon('plus', 17)}</button></div></div>
    <div class="score"><div class="top"><small>Score de discipline · 7 j (prières + habitudes)</small><b>${sc} %</b></div>
      <div class="ticks">${Array.from({ length: N }, (_, i) => `<i class="${i < on ? 'on' : ''} ${i < on && i >= on - 3 ? 'hi' : ''}"></i>`).join('')}</div></div>
    <div class="pays">${
      due.length
        ? due
            .map(
              (r) => `<div class="pay"><span class="pav">${h((r.name || '?').slice(0, 1).toUpperCase())}</span>
        <div class="pl" data-act="rec-edit" data-v="${r.id}"><b>${h(r.name)}</b><small>${shortDate(r.next)} · ${h(freqLabel[r.freq] || '')}</small></div>
        <div class="amt">${fmt$(r.amount)}<br>${r.next <= t ? `<button type="button" class="pill b" style="border:0" data-act="rec-pay" data-v="${r.id}">Payer</button>` : st(r)}</div></div>`,
            )
            .join('')
        : '<div class="empty" style="border-top:1px solid var(--line);padding-top:12px">Ajoute ton loyer, tes abonnements, tes assurances…</div>'
    }</div>
    ${S.recurring.length > 4 || S.recurring.length ? `<div class="more"><button type="button" data-act="go" data-v="argent">Voir tout</button></div>` : ''}
  </section>`;
}

function viewAccueil() {
  const name = (S.settings.name || '').trim();
  const hr = new Date().getHours();
  setTitle("Vue d'ensemble", `${hr < 12 ? 'Bonjour' : hr < 18 ? 'Bon après-midi' : 'Bonsoir'}${name ? ' ' + name : ''} · ${longDate(today())}`);
  return `${installCard()}<div class="dash">${cardFlow()}${cardCal()}${cardSum()}${cardDonut()}${cardPay()}</div>`;
}

// ----- Installation sur l'écran d'accueil -----
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  if (S && tab === 'accueil') render();
});
function installCard() {
  if (isStandalone() || S.settings.installHidden) return '';
  let how;
  if (isIOS)
    how = `<ol class="steps"><li>Dans <b>Safari</b>, touche <b>•••</b> à droite de la barre d'adresse, puis <b>Partager</b>.</li><li>Touche <b>Voir plus</b> si besoin, puis <b>« Sur l'écran d'accueil »</b>.</li><li>Garde l'option <b>app web</b> activée, puis touche <b>Ajouter</b>.</li><li>Ouvre LIFE OS depuis la nouvelle icône, puis touche <b>Restaurer</b> avec ta sauvegarde.</li></ol>
      <div class="note">L'app installée a son propre coffre, séparé de Safari : touche d'abord <b>Sauvegarder</b> ici pour emporter tes données.</div>`;
  else if (installEvt) how = `<div class="muted" style="font-size:14px">Un clic et LIFE OS s'ouvre comme une vraie app, avec ses données.</div>`;
  else
    how = `<div class="muted" style="font-size:14px">Chrome ou Edge : clique l'icône d'installation à droite de la barre d'adresse. Safari sur Mac : menu <b>Fichier → Ajouter au Dock</b>.</div>`;
  return `<section class="card install">
    <div class="ch"><h2>Installe LIFE OS comme une app</h2><button type="button" class="sq" data-act="install-hide" aria-label="Masquer">✕</button></div>
    <div class="muted" style="font-size:14px;margin-bottom:6px">Une icône sur ton écran, plus besoin de chercher le lien. Elle se met à jour toute seule à chaque ouverture.</div>
    ${how}
    <div class="btns">${installEvt ? '<button type="button" class="btn" data-act="install">Installer l\'app</button>' : '<button type="button" class="btn" data-act="export">Sauvegarder mes données</button>'}<button type="button" class="btn light" data-act="install-hide">Plus tard</button></div>
  </section>`;
}

function report() {
  const t = today();
  const m0 = t.slice(0, 8) + '01';
  const days = Array.from({ length: Number(t.slice(8)) }, (_, i) => addDays(m0, i));
  const inc = sumTx('revenu', m0, addDays(t, 1));
  const out = sumTx('depense', m0, addDays(t, 1));
  const pr = days.reduce((s, d) => s + prayerCount(S.journal[d]), 0);
  const by = {};
  for (const x of S.tx) if (x.type === 'depense' && x.date >= m0) by[x.category] = (by[x.category] || 0) + Number(x.amount);
  const tops = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 5);
  info(
    `Bilan de ${new Date().toLocaleDateString('fr-CA', { month: 'long' })}`,
    `<div class="rep">
      <div><small>Revenus</small><b class="pos">${fmt$(inc)}</b></div>
      <div><small>Dépenses</small><b class="neg">${fmt$(out)}</b></div>
      <div><small>Solde du mois</small><b>${fmt$(inc - out)}</b></div>
      <div><small>Prières</small><b>${Math.round((pr / (days.length * 5)) * 100)} %</b></div>
      <div><small>Jours entraînés</small><b>${days.filter((d) => S.journal[d]?.trained).length}/${days.length}</b></div>
      <div><small>Sommeil moyen</small><b>${String(avg(days.map((d) => S.journal[d]?.sleep))).replace('.', ',')} h</b></div>
      <div><small>Discipline</small><b>${discipline(days)} %</b></div>
      <div><small>Tâches faites</small><b>${S.tasks.filter((x) => x.done).length}</b></div>
    </div>
    ${tops.length ? `<div class="f"><label>Plus gros postes</label></div>${tops.map(([k, v]) => `<div class="row"><div class="l"><div>${h(catName(k))}</div></div><div class="r">${fmt$(v)}</div></div>`).join('')}` : ''}`,
  );
}

// ----- Recherche & alertes -----
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
let qItems = [];
function searchItems(q) {
  const n = norm(q).trim();
  if (n.length < 2) return [];
  const r = [];
  const has = (...xs) => xs.some((x) => norm(x).includes(n));
  for (const t of [...S.tx].sort((a, b) => b.date.localeCompare(a.date))) {
    const c = catName(t.category);
    if (has(t.note, c, typeLabel[t.type]))
      r.push({ kind: 'Argent', label: t.note || c, sub: `${shortDate(t.date)} · ${fmt$(t.amount)}`, run: () => forms.tx(t) });
  }
  for (const t of S.tasks) if (has(t.title)) r.push({ kind: 'Tâche', label: t.title, sub: t.due ? shortDate(t.due) : 'sans date', run: () => forms.task(t) });
  for (const g of S.goals) if (has(g.title)) r.push({ kind: 'Objectif', label: g.title, sub: `${fmtN(goalCurrent(g))} / ${fmtN(g.target)} ${g.unit || ''}`, run: () => forms.goal(g) });
  for (const a of S.accounts) if (has(a.name)) r.push({ kind: 'Compte', label: a.name, sub: fmt$(balance(a.id)), run: () => forms.acc(a) });
  for (const x of S.recurring) if (has(x.name)) r.push({ kind: 'Paiement', label: x.name, sub: `${shortDate(x.next)} · ${fmt$(x.amount)}`, run: () => forms.rec(x) });
  for (const d of Object.keys(S.journal).sort().reverse()) {
    const e = S.journal[d];
    const f = ['priority', 'win', 'improve', 'note', 'foodNote'].find((k) => e[k] && norm(e[k]).includes(n));
    if (f)
      r.push({
        kind: 'Journal',
        label: e[f],
        sub: longDate(d),
        run: () => {
          day = d;
          go('jour');
        },
      });
  }
  return r.slice(0, 14);
}
function drawSearch() {
  const q = $('#q').value;
  const box = $('#qres');
  if (norm(q).trim().length < 2) return box.classList.add('hidden');
  qItems = searchItems(q);
  box.innerHTML = qItems.length
    ? qItems.map((x, i) => `<button type="button" data-i="${i}"><span class="pl"><b>${h(x.label)}</b><small>${h(x.sub)}</small></span><span class="kind">${x.kind}</span></button>`).join('')
    : '<div class="none">Aucun résultat.</div>';
  box.classList.remove('hidden');
}
$('#q').addEventListener('input', drawSearch);
$('#q').addEventListener('focus', drawSearch);
$('#q').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.target.value = '';
    $('#qres').classList.add('hidden');
  }
  if (e.key === 'Enter' && qItems[0] && !$('#qres').classList.contains('hidden')) {
    e.preventDefault();
    $('#qres button')?.click();
  }
});
$('#qres').addEventListener('click', (e) => {
  const i = e.target.closest('button')?.dataset.i;
  if (i == null) return;
  $('#qres').classList.add('hidden');
  $('#q').value = '';
  $('#q').blur();
  qItems[Number(i)].run();
});

function alerts() {
  const t = today();
  const a = [];
  const late = S.tasks.filter((x) => !x.done && x.due && x.due < t);
  if (late.length) a.push({ c: 'r', label: `${late.length} tâche${late.length > 1 ? 's' : ''} en retard`, sub: late.map((x) => x.title).slice(0, 3).join(', '), run: () => go('objectifs') });
  for (const r of S.recurring)
    if (r.next <= t) a.push({ c: r.next < t ? 'r' : 'o', label: `${r.next < t ? 'Paiement en retard' : "À payer aujourd'hui"} : ${r.name}`, sub: `${fmt$(r.amount)} · ${shortDate(r.next)}`, run: () => go('argent') });
  const m = t.slice(0, 7);
  for (const c of S.categories) {
    if (c.kind !== 'depense' || !c.budget) continue;
    const s = S.tx.filter((x) => x.type === 'depense' && x.category === c.id && x.date.startsWith(m)).reduce((z, x) => z + Number(x.amount), 0);
    if (s > c.budget) a.push({ c: 'o', label: `Budget dépassé : ${c.name}`, sub: `${fmt$(s)} / ${fmt$(c.budget)}`, run: () => go('argent') });
  }
  const used = S.tx.length || Object.keys(S.journal).length || S.tasks.length;
  if (used && (!S.settings.lastBackup || S.settings.lastBackup < addDays(t, -7)))
    a.push({ c: 'b', label: 'Fais une sauvegarde', sub: S.settings.lastBackup ? `Dernière : ${shortDate(S.settings.lastBackup)}` : 'Aucune sauvegarde encore', run: () => go('reglages') });
  return a;
}
let noteItems = [];
$('#bell').addEventListener('click', (e) => {
  e.stopPropagation();
  const box = $('#notes');
  if (!box.classList.contains('hidden')) return box.classList.add('hidden');
  noteItems = alerts();
  box.innerHTML = noteItems.length
    ? noteItems.map((x, i) => `<button type="button" data-i="${i}"><span class="pill ${x.c}" style="width:8px;height:8px;padding:0"></span><span class="pl"><b>${h(x.label)}</b><small>${h(x.sub)}</small></span></button>`).join('')
    : '<div class="none">Tout est à jour ✓</div>';
  box.classList.remove('hidden');
});
$('#notes').addEventListener('click', (e) => {
  const i = e.target.closest('button')?.dataset.i;
  if (i == null) return;
  $('#notes').classList.add('hidden');
  noteItems[Number(i)].run();
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#searchBox')) $('#qres').classList.add('hidden');
  if (!e.target.closest('#notes,#bell')) $('#notes').classList.add('hidden');
});
$('#me').addEventListener('click', () => go('reglages'));

// ----- Journal -----
const J = (d = day) => (S.journal[d] ||= {});
const prayerCount = (e) => PRAYERS.filter(([k]) => e?.[k]).length;
function seg(field, val, max = 5) {
  return `<div class="seg">${Array.from({ length: max }, (_, i) => i + 1)
    .map((v) => `<button type="button" data-act="seg" data-f="${field}" data-v="${v}" class="${val === v ? 'on' : ''}">${v}</button>`)
    .join('')}</div>`;
}
const sw = (field, on) => `<button type="button" class="switch ${on ? 'on' : ''}" data-act="tog" data-f="${field}" aria-pressed="${!!on}"></button>`;
const numIn = (field, val, step = 'any') =>
  `<input type="number" inputmode="decimal" step="${step}" data-j="${field}" value="${val ?? ''}">`;
const txtIn = (field, val, ph = '') => `<input type="text" data-j="${field}" value="${h(val)}" placeholder="${h(ph)}">`;

function prayerStreak() {
  let n = 0;
  let d = today();
  if (prayerCount(S.journal[d]) < 5) d = addDays(d, -1);
  while (prayerCount(S.journal[d]) === 5) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

function viewJour() {
  const e = J();
  const isToday = day === today();
  setTitle(isToday ? "Aujourd'hui" : 'Journal', longDate(day));
  const pc = prayerCount(e);
  const week = Array.from({ length: 7 }, (_, i) => addDays(day, i - 6));
  const water = e.water || 0;
  const goal = S.settings.waterGoal || 2000;
  const sports = e.sports || [];
  return `
  <div class="datebar">
    <button type="button" data-act="day" data-v="-1">‹</button>
    <input type="date" id="dayPick" value="${day}">
    <button type="button" data-act="day" data-v="1">›</button>
  </div>

  <div class="card">
    <h2>Prières <small>${pc}/5</small></h2>
    <div class="prayers">${PRAYERS.map(
      ([k, n, ic]) => `<button type="button" data-act="tog" data-f="${k}" class="${e[k] ? 'on' : ''}"><i>${ic}</i>${n}</button>`,
    ).join('')}</div>
    <div class="field" style="margin-top:8px"><label>📖 Coran (min)</label>${numIn('quran', e.quran, '1')}</div>
  </div>

  <div class="card">
    <h2>Matin</h2>
    <div class="field"><label>Humeur</label>${seg('mood', e.mood)}</div>
    <div class="field"><label>Sommeil (h)</label>${numIn('sleep', e.sleep, '0.25')}</div>
    <div class="field"><label>Qualité du sommeil</label>${seg('sleepQ', e.sleepQ)}</div>
    <div class="field wide"><label>Priorité du jour</label>${txtIn('priority', e.priority, 'La chose la plus importante')}</div>
  </div>

  <div class="card">
    <h2>Sport <small>${sports.length ? sports.map((k) => SPORTS.find((x) => x[0] === k)?.[1] || k).join(' + ') : e.trained ? 'fait' : 'pas encore'}</small></h2>
    <div class="q">Quel exercice as-tu fait ${isToday ? "aujourd'hui" : 'ce jour-là'} ?</div>
    <div class="sports">${SPORTS.map(
      ([k, l, ic]) => `<button type="button" data-act="sport" data-v="${k}" class="${sports.includes(k) ? 'on' : ''}"><i>${ic}</i>${l}</button>`,
    ).join('')}</div>
    ${sports.length || e.trained ? `<div class="field" style="margin-top:10px"><label>Durée (min)</label>${numIn('cardio', e.cardio, '1')}</div>` : '<div class="hint2">Touche un ou plusieurs sports. Rien aujourd\'hui ? Laisse vide.</div>'}
  </div>

  ${waterCard(water, goal)}

  <div class="card">
    <h2>Corps</h2>
    <div class="field"><label>Alimentation</label>${seg('food', e.food)}</div>
    ${e.food && e.food <= 2 ? `<div class="field wide"><label>Ce qui a coincé</label>${txtIn('foodNote', e.foodNote)}</div>` : ''}
    <div class="field"><label>Écrans coupés 30 min avant</label>${sw('screens', e.screens)}</div>
  </div>

  <div class="card">
    <h2>Habitudes <small>${(e.habits || []).filter((id) => S.habits.some((x) => x.id === id)).length}/${S.habits.length}</small></h2>
    ${S.habits.length ? `<div class="chips">${S.habits
      .map((x) => `<button type="button" class="chip ${(e.habits || []).includes(x.id) ? 'on' : ''}" data-act="habit" data-v="${x.id}">${h(x.name)}</button>`)
      .join('')}</div>` : '<div class="empty">Ajoute tes habitudes dans Réglages.</div>'}
  </div>

  <div class="card">
    <h2>Soir</h2>
    <div class="field"><label>Heures de travail</label>${numIn('work', e.work, '0.25')}</div>
    ${(e.work || 0) >= 0.5 ? `<div class="field"><label>Concentration</label>${seg('focus', e.focus)}</div>` : ''}
    <div class="field wide"><label>Réussite du jour</label>${txtIn('win', e.win)}</div>
    <div class="field wide"><label>À améliorer demain</label>${txtIn('improve', e.improve)}</div>
    <div class="field wide"><label>Note</label><textarea data-j="note">${h(e.note)}</textarea></div>
  </div>

  <div class="card">
    <h2>Cette semaine</h2>
    <div class="week">${week
      .map((d) => {
        const c = prayerCount(S.journal[d]);
        return `<div><i class="${c === 5 ? 'full' : c ? 'part' : ''}">${c || ''}</i>${new Date(d + 'T12:00').toLocaleDateString('fr-CA', { weekday: 'narrow' })}</div>`;
      })
      .join('')}</div>
    <div class="stats" style="margin-top:10px">
      <div class="stat"><b>${prayerStreak()}</b><span>jours 5/5 d'affilée</span></div>
      <div class="stat"><b>${avg(week.map((d) => S.journal[d]?.sleep))}</b><span>sommeil moyen (h)</span></div>
      <div class="stat"><b>${week.filter((d) => S.journal[d]?.trained).length}</b><span>entraînements</span></div>
    </div>
  </div>`;
}
const SPORTS = [
  ['gym', 'Gym', '🏋️'],
  ['course', 'Course', '🏃'],
  ['foot', 'Foot', '⚽'],
  ['velo', 'Vélo', '🚴'],
  ['natation', 'Natation', '🏊'],
  ['marche', 'Marche', '🚶'],
  ['autre', 'Autre', '✨'],
];
const KIND_TO_SPORT = { Gym: 'gym', Course: 'course', Foot: 'foot', Vélo: 'velo', Natation: 'natation', Marche: 'marche', Musculation: 'gym' };
function markSport(date, kind) {
  const e = J(date);
  const k = KIND_TO_SPORT[kind] || 'autre';
  e.sports = [...new Set([...(e.sports || []), k])];
  e.trained = true;
}
function waterCard(water, goal) {
  const pct = Math.min(100, (water / goal) * 100);
  const glasses = Math.max(1, Math.round(goal / 250));
  const done = Math.min(glasses, Math.floor(water / 250));
  const full = water >= goal;
  return `<div class="card water ${full ? 'full' : ''}">
    <h2>Eau <small>${full ? 'Objectif atteint 🎉' : `encore ${fmtN(goal - water)} ml`}</small></h2>
    <div class="wrow">
      <div class="glass" aria-hidden="true"><div class="fill" data-ak="water" data-ap="height" style="height:${pct}%"><svg class="wave" viewBox="0 0 240 14" preserveAspectRatio="none"><path d="M0 7 Q15 0 30 7 T60 7 T90 7 T120 7 T150 7 T180 7 T210 7 T240 7 V14 H0z"/></svg></div><span>${Math.round(pct)} %</span></div>
      <div class="wside">
        <div class="wbig"><b>${fmtN(water / 1000)} L</b><small>sur ${fmtN(goal / 1000)} L</small></div>
        <div class="glasses" title="1 verre = 250 ml">${Array.from({ length: glasses }, (_, i) => `<i class="${i < done ? 'on' : ''}"></i>`).join('')}</div>
        <div class="wbtns">
          <button type="button" class="wb" data-act="water" data-v="250"><b>+ Verre</b><small>250 ml</small></button>
          <button type="button" class="wb" data-act="water" data-v="500"><b>+ Bouteille</b><small>500 ml</small></button>
          <button type="button" class="wb minus" data-act="water" data-v="-250" aria-label="Retirer 250 ml">−</button>
        </div>
      </div>
    </div>
  </div>`;
}
function avg(arr) {
  const v = arr.filter((x) => typeof x === 'number');
  return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : '–';
}

// ----- Argent -----
function balance(accId) {
  const a = S.accounts.find((x) => x.id === accId);
  let b = Number(a?.opening) || 0;
  for (const t of S.tx) {
    const m = Number(t.amount) || 0;
    if (t.type === 'revenu' && t.account === accId) b += m;
    if (t.type === 'depense' && t.account === accId) b -= m;
    if (t.type === 'transfert') {
      if (t.account === accId) b -= m;
      if (t.to === accId) b += m;
    }
  }
  return b;
}
const monthKey = (iso) => iso.slice(0, 7);
function viewArgent() {
  const m = monthKey(today());
  setTitle('Argent', new Date().toLocaleDateString('fr-CA', { month: 'long', year: 'numeric' }));
  const total = S.accounts.reduce((s, a) => s + balance(a.id), 0);
  const monthTx = S.tx.filter((t) => monthKey(t.date) === m);
  const spent = monthTx.filter((t) => t.type === 'depense').reduce((s, t) => s + Number(t.amount), 0);
  const earned = monthTx.filter((t) => t.type === 'revenu').reduce((s, t) => s + Number(t.amount), 0);
  const cats = S.categories.filter((c) => c.kind === 'depense');
  const recent = [...S.tx].sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).slice(0, 30);
  const due = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next));
  return `
  <div class="card">
    <div class="muted">Solde total</div>
    <div class="big ${total < 0 ? 'neg' : ''}">${fmt$(total)}</div>
    <div class="stats" style="margin-top:10px;grid-template-columns:1fr 1fr">
      <div class="stat"><b class="pos">${fmt$(earned)}</b><span>entrées ce mois</span></div>
      <div class="stat"><b class="neg">${fmt$(spent)}</b><span>dépenses ce mois</span></div>
    </div>
    <button type="button" class="btn" style="margin-top:12px" data-act="tx-new">＋ Nouvelle transaction</button>
  </div>

  <div class="card">
    <h2>Comptes <button type="button" class="add" data-act="acc-new">＋</button></h2>
    ${S.accounts.length ? S.accounts
      .map((a) => {
        const b = balance(a.id);
        return `<div class="row" data-act="acc-edit" data-v="${a.id}"><div class="l"><div>${h(a.name)}</div><div>${h(a.kind || '')}</div></div><div class="r ${b < 0 ? 'neg' : ''}">${fmt$(b)}</div></div>`;
      })
      .join('') : '<div class="empty">Crée ton premier compte avec son solde de départ.</div>'}
  </div>

  <div class="card">
    <h2>Budgets du mois <button type="button" class="add" data-act="cat-new">＋</button></h2>
    ${cats.map((c) => {
      const s = monthTx.filter((t) => t.type === 'depense' && t.category === c.id).reduce((a, t) => a + Number(t.amount), 0);
      const b = Number(c.budget) || 0;
      const pct = b ? Math.min(100, (s / b) * 100) : 0;
      return `<div class="row" data-act="cat-edit" data-v="${c.id}" style="display:block">
        <div style="display:flex;justify-content:space-between"><span>${h(c.name)}</span><span class="${b && s > b ? 'neg' : 'muted'}">${fmt$(s)}${b ? ' / ' + fmt$(b) : ''}</span></div>
        ${b ? `<div class="bar ${s > b ? 'over' : ''}"><i style="width:${pct}%"></i></div>` : ''}
      </div>`;
    }).join('') || '<div class="empty">Aucune catégorie.</div>'}
  </div>

  <div class="card">
    <h2>Paiements récurrents <button type="button" class="add" data-act="rec-new">＋</button></h2>
    ${due.length ? due.map((r) => {
      const late = r.next <= today();
      return `<div class="row"><div class="l" data-act="rec-edit" data-v="${r.id}"><div>${h(r.name)}</div><div>${shortDate(r.next)} · ${h(freqLabel[r.freq])}</div></div>
        <div class="r">${fmt$(r.amount)}</div>${late ? `<button type="button" class="add" data-act="rec-pay" data-v="${r.id}">Payer</button>` : ''}</div>`;
    }).join('') : '<div class="empty">Loyer, abonnements, assurances…</div>'}
  </div>

  <div class="card">
    <h2>Épargne <button type="button" class="add" data-act="sav-new">＋</button></h2>
    ${S.savings.length ? S.savings.map((g) => {
      const cur = g.account ? balance(g.account) : Number(g.current) || 0;
      const pct = g.target ? Math.max(0, Math.min(100, (cur / g.target) * 100)) : 0;
      return `<div class="row" data-act="sav-edit" data-v="${g.id}" style="display:block">
        <div style="display:flex;justify-content:space-between"><span>${h(g.name)}</span><span class="muted">${fmt$(cur)} / ${fmt$(g.target)}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div></div>`;
    }).join('') : '<div class="empty">Fonds d\'urgence, voyage…</div>'}
  </div>

  <div class="card">
    <h2>Dernières transactions</h2>
    ${recent.length ? recent.map((t) => {
      const cat = S.categories.find((c) => c.id === t.category);
      const acc = S.accounts.find((a) => a.id === t.account);
      const sign = t.type === 'depense' ? '−' : t.type === 'revenu' ? '+' : '⇄';
      return `<div class="row" data-act="tx-edit" data-v="${t.id}"><div class="l"><div>${h(t.note || cat?.name || typeLabel[t.type])}</div><div>${shortDate(t.date)} · ${h(acc?.name || '?')}${cat && t.note ? ' · ' + h(cat.name) : ''}</div></div>
        <div class="r ${t.type === 'depense' ? 'neg' : t.type === 'revenu' ? 'pos' : ''}">${sign} ${fmt$(t.amount)}</div></div>`;
    }).join('') : '<div class="empty">Aucune transaction.</div>'}
  </div>`;
}
const typeLabel = { depense: 'Dépense', revenu: 'Revenu', transfert: 'Transfert' };
const freqLabel = { mensuel: 'Mensuel', hebdo: 'Hebdomadaire', '2sem': 'Aux 2 semaines', annuel: 'Annuel' };
function nextDate(iso, freq) {
  const d = new Date(iso + 'T12:00:00');
  if (freq === 'hebdo') d.setDate(d.getDate() + 7);
  else if (freq === '2sem') d.setDate(d.getDate() + 14);
  else if (freq === 'annuel') d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  return isoDay(d);
}

// ----- Santé -----
function lineChart(points) {
  if (points.length < 2) return '<div class="empty">Ajoute au moins 2 pesées pour voir la courbe.</div>';
  const W = 320, H = 150, P = 18;
  const xs = points.map((p) => new Date(p.date).getTime());
  const ys = points.map((p) => p.kg);
  const x0 = Math.min(...xs), x1 = Math.max(...xs) || x0 + 1;
  const y0 = Math.min(...ys) - 0.5, y1 = Math.max(...ys) + 0.5;
  const X = (x) => P + ((x - x0) / (x1 - x0 || 1)) * (W - 2 * P);
  const Y = (y) => H - P - ((y - y0) / (y1 - y0 || 1)) * (H - 2 * P);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(p.kg).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <path d="${d}" fill="none" stroke="var(--brand2)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    <circle cx="${X(xs[xs.length - 1])}" cy="${Y(last.kg)}" r="4" fill="var(--brand)"/>
  </svg>
  <div style="display:flex;justify-content:space-between" class="muted"><small>${shortDate(points[0].date)}</small><small>${y1 - 0.5 > y0 + 0.5 ? `${(y0 + 0.5).toFixed(1)}–${(y1 - 0.5).toFixed(1)} kg` : ''}</small><small>${shortDate(last.date)}</small></div>`;
}
function viewSante() {
  setTitle('Santé');
  const w = [...S.weights].sort((a, b) => a.date.localeCompare(b.date));
  const last = w[w.length - 1];
  const prev30 = w.filter((x) => x.date <= addDays(today(), -30)).pop();
  const hcm = Number(S.settings.heightCm);
  const bmi = last && hcm ? (last.kg / (hcm / 100) ** 2).toFixed(1) : '–';
  const wk = [...S.workouts].sort((a, b) => b.date.localeCompare(a.date));
  const weekAgo = addDays(today(), -6);
  const thisWeek = wk.filter((x) => x.date >= weekAgo);
  const meal = S.meals[today()] || {};
  const imported = S.workouts.filter((x) => x.ext).length;
  return `
  <div class="card watchc">
    <h2>Ta montre <small>COROS · Garmin</small></h2>
    <div class="muted" style="font-size:14px">Importe tes activités : sport, durée, distance, cardio, calories. Le fichier est lu dans ton appareil, rien n'est envoyé.</div>
    <button type="button" class="btn" style="margin-top:12px" data-act="watch-import">Importer des fichiers de ma montre</button>
    <div class="hint2">Formats acceptés : .fit, .gpx, .tcx, .csv ou .zip. Tu peux en choisir plusieurs d'un coup. Les doublons sont ignorés.${imported ? ` · ${imported} activité${imported > 1 ? 's' : ''} importée${imported > 1 ? 's' : ''}` : ''}</div>
    <details class="how"><summary>COROS : comment récupérer tes fichiers</summary><ol class="steps">
      <li>Dans l'app <b>COROS</b>, ouvre une activité.</li>
      <li>Touche le bouton de <b>partage / export</b> en haut à droite et choisis le format <b>.fit</b>.</li>
      <li>Enregistre-le dans <b>Fichiers</b>, puis importe-le ici.</li>
      <li>Pour tout ton historique : sur ordi, <b>training.coros.com</b> → liste d'activités → exporter.</li></ol></details>
    <details class="how"><summary>Garmin : comment récupérer tes fichiers</summary><ol class="steps">
      <li>Sur <b>connect.garmin.com</b>, ouvre une activité → roue dentée → <b>Exporter le fichier d'origine</b> (.zip). Importe le .zip tel quel.</li>
      <li>Liste <b>Activités</b> → bouton <b>Exporter CSV</b> : toutes tes activités en un seul fichier.</li>
      <li>Tout ton compte : Compte Garmin → <b>Gestion des données → Exporter tes données</b>. Garmin t'envoie un .zip par courriel ; importe-le ici.</li></ol></details>
    <div class="hint2">Les noms des menus peuvent changer selon la version de l'app de ta montre.</div>
  </div>

  <div class="card">
    <h2>Poids <button type="button" class="add" data-act="w-new">＋ Pesée</button></h2>
    <div class="stats">
      <div class="stat"><b>${last ? fmtN(last.kg) : '–'}</b><span>kg</span></div>
      <div class="stat"><b>${last && prev30 ? (last.kg - prev30.kg > 0 ? '+' : '') + fmtN(Math.round((last.kg - prev30.kg) * 10) / 10) : '–'}</b><span>sur 30 jours</span></div>
      <div class="stat"><b>${bmi}</b><span>IMC</span></div>
    </div>
    <div style="margin-top:10px">${lineChart(w.slice(-90))}</div>
    ${w.slice(-5).reverse().map((x) => `<div class="row" data-act="w-edit" data-v="${x.id}"><div class="l"><div>${shortDate(x.date)}</div></div><div class="r">${fmtN(x.kg)} kg</div></div>`).join('')}
  </div>

  <div class="card">
    <h2>Séances <button type="button" class="add" data-act="wo-new">＋ Séance</button></h2>
    <div class="stats" style="grid-template-columns:1fr 1fr">
      <div class="stat"><b>${thisWeek.length}</b><span>cette semaine</span></div>
      <div class="stat"><b>${thisWeek.reduce((s, x) => s + (Number(x.minutes) || 0), 0)}</b><span>minutes</span></div>
    </div>
    ${wk.slice(0, 20).map((x) => {
      const vol = (x.sets || []).reduce((s, st) => s + (Number(st.reps) || 0) * (Number(st.kg) || 0), 0);
      const ic = SPORTS.find((s) => s[0] === (KIND_TO_SPORT[x.kind] || 'autre'))?.[2] || '✨';
      return `<div class="row" data-act="wo-edit" data-v="${x.id}"><span class="wic">${ic}</span><div class="l"><div>${h(x.kind)}${x.ext ? ' <span class="tag">montre</span>' : ''}</div><div>${shortDate(x.date)}${x.minutes ? ' · ' + x.minutes + ' min' : ''}${x.km ? ' · ' + fmtN(x.km) + ' km' : ''}${x.hr ? ' · ' + x.hr + ' bpm' : ''}${x.kcal ? ' · ' + x.kcal + ' kcal' : ''}${vol ? ' · ' + Math.round(vol) + ' kg soulevés' : ''}</div></div><div class="r muted">›</div></div>`;
    }).join('') || '<div class="empty">Aucune séance.</div>'}
  </div>

  <div class="card">
    <h2>Nutrition (aujourd'hui) <button type="button" class="add" data-act="meal-edit">Modifier</button></h2>
    <div class="stats">
      <div class="stat"><b>${meal.kcal ?? '–'}</b><span>kcal</span></div>
      <div class="stat"><b>${meal.protein ?? '–'}</b><span>protéines (g)</span></div>
      <div class="stat"><b>${(S.journal[today()]?.water) || 0}</b><span>eau (ml)</span></div>
    </div>
    ${meal.note ? `<div class="muted" style="margin-top:8px">${h(meal.note)}</div>` : ''}
  </div>`;
}

// ----- Objectifs -----
let objTab = 'taches';
let taskFilter = 'auj';
const CHECK_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
function viewObjectifs() {
  const t = today();
  const open = S.tasks.filter((x) => !x.done);
  const late = open.filter((x) => x.due && x.due < t);
  const tod = open.filter((x) => x.due === t);
  const up = open.filter((x) => x.due && x.due > t);
  const nod = open.filter((x) => !x.due);
  const done = S.tasks.filter((x) => x.done);
  S.projects ||= [];
  setTitle('Objectifs', `${late.length + tod.length} tâche${late.length + tod.length > 1 ? 's' : ''} pour aujourd'hui · ${S.goals.length} objectif${S.goals.length > 1 ? 's' : ''}`);
  const tabs = `<div class="otabs" role="tablist">${[
    ['taches', 'Tâches', open.length],
    ['objectifs', 'Objectifs', S.goals.length],
    ['projets', 'Projets', S.projects.length],
  ]
    .map(([k, l, n]) => `<button type="button" role="tab" data-act="otab" data-v="${k}" class="${objTab === k ? 'on' : ''}">${l}<em>${n}</em></button>`)
    .join('')}</div>`;
  let body = '';
  if (objTab === 'taches') {
    const lists = { auj: [...late, ...tod], avenir: up, sans: nod, faites: done };
    const list = [...lists[taskFilter]].sort((a, b) => (a.due || '9').localeCompare(b.due || '9'));
    const row = (x) => {
      const g = S.goals.find((y) => y.id === x.goal);
      const pr = S.projects.find((y) => y.id === x.project);
      const due = x.due ? (x.due < t ? `<span class="tag late">En retard · ${shortDate(x.due)}</span>` : x.due === t ? '<span class="tag today">Aujourd\'hui</span>' : `<span class="tag">${shortDate(x.due)}</span>`) : '';
      return `<div class="trow ${x.done ? 'done' : ''}">
        <button type="button" class="tcheck ${x.done ? 'on' : ''}" data-act="task-tog" data-v="${x.id}" aria-label="${x.done ? 'Rouvrir' : 'Terminer'}">${CHECK_SVG}</button>
        <div class="tl" data-act="task-edit" data-v="${x.id}"><b>${h(x.title)}</b>${due || g || pr ? `<small>${due}${g ? ` <span class="tag">🎯 ${h(g.title)}</span>` : ''}${pr ? ` <span class="tag">📁 ${h(pr.name)}</span>` : ''}</small>` : ''}</div>
      </div>`;
    };
    const empty = {
      auj: ['🎉', "Rien pour aujourd'hui.", 'Ajoute une tâche juste au-dessus.'],
      avenir: ['🗓️', 'Rien de prévu.', 'Choisis « Demain » ou « Dans 1 sem. » en ajoutant une tâche.'],
      sans: ['📝', 'Aucune tâche sans date.', ''],
      faites: ['✅', 'Aucune tâche terminée.', ''],
    }[taskFilter];
    body = `
    <form class="quick" data-form="task">
      <input name="t" placeholder="Ajouter une tâche…" autocomplete="off" enterkeyhint="done" maxlength="140">
      <select name="d" aria-label="Échéance"><option value="0">Aujourd'hui</option><option value="1">Demain</option><option value="7">Dans 1 sem.</option><option value="">Sans date</option></select>
      <button type="submit" aria-label="Ajouter">${icon('plus', 20)}</button>
    </form>
    <div class="filters">${[
      ['auj', "Aujourd'hui", lists.auj.length],
      ['avenir', 'À venir', up.length],
      ['sans', 'Sans date', nod.length],
      ['faites', 'Faites', done.length],
    ]
      .map(([k, l, n]) => `<button type="button" data-act="tfilter" data-v="${k}" class="${taskFilter === k ? 'on' : ''}">${l} <em>${n}</em></button>`)
      .join('')}</div>
    <div class="card tlist">${list.length ? list.map(row).join('') : `<div class="estate"><i>${empty[0]}</i><b>${empty[1]}</b><small>${empty[2]}</small></div>`}</div>
    ${taskFilter === 'faites' && done.length ? '<button type="button" class="btn light" data-act="clear-done">Effacer les tâches faites</button>' : ''}`;
  } else if (objTab === 'objectifs') {
    const R = 27;
    const C = 2 * Math.PI * R;
    body = `<button type="button" class="btn addbig" data-act="goal-new">${icon('plus', 18)} Nouvel objectif</button>
    <div class="ggrid">${
      S.goals.length
        ? S.goals
            .map((g) => {
              const cur = goalCurrent(g);
              const span = (g.target ?? 0) - (g.start ?? 0);
              const pct = span ? Math.max(0, Math.min(100, ((cur - (g.start ?? 0)) / span) * 100)) : 0;
              const daysLeft = g.deadline ? Math.round((new Date(g.deadline + 'T12:00') - new Date(t + 'T12:00')) / 864e5) : null;
              return `<div class="card gcard ${pct >= 100 ? 'won' : ''}">
          <div class="gtop" data-act="goal-edit" data-v="${g.id}">
            <div class="ring"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="${R}" class="rbg"/><circle cx="32" cy="32" r="${R}" class="rfg" stroke-dasharray="${C}" data-ak="ring-${g.id}" data-ap="stroke-dashoffset" style="stroke-dashoffset:${C * (1 - pct / 100)}"/></svg><span>${Math.round(pct)}%</span></div>
            <div class="gt"><b>${h(g.title)}</b><small>${fmtN(cur)} / ${fmtN(g.target)} ${h(g.unit || '')}</small>${daysLeft != null ? `<small class="${daysLeft < 0 ? 'neg' : ''}">${daysLeft < 0 ? 'échéance dépassée' : daysLeft === 0 ? "échéance aujourd'hui" : `encore ${daysLeft} j`}</small>` : ''}</div>
          </div>
          <div class="gbtns">
            <button type="button" data-act="goal-step" data-v="${g.id}" data-f="-1" aria-label="Moins 1">−1</button>
            <button type="button" data-act="goal-step" data-v="${g.id}" data-f="1" class="pri" aria-label="Plus 1">+1</button>
            <button type="button" data-act="goal-prog" data-v="${g.id}">Saisir</button>
          </div>
        </div>`;
            })
            .join('')
        : `<div class="card"><div class="estate"><i>🎯</i><b>Aucun objectif.</b><small>Ex. : lire 12 livres, perdre 5 kg, épargner 3 000 $.</small></div></div>`
    }</div>`;
  } else {
    body = `<button type="button" class="btn addbig" data-act="proj-new">${icon('plus', 18)} Nouveau projet</button>
    <div class="card tlist">${
      S.projects.length
        ? S.projects
            .map((p) => {
              const ts = S.tasks.filter((x) => x.project === p.id);
              const d = ts.filter((x) => x.done).length;
              const st = { Idée: 'p', 'En cours': 'b', 'En pause': 'o', Terminé: 'g' }[p.status] || 'n';
              return `<div class="trow" data-act="proj-edit" data-v="${p.id}"><span class="pav">📁</span><div class="tl"><b>${h(p.name)}</b><small><span class="pill ${st}">${h(p.status || '')}</span> ${ts.length ? `${d}/${ts.length} tâches` : 'aucune tâche'}</small>${ts.length ? `<div class="bar"><i data-ak="pj-${p.id}" data-ap="width" style="width:${(d / ts.length) * 100}%"></i></div>` : ''}</div><span class="muted">›</span></div>`;
            })
            .join('')
        : '<div class="estate"><i>📁</i><b>Aucun projet.</b><small>Regroupe des tâches sous un projet (déménagement, lancement…).</small></div>'
    }</div>`;
  }
  return `<div class="obj">${tabs}${body}</div>`;
}
let showDone = false;
const fmtN = (n) => (n == null ? '–' : Number(n).toLocaleString('fr-CA', { maximumFractionDigits: 2 }));
function goalCurrent(g) {
  const p = [...(g.progress || [])].sort((a, b) => a.date.localeCompare(b.date));
  return p.length ? p[p.length - 1].value : g.start ?? 0;
}

// ----- Réglages -----
function viewReglages() {
  setTitle('Réglages', 'Tout est chiffré et reste sur cet appareil');
  return `
  <div class="card">
    <h2>Habitudes <button type="button" class="add" data-act="habit-new">＋</button></h2>
    ${S.habits.map((x) => `<div class="row"><div class="l"><div>${h(x.name)}</div></div><button type="button" class="add" data-act="habit-del" data-v="${x.id}">Retirer</button></div>`).join('') || '<div class="empty">Aucune habitude.</div>'}
  </div>
  <div class="card">
    <h2>Profil</h2>
    <div class="field"><label>Ton prénom (affiché en haut)</label><input type="text" data-sett="name" value="${h(S.settings.name || '')}" placeholder="Prénom"></div>
    <div class="field"><label>Taille (cm), pour l'IMC</label><input type="number" inputmode="decimal" data-set="heightCm" value="${S.settings.heightCm ?? ''}"></div>
    <div class="field"><label>Objectif d'eau (ml)</label><input type="number" inputmode="numeric" data-set="waterGoal" value="${S.settings.waterGoal ?? ''}"></div>
  </div>
  <div class="card">
    <h2>Sauvegarde</h2>
    <div class="muted" style="font-size:14px">Crée un fichier chiffré (ton code est nécessaire pour le rouvrir). Range-le dans Fichiers ou iCloud. Fais-le chaque semaine.</div>
    <div class="btns"><button type="button" class="btn" data-act="export">Sauvegarder</button><button type="button" class="btn light" data-act="import">Restaurer</button></div>
    <div class="muted" style="font-size:13px;margin-top:8px">Dernière sauvegarde : ${S.settings.lastBackup ? longDate(S.settings.lastBackup) : 'jamais'}</div>
    <div class="muted" style="font-size:13px;margin-top:4px">LIFE OS ${APP_VERSION} · ${isStandalone() ? 'app installée' : 'ouverte dans le navigateur'} · mises à jour automatiques</div>
  </div>
  <div class="card">
    <h2>Utiliser sur un autre appareil</h2>
    <div class="muted" style="font-size:14px">Ordi, iPad ou nouveau téléphone : même lien, mêmes données, toujours chiffrées.</div>
    <ol class="steps">
      <li>Ici, touche <b>Sauvegarder</b> : un fichier chiffré est créé.</li>
      <li>Envoie ce fichier sur l'autre appareil (AirDrop, iCloud Drive, courriel à toi-même).</li>
      <li>Sur l'autre appareil, ouvre <b>mxmoza.github.io/lifeos-pocket</b> puis touche <b>Restaurer</b> sur le premier écran et entre ton code.</li>
    </ol>
    <div class="note">Les appareils ne se synchronisent pas tout seuls, car rien ne passe par un serveur. Pour reprendre les changements de l'autre côté, refais une sauvegarde puis une restauration.</div>
    <div class="btns"><button type="button" class="btn" data-act="export">Sauvegarder</button><button type="button" class="btn light" data-act="import">Restaurer un fichier</button></div>
  </div>
  <div class="card">
    <h2>Sécurité</h2>
    <div class="btns"><button type="button" class="btn light" data-act="lock">Verrouiller</button><button type="button" class="btn light" data-act="pin">Changer le code</button></div>
    <div class="btns" style="grid-template-columns:1fr"><button type="button" class="btn danger" data-act="wipe">Tout effacer</button></div>
    <div class="muted" style="font-size:13px;margin-top:8px">L'app se verrouille seule après 1 minute en arrière-plan. Sans ton code, personne ne peut lire tes données, même avec le téléphone.</div>
  </div>`;
}

// ---------- Formulaires (feuille du bas) ----------
function sheet({ title, fields, onSave, onDelete, saveLabel = 'Enregistrer' }) {
  const f = $('#sheetForm');
  f.innerHTML = `<h3>${h(title)}</h3>${fields
    .map((x) => {
      const id = 'f_' + x.name;
      let input;
      if (x.type === 'select')
        input = `<select id="${id}" name="${x.name}">${x.options.map(([v, l]) => `<option value="${h(v)}" ${String(x.value ?? '') === String(v) ? 'selected' : ''}>${h(l)}</option>`).join('')}</select>`;
      else if (x.type === 'textarea') input = `<textarea id="${id}" name="${x.name}">${h(x.value)}</textarea>`;
      else
        input = `<input id="${id}" name="${x.name}" type="${x.type || 'text'}" ${x.type === 'number' ? `inputmode="decimal" step="${x.step || 'any'}"` : ''} value="${h(x.value)}" ${x.required ? 'required' : ''} placeholder="${h(x.ph || '')}">`;
      return `<div class="f"><label for="${id}">${h(x.label)}</label>${input}</div>`;
    })
    .join('')}
    <div class="btns">${onDelete ? '<button type="button" class="btn danger" data-sheet="del">Supprimer</button>' : '<button type="button" class="btn light" data-sheet="cancel">Annuler</button>'}<button type="submit" class="btn">${h(saveLabel)}</button></div>`;
  f.onsubmit = (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f).entries());
    for (const x of fields) if (x.type === 'number') v[x.name] = num(v[x.name]);
    if (onSave(v) === false) return;
    $('#sheet').close();
    save();
    render();
  };
  f.onclick = (e) => {
    const a = e.target.dataset.sheet;
    if (a === 'cancel') $('#sheet').close();
    if (a === 'del' && confirm('Supprimer ?')) {
      onDelete();
      $('#sheet').close();
      save();
      render();
    }
  };
  $('#sheet').showModal();
}
function info(title, html) {
  const f = $('#sheetForm');
  f.innerHTML = `<h3>${h(title)}</h3>${html}<div class="btns" style="grid-template-columns:1fr"><button type="button" class="btn" data-sheet="cancel">Fermer</button></div>`;
  f.onsubmit = (e) => e.preventDefault();
  f.onclick = (e) => {
    if (e.target.dataset.sheet === 'cancel') $('#sheet').close();
  };
  $('#sheet').showModal();
}
const accOpts = () => S.accounts.map((a) => [a.id, a.name]);
const byId = (list, id) => list.find((x) => x.id === id);
const remove = (list, id) => list.splice(list.findIndex((x) => x.id === id), 1);

const forms = {
  tx(t) {
    if (!S.accounts.length) return toast("Crée d'abord un compte");
    const isNew = !t;
    t ||= { date: today(), type: 'depense', account: S.accounts[0].id };
    sheet({
      title: isNew ? 'Nouvelle transaction' : 'Transaction',
      fields: [
        { name: 'type', label: 'Type', type: 'select', value: t.type, options: Object.entries(typeLabel) },
        { name: 'amount', label: 'Montant ($, toujours positif)', type: 'number', value: t.amount, required: true, step: '0.01' },
        { name: 'date', label: 'Date', type: 'date', value: t.date, required: true },
        { name: 'account', label: 'Compte', type: 'select', value: t.account, options: accOpts() },
        { name: 'to', label: 'Vers le compte (transfert)', type: 'select', value: t.to, options: [['', '—'], ...accOpts()] },
        { name: 'category', label: 'Catégorie', type: 'select', value: t.category, options: [['', '—'], ...S.categories.map((c) => [c.id, `${c.name} (${c.kind === 'revenu' ? 'revenu' : 'dépense'})`])] },
        { name: 'note', label: 'Description', value: t.note, ph: 'Ex. : IGA' },
      ],
      onSave(v) {
        if (!(v.amount > 0)) return toast('Montant invalide'), false;
        if (v.type === 'transfert' && (!v.to || v.to === v.account)) return toast('Choisis un autre compte de destination'), false;
        if (v.type !== 'transfert') v.to = '';
        if (isNew) S.tx.push({ id: uid(), ...v });
        else Object.assign(t, v);
      },
      onDelete: isNew ? null : () => remove(S.tx, t.id),
    });
  },
  acc(a) {
    const isNew = !a;
    a ||= {};
    sheet({
      title: isNew ? 'Nouveau compte' : a.name,
      fields: [
        { name: 'name', label: 'Nom', value: a.name, required: true, ph: 'Ex. : Desjardins chèque' },
        { name: 'kind', label: 'Type', type: 'select', value: a.kind, options: ['Chèque', 'Épargne', 'Carte de crédit', 'Comptant', 'Placement', 'Prêt'].map((x) => [x, x]) },
        { name: 'opening', label: 'Solde de départ ($, négatif pour une dette)', type: 'number', value: a.opening ?? 0, step: '0.01' },
      ],
      onSave(v) {
        if (isNew) S.accounts.push({ id: uid(), ...v });
        else Object.assign(a, v);
      },
      onDelete: isNew
        ? null
        : () => {
            if (S.tx.some((t) => t.account === a.id || t.to === a.id)) return toast('Ce compte a des transactions');
            remove(S.accounts, a.id);
          },
    });
  },
  cat(c) {
    const isNew = !c;
    c ||= { kind: 'depense' };
    sheet({
      title: isNew ? 'Nouvelle catégorie' : c.name,
      fields: [
        { name: 'name', label: 'Nom', value: c.name, required: true },
        { name: 'kind', label: 'Type', type: 'select', value: c.kind, options: [['depense', 'Dépense'], ['revenu', 'Revenu']] },
        { name: 'budget', label: 'Budget mensuel ($, optionnel)', type: 'number', value: c.budget, step: '0.01' },
      ],
      onSave(v) {
        if (isNew) S.categories.push({ id: uid(), ...v });
        else Object.assign(c, v);
      },
      onDelete: isNew ? null : () => remove(S.categories, c.id),
    });
  },
  rec(r) {
    const isNew = !r;
    r ||= { freq: 'mensuel', next: today(), account: S.accounts[0]?.id };
    sheet({
      title: isNew ? 'Paiement récurrent' : r.name,
      fields: [
        { name: 'name', label: 'Nom', value: r.name, required: true, ph: 'Ex. : Loyer' },
        { name: 'amount', label: 'Montant ($)', type: 'number', value: r.amount, required: true, step: '0.01' },
        { name: 'freq', label: 'Fréquence', type: 'select', value: r.freq, options: Object.entries(freqLabel) },
        { name: 'next', label: 'Prochaine échéance', type: 'date', value: r.next, required: true },
        { name: 'account', label: 'Compte', type: 'select', value: r.account, options: [['', '—'], ...accOpts()] },
        { name: 'category', label: 'Catégorie', type: 'select', value: r.category, options: [['', '—'], ...S.categories.filter((c) => c.kind === 'depense').map((c) => [c.id, c.name])] },
      ],
      onSave(v) {
        if (isNew) S.recurring.push({ id: uid(), ...v });
        else Object.assign(r, v);
      },
      onDelete: isNew ? null : () => remove(S.recurring, r.id),
    });
  },
  sav(g) {
    const isNew = !g;
    g ||= {};
    sheet({
      title: isNew ? "Objectif d'épargne" : g.name,
      fields: [
        { name: 'name', label: 'Nom', value: g.name, required: true },
        { name: 'target', label: 'Montant visé ($)', type: 'number', value: g.target, required: true, step: '0.01' },
        { name: 'account', label: 'Suit le solde du compte', type: 'select', value: g.account, options: [['', '— (montant manuel)'], ...accOpts()] },
        { name: 'current', label: 'Montant actuel (si aucun compte)', type: 'number', value: g.current, step: '0.01' },
      ],
      onSave(v) {
        if (isNew) S.savings.push({ id: uid(), ...v });
        else Object.assign(g, v);
      },
      onDelete: isNew ? null : () => remove(S.savings, g.id),
    });
  },
  debt(d) {
    const isNew = !d;
    d ||= {};
    sheet({
      title: isNew ? 'Dette' : d.name,
      fields: [
        { name: 'name', label: 'Nom', value: d.name, required: true, ph: 'Ex. : Prêt auto' },
        { name: 'start', label: 'Montant de départ ($)', type: 'number', value: d.start, required: true, step: '0.01' },
        { name: 'account', label: 'Suit le solde du compte (prêt / carte)', type: 'select', value: d.account, options: [['', '— (montant manuel)'], ...accOpts()] },
        { name: 'left', label: 'Reste à payer (si aucun compte)', type: 'number', value: d.left, step: '0.01' },
        { name: 'rate', label: 'Taux (%)', type: 'number', value: d.rate, step: '0.01' },
      ],
      onSave(v) {
        if (isNew) S.debts.push({ id: uid(), ...v });
        else Object.assign(d, v);
      },
      onDelete: isNew ? null : () => remove(S.debts, d.id),
    });
  },
  w(x) {
    const isNew = !x;
    x ||= { date: today() };
    sheet({
      title: isNew ? 'Nouvelle pesée' : 'Pesée',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: x.date, required: true },
        { name: 'kg', label: 'Poids (kg)', type: 'number', value: x.kg, required: true, step: '0.1' },
      ],
      onSave(v) {
        if (!(v.kg > 0)) return toast('Poids invalide'), false;
        if (isNew) S.weights.push({ id: uid(), ...v });
        else Object.assign(x, v);
      },
      onDelete: isNew ? null : () => remove(S.weights, x.id),
    });
  },
  wo(x) {
    const isNew = !x;
    x ||= { date: today(), kind: 'Gym', sets: [] };
    const kinds = ['Gym', 'Course', 'Foot', 'Vélo', 'Natation', 'Marche', 'Autre'];
    if (x.kind && !kinds.includes(x.kind)) kinds.push(x.kind);
    const setsTxt = (x.sets || []).map((s) => `${s.ex} ${s.reps}x${s.kg}`).join('\n');
    sheet({
      title: isNew ? 'Nouvelle séance' : 'Séance',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: x.date, required: true },
        { name: 'kind', label: 'Type', type: 'select', value: x.kind, options: kinds.map((k) => [k, k]) },
        { name: 'minutes', label: 'Durée (min)', type: 'number', value: x.minutes, step: '1' },
        { name: 'sets', label: 'Séries, une par ligne : exercice reps x kg (ex. Squat 8x60)', type: 'textarea', value: setsTxt },
        { name: 'note', label: 'Note', value: x.note },
      ],
      onSave(v) {
        v.sets = String(v.sets || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            const m = l.match(/^(.*?)\s*(\d+)\s*[x×]\s*([\d.,]+)\s*(kg)?$/i);
            return m ? { ex: m[1].trim(), reps: Number(m[2]), kg: Number(m[3].replace(',', '.')) } : { ex: l, reps: 0, kg: 0 };
          });
        if (isNew) S.workouts.push({ id: uid(), ...v });
        else Object.assign(x, v);
        if (v.date) markSport(v.date, v.kind);
      },
      onDelete: isNew ? null : () => remove(S.workouts, x.id),
    });
  },
  meal() {
    const m = (S.meals[today()] ||= {});
    sheet({
      title: "Nutrition d'aujourd'hui",
      fields: [
        { name: 'kcal', label: 'Calories', type: 'number', value: m.kcal, step: '1' },
        { name: 'protein', label: 'Protéines (g)', type: 'number', value: m.protein, step: '1' },
        { name: 'note', label: 'Repas', type: 'textarea', value: m.note },
      ],
      onSave(v) {
        Object.assign(m, v);
      },
    });
  },
  task(x) {
    const isNew = !x;
    x ||= { due: today() };
    sheet({
      title: isNew ? 'Nouvelle tâche' : 'Tâche',
      fields: [
        { name: 'title', label: 'Tâche', value: x.title, required: true },
        { name: 'due', label: 'Échéance', type: 'date', value: x.due },
        { name: 'goal', label: 'Objectif lié', type: 'select', value: x.goal, options: [['', '—'], ...S.goals.map((g) => [g.id, g.title])] },
        { name: 'project', label: 'Projet', type: 'select', value: x.project, options: [['', '—'], ...(S.projects || []).map((p) => [p.id, p.name])] },
      ],
      onSave(v) {
        if (isNew) S.tasks.push({ id: uid(), done: false, ...v });
        else Object.assign(x, v);
      },
      onDelete: isNew ? null : () => remove(S.tasks, x.id),
    });
  },
  goal(g) {
    const isNew = !g;
    g ||= { start: 0 };
    sheet({
      title: isNew ? 'Nouvel objectif' : g.title,
      fields: [
        { name: 'title', label: 'Objectif', value: g.title, required: true, ph: 'Ex. : Lire 12 livres' },
        { name: 'start', label: 'Valeur de départ', type: 'number', value: g.start },
        { name: 'target', label: 'Valeur visée', type: 'number', value: g.target, required: true },
        { name: 'unit', label: 'Unité', value: g.unit, ph: 'livres, kg, $…' },
        { name: 'deadline', label: 'Date limite', type: 'date', value: g.deadline },
      ],
      onSave(v) {
        if (isNew) S.goals.push({ id: uid(), progress: [], ...v });
        else Object.assign(g, v);
      },
      onDelete: isNew ? null : () => remove(S.goals, g.id),
    });
  },
  prog(g) {
    sheet({
      title: `Avancement : ${g.title}`,
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today(), required: true },
        { name: 'value', label: `Nouvelle valeur (actuelle : ${fmtN(goalCurrent(g))})`, type: 'number', required: true },
      ],
      onSave(v) {
        (g.progress ||= []).push({ id: uid(), ...v });
      },
    });
  },
  proj(p) {
    const isNew = !p;
    p ||= { status: 'En cours' };
    sheet({
      title: isNew ? 'Nouveau projet' : p.name,
      fields: [
        { name: 'name', label: 'Nom', value: p.name, required: true },
        { name: 'status', label: 'Statut', type: 'select', value: p.status, options: ['Idée', 'En cours', 'En pause', 'Terminé'].map((s) => [s, s]) },
      ],
      onSave(v) {
        S.projects ||= [];
        if (isNew) S.projects.push({ id: uid(), ...v });
        else Object.assign(p, v);
      },
      onDelete: isNew ? null : () => remove(S.projects, p.id),
    });
  },
  habit() {
    sheet({
      title: 'Nouvelle habitude',
      fields: [{ name: 'name', label: 'Nom', required: true, ph: 'Ex. : Lecture 20 min' }],
      onSave(v) {
        S.habits.push({ id: uid(), name: v.name });
      },
    });
  },
};

// ---------- Actions ----------
$('#view').addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const { act, f, v } = el.dataset;
  bumpKey = actKey(el);
  switch (act) {
    case 'otab':
      objTab = v;
      return go('objectifs');
    case 'tfilter':
      taskFilter = v;
      return render();
    case 'goal-step': {
      const g = byId(S.goals, v);
      (g.progress ||= []).push({ id: uid(), date: today(), value: Math.round((goalCurrent(g) + Number(f)) * 100) / 100 });
      save();
      return render();
    }
    case 'watch-import':
      return $('#watchFile').click();
    case 'install':
      if (!installEvt) return;
      installEvt.prompt();
      installEvt.userChoice.finally(() => {
        installEvt = null;
        render();
      });
      return;
    case 'install-hide':
      S.settings.installHidden = true;
      save();
      return render();
    case 'go':
      return go(v);
    case 'flow-mode':
      flowMode = v;
      flowSel = null;
      return render();
    case 'flow-type':
      flowType = flowType === 'depense' ? 'revenu' : 'depense';
      return render();
    case 'flow-sel':
      flowSel = Number(v);
      return render();
    case 'cal': {
      const [Y, M] = (calMonth || today().slice(0, 7)).split('-').map(Number);
      const d = new Date(Y, M - 1 + Number(v), 1);
      calMonth = isoDay(d).slice(0, 7);
      return render();
    }
    case 'calday':
      day = v;
      return go('jour');
    case 'askq':
      askA = answer(v);
      return render();
    case 'report':
      return report();
  }
  const e0 = J();
  switch (act) {
    case 'day':
      day = addDays(day, Number(v));
      return render();
    case 'tog':
      e0[f] = !e0[f];
      break;
    case 'seg':
      e0[f] = e0[f] === Number(v) ? null : Number(v);
      break;
    case 'water':
      e0.water = Math.max(0, (e0.water || 0) + Number(v));
      if (Number(v) > 0 && e0.water >= (S.settings.waterGoal || 2000) && e0.water - Number(v) < (S.settings.waterGoal || 2000)) toast('Objectif d\'eau atteint 🎉');
      break;
    case 'sport': {
      const s = new Set(e0.sports || []);
      s.has(v) ? s.delete(v) : s.add(v);
      e0.sports = [...s];
      e0.trained = e0.sports.length > 0;
      break;
    }
    case 'habit': {
      const s = new Set(e0.habits || []);
      s.has(v) ? s.delete(v) : s.add(v);
      e0.habits = [...s];
      break;
    }
    case 'tx-new': return forms.tx();
    case 'tx-edit': return forms.tx(byId(S.tx, v));
    case 'acc-new': return forms.acc();
    case 'acc-edit': return forms.acc(byId(S.accounts, v));
    case 'cat-new': return forms.cat();
    case 'cat-edit': return forms.cat(byId(S.categories, v));
    case 'rec-new': return forms.rec();
    case 'rec-edit': return forms.rec(byId(S.recurring, v));
    case 'rec-pay': {
      const r = byId(S.recurring, v);
      if (!r.account) return toast('Choisis un compte pour ce paiement'), forms.rec(r);
      S.tx.push({ id: uid(), date: r.next, type: 'depense', amount: r.amount, account: r.account, to: '', category: r.category || '', note: r.name });
      r.next = nextDate(r.next, r.freq);
      toast('Payé ✓');
      break;
    }
    case 'sav-new': return forms.sav();
    case 'sav-edit': return forms.sav(byId(S.savings, v));
    case 'debt-new': return forms.debt();
    case 'debt-edit': return forms.debt(byId(S.debts, v));
    case 'w-new': return forms.w();
    case 'w-edit': return forms.w(byId(S.weights, v));
    case 'wo-new': return forms.wo();
    case 'wo-edit': return forms.wo(byId(S.workouts, v));
    case 'meal-edit': return forms.meal();
    case 'task-new': return forms.task();
    case 'task-edit': return forms.task(byId(S.tasks, v));
    case 'task-tog': {
      const t = byId(S.tasks, v);
      t.done = !t.done;
      break;
    }
    case 'show-done':
      showDone = !showDone;
      return render();
    case 'clear-done':
      if (!confirm('Effacer toutes les tâches faites ?')) return;
      S.tasks = S.tasks.filter((x) => !x.done);
      break;
    case 'goal-new': return forms.goal();
    case 'goal-edit': return forms.goal(byId(S.goals, v));
    case 'goal-prog': return forms.prog(byId(S.goals, v));
    case 'proj-new': return forms.proj();
    case 'proj-edit': return forms.proj(byId(S.projects, v));
    case 'habit-new': return forms.habit();
    case 'habit-del':
      if (!confirm('Retirer cette habitude ?')) return;
      remove(S.habits, v);
      break;
    case 'export': return exportBackup();
    case 'import': return $('#importFile').click();
    case 'lock': return showLock();
    case 'pin': return changePin();
    case 'wipe': return wipe();
    default:
      return;
  }
  save();
  render();
});
$('#view').addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'dayPick' && el.value) {
    day = el.value;
    return render();
  }
  if (el.dataset.j) {
    const f = el.dataset.j;
    J()[f] = el.type === 'number' ? num(el.value) : el.value;
    save();
    if (['work', 'food'].includes(f)) render();
  }
  if (el.dataset.set) {
    S.settings[el.dataset.set] = num(el.value);
    save();
  }
  if (el.dataset.sett) {
    S.settings[el.dataset.sett] = el.value.trim();
    save();
    drawHeader();
  }
  if (el.dataset.ui === 'donut') {
    donutDays = Number(el.value);
    render();
  }
});
$('#view').addEventListener('submit', (e) => {
  if (e.target.dataset.form === 'task') {
    e.preventDefault();
    const title = e.target.t.value.trim();
    if (!title) return e.target.t.focus();
    const d = e.target.d.value;
    S.tasks.push({ id: uid(), title, due: d === '' ? '' : addDays(today(), Number(d)), done: false, goal: '', project: '' });
    taskFilter = d === '' ? 'sans' : d === '0' ? 'auj' : 'avenir';
    save();
    render();
    $('#view .quick input')?.focus();
    return toast('Tâche ajoutée ✓');
  }
  if (e.target.dataset.form !== 'ask') return;
  e.preventDefault();
  const q = e.target.q.value.trim();
  if (!q) return;
  askA = answer(q);
  render();
});
$('#view').addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.j && el.type !== 'number') {
    J()[el.dataset.j] = el.value;
    save();
  }
});

// ---------- Sauvegarde / restauration ----------
async function exportBackup() {
  S.settings.lastBackup = today();
  await flush();
  const vault = await kvGet('vault');
  const name = `lifeos-${today()}.json`;
  const file = new File([JSON.stringify(vault)], name, { type: 'application/json' });
  hiddenAt = 0;
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Sauvegarde LIFE OS' });
      toast('Sauvegarde créée');
      return render();
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('Sauvegarde créée');
  render();
}
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let vault;
  try {
    vault = JSON.parse(await file.text());
    if (vault.app !== 'lifeos' || !vault.ct) throw new Error();
  } catch {
    return toast("Ce fichier n'est pas une sauvegarde LIFE OS");
  }
  if (!S) {
    // Écran de verrou, aucun coffre ici : la sauvegarde devient le coffre de cet appareil.
    if (await kvGet('vault')) return toast('Déverrouille d\'abord, puis restaure depuis Réglages');
    const pin = prompt('Code utilisé sur ton autre appareil (6 chiffres)');
    if (!pin) return;
    try {
      const r = await open(vault, pin);
      S = normalize(r.data);
      KEY = r.key;
      SALT = r.salt;
      await flush();
      await kvSet('lockmeta', { fails: 0, until: 0 });
      enter();
      toast('Restauré ✓ Ton code est le même que sur l\'autre appareil');
    } catch {
      toast('Code incorrect pour cette sauvegarde');
    }
    return;
  }
  const pin = prompt('Code de cette sauvegarde (6 chiffres)');
  if (!pin) return;
  try {
    const r = await open(vault, pin);
    if (!confirm('Remplacer toutes les données actuelles par cette sauvegarde ?')) return;
    S = normalize(r.data);
    KEY = r.key;
    SALT = r.salt;
    await flush();
    toast('Restauré ✓ (le code est celui de la sauvegarde)');
    render();
  } catch {
    toast('Code incorrect pour cette sauvegarde');
  }
});

async function changePin() {
  const cur = prompt('Code actuel');
  if (!cur) return;
  try {
    await open(await kvGet('vault'), cur);
  } catch {
    return toast('Code actuel incorrect');
  }
  const a = prompt('Nouveau code (6 chiffres)');
  if (!a || !/^\d{6}$/.test(a)) return toast('Le code doit avoir 6 chiffres');
  if (prompt('Confirme le nouveau code') !== a) return toast('Les codes ne correspondent pas');
  SALT = crypto.getRandomValues(new Uint8Array(16));
  KEY = await deriveKey(a, SALT);
  await flush();
  toast('Code changé ✓');
}

async function wipe() {
  if (!confirm('Effacer TOUTES les données de ce téléphone ? Impossible à annuler sans sauvegarde.')) return;
  if (prompt('Écris EFFACER pour confirmer') !== 'EFFACER') return;
  S = null;
  KEY = null;
  await kvSet('vault', undefined);
  await kvSet('lockmeta', undefined);
  showLock();
}

$('#restoreBtn').addEventListener('click', () => $('#importFile').click());

// ---------- Démarrage ----------
// Import des montres
$('#watchFile').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length || !S) return;
  hiddenAt = 0;
  toast('Lecture des fichiers…');
  let res;
  try {
    res = await WatchImport.read(files);
  } catch {
    return toast('Impossible de lire ces fichiers');
  }
  const seen = new Set(S.workouts.map((x) => x.ext).filter(Boolean));
  let added = 0;
  let dup = 0;
  for (const a of res.acts.sort((x, y) => x.start - y.start)) {
    const ext = `${Math.round(a.start.getTime() / 60000)}|${a.kind}`;
    if (seen.has(ext)) {
      dup++;
      continue;
    }
    seen.add(ext);
    const date = isoDay(a.start);
    S.workouts.push({ id: uid(), ext, date, kind: a.kind, minutes: a.minutes, km: a.km, hr: a.hr, maxHr: a.maxHr, kcal: a.kcal, sets: [], note: '' });
    markSport(date, a.kind);
    added++;
  }
  S.settings.lastWatchImport = today();
  save();
  render();
  info(
    'Import de la montre',
    `<div class="rep"><div><small>Activités ajoutées</small><b class="pos">${added}</b></div><div><small>Déjà présentes</small><b>${dup}</b></div></div>
    ${res.bad.length ? `<div class="note">Fichiers non reconnus (${res.bad.length}) : ${h(res.bad.slice(0, 5).join(', '))}${res.bad.length > 5 ? '…' : ''}</div>` : ''}
    ${res.empty && !added && !dup ? '<div class="note">Certains fichiers ne contenaient aucune activité (ex. données de sommeil ou de pas).</div>' : ''}`,
  );
});

// Pas de zoom par pincement ni par double tap (iOS)
['gesturestart', 'gesturechange'].forEach((t) => document.addEventListener(t, (e) => e.preventDefault(), { passive: false }));

// Animation derrière chaque bouton touché
const FX_SEL = 'button, [data-act], .linkbtn';
document.addEventListener('pointerdown', (e) => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const el = e.target.closest(FX_SEL);
  if (!el || el.disabled) return;
  const r = el.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 1.6;
  const fx = document.createElement('span');
  fx.className = 'fx';
  fx.style.cssText = `left:${e.clientX - size / 2}px;top:${e.clientY - size / 2}px;width:${size}px;height:${size}px`;
  document.body.appendChild(fx);
  fx.addEventListener('animationend', () => fx.remove());
  if (navigator.vibrate) navigator.vibrate(6);
});

// Mises à jour automatiques
const APP_VERSION = '3.0';
if ('serviceWorker' in navigator) {
  let hadCtrl = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadCtrl) return (hadCtrl = true);
    if (!S && !lockState.entry) location.reload();
    else toast('Nouvelle version installée ✓');
  });
  navigator.serviceWorker
    .register('sw.js')
    .then((reg) => document.addEventListener('visibilitychange', () => !document.hidden && reg.update().catch(() => {})))
    .catch(() => {});
}
showLock();
