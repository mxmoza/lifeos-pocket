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
let tab = 'jour';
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
$('#pad').addEventListener('click', async (e) => {
  const k = e.target.closest('button')?.dataset.k;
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
});

function enter() {
  $('#lock').classList.add('hidden');
  $('#app').classList.remove('hidden');
  day = today();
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

// ---------- Rendu ----------
const TABS = [
  ['jour', '📓', "Aujourd'hui"],
  ['argent', '💰', 'Argent'],
  ['sante', '💪', 'Santé'],
  ['objectifs', '🎯', 'Objectifs'],
  ['reglages', '⚙️', 'Réglages'],
];
function render() {
  if (!S) return;
  $('#nav').innerHTML = TABS.map(
    ([id, ic, label]) => `<button type="button" data-tab="${id}" class="${tab === id ? 'on' : ''}"><b>${ic}</b>${label}</button>`,
  ).join('');
  const views = { jour: viewJour, argent: viewArgent, sante: viewSante, objectifs: viewObjectifs, reglages: viewReglages };
  const y = window.scrollY;
  $('#view').innerHTML = views[tab]();
  window.scrollTo(0, y);
}
$('#nav').addEventListener('click', (e) => {
  const t = e.target.closest('button')?.dataset.tab;
  if (!t) return;
  tab = t;
  render();
  window.scrollTo(0, 0);
});
function setTitle(t, sub = '') {
  $('#title').textContent = t;
  $('#subtitle').textContent = sub;
}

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
  return `
  <div class="datebar">
    <button type="button" data-act="day" data-v="-1">‹</button>
    <input type="date" id="dayPick" value="${day}">
    <button type="button" data-act="day" data-v="1">›</button>
  </div>

  <div class="card">
    <h2>🕌 Prières <small>${pc}/5</small></h2>
    <div class="prayers">${PRAYERS.map(
      ([k, n, ic]) => `<button type="button" data-act="tog" data-f="${k}" class="${e[k] ? 'on' : ''}"><i>${ic}</i>${n}</button>`,
    ).join('')}</div>
    <div class="field" style="margin-top:8px"><label>📖 Coran (min)</label>${numIn('quran', e.quran, '1')}</div>
  </div>

  <div class="card">
    <h2>🌅 Matin</h2>
    <div class="field"><label>Humeur</label>${seg('mood', e.mood)}</div>
    <div class="field"><label>Sommeil (h)</label>${numIn('sleep', e.sleep, '0.25')}</div>
    <div class="field"><label>Qualité du sommeil</label>${seg('sleepQ', e.sleepQ)}</div>
    <div class="field wide"><label>Priorité du jour</label>${txtIn('priority', e.priority, 'La chose la plus importante')}</div>
  </div>

  <div class="card">
    <h2>💪 Corps</h2>
    <div class="field"><label>Entraînement fait</label>${sw('trained', e.trained)}</div>
    <div class="field"><label>Cardio (min)</label>${numIn('cardio', e.cardio, '1')}</div>
    <div class="field"><label>💧 Eau <span class="muted">${water} / ${goal} ml</span></label>
      <button type="button" class="add" data-act="water" data-v="-250">−</button>
      <button type="button" class="add" data-act="water" data-v="250">+250</button></div>
    <div class="bar"><i style="width:${Math.min(100, (water / goal) * 100)}%"></i></div>
    <div class="field" style="margin-top:6px"><label>Alimentation</label>${seg('food', e.food)}</div>
    ${e.food && e.food <= 2 ? `<div class="field wide"><label>Ce qui a coincé</label>${txtIn('foodNote', e.foodNote)}</div>` : ''}
    <div class="field"><label>Écrans coupés 30 min avant</label>${sw('screens', e.screens)}</div>
  </div>

  <div class="card">
    <h2>🔁 Habitudes <small>${(e.habits || []).filter((id) => S.habits.some((x) => x.id === id)).length}/${S.habits.length}</small></h2>
    ${S.habits.length ? `<div class="chips">${S.habits
      .map((x) => `<button type="button" class="chip ${(e.habits || []).includes(x.id) ? 'on' : ''}" data-act="habit" data-v="${x.id}">${h(x.name)}</button>`)
      .join('')}</div>` : '<div class="empty">Ajoute tes habitudes dans Réglages.</div>'}
  </div>

  <div class="card">
    <h2>🌙 Soir</h2>
    <div class="field"><label>Heures de travail</label>${numIn('work', e.work, '0.25')}</div>
    ${(e.work || 0) >= 0.5 ? `<div class="field"><label>Concentration</label>${seg('focus', e.focus)}</div>` : ''}
    <div class="field wide"><label>Réussite du jour</label>${txtIn('win', e.win)}</div>
    <div class="field wide"><label>À améliorer demain</label>${txtIn('improve', e.improve)}</div>
    <div class="field wide"><label>Note</label><textarea data-j="note">${h(e.note)}</textarea></div>
  </div>

  <div class="card">
    <h2>📈 Cette semaine</h2>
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
    <h2>🏦 Comptes <button type="button" class="add" data-act="acc-new">＋</button></h2>
    ${S.accounts.length ? S.accounts
      .map((a) => {
        const b = balance(a.id);
        return `<div class="row" data-act="acc-edit" data-v="${a.id}"><div class="l"><div>${h(a.name)}</div><div>${h(a.kind || '')}</div></div><div class="r ${b < 0 ? 'neg' : ''}">${fmt$(b)}</div></div>`;
      })
      .join('') : '<div class="empty">Crée ton premier compte avec son solde de départ.</div>'}
  </div>

  <div class="card">
    <h2>🏷️ Budgets du mois <button type="button" class="add" data-act="cat-new">＋</button></h2>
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
    <h2>🔄 Paiements récurrents <button type="button" class="add" data-act="rec-new">＋</button></h2>
    ${due.length ? due.map((r) => {
      const late = r.next <= today();
      return `<div class="row"><div class="l" data-act="rec-edit" data-v="${r.id}"><div>${h(r.name)}</div><div>${shortDate(r.next)} · ${h(freqLabel[r.freq])}</div></div>
        <div class="r">${fmt$(r.amount)}</div>${late ? `<button type="button" class="add" data-act="rec-pay" data-v="${r.id}">Payer</button>` : ''}</div>`;
    }).join('') : '<div class="empty">Loyer, abonnements, assurances…</div>'}
  </div>

  <div class="card">
    <h2>🐷 Épargne <button type="button" class="add" data-act="sav-new">＋</button></h2>
    ${S.savings.length ? S.savings.map((g) => {
      const cur = g.account ? balance(g.account) : Number(g.current) || 0;
      const pct = g.target ? Math.max(0, Math.min(100, (cur / g.target) * 100)) : 0;
      return `<div class="row" data-act="sav-edit" data-v="${g.id}" style="display:block">
        <div style="display:flex;justify-content:space-between"><span>${h(g.name)}</span><span class="muted">${fmt$(cur)} / ${fmt$(g.target)}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div></div>`;
    }).join('') : '<div class="empty">Fonds d\'urgence, voyage…</div>'}
  </div>

  <div class="card">
    <h2>📉 Dettes <button type="button" class="add" data-act="debt-new">＋</button></h2>
    ${S.debts.length ? S.debts.map((d) => {
      const left = d.account ? Math.max(0, -balance(d.account)) : Number(d.left) || 0;
      const pct = d.start ? Math.max(0, Math.min(100, ((d.start - left) / d.start) * 100)) : 0;
      return `<div class="row" data-act="debt-edit" data-v="${d.id}" style="display:block">
        <div style="display:flex;justify-content:space-between"><span>${h(d.name)}</span><span class="muted">reste ${fmt$(left)}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div></div>`;
    }).join('') : '<div class="empty">Aucune dette suivie.</div>'}
  </div>

  <div class="card">
    <h2>💳 Dernières transactions</h2>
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
  return `
  <div class="card">
    <h2>⚖️ Poids <button type="button" class="add" data-act="w-new">＋ Pesée</button></h2>
    <div class="stats">
      <div class="stat"><b>${last ? fmtN(last.kg) : '–'}</b><span>kg</span></div>
      <div class="stat"><b>${last && prev30 ? (last.kg - prev30.kg > 0 ? '+' : '') + fmtN(Math.round((last.kg - prev30.kg) * 10) / 10) : '–'}</b><span>sur 30 jours</span></div>
      <div class="stat"><b>${bmi}</b><span>IMC</span></div>
    </div>
    <div style="margin-top:10px">${lineChart(w.slice(-90))}</div>
    ${w.slice(-5).reverse().map((x) => `<div class="row" data-act="w-edit" data-v="${x.id}"><div class="l"><div>${shortDate(x.date)}</div></div><div class="r">${fmtN(x.kg)} kg</div></div>`).join('')}
  </div>

  <div class="card">
    <h2>🏋️ Séances <button type="button" class="add" data-act="wo-new">＋ Séance</button></h2>
    <div class="stats" style="grid-template-columns:1fr 1fr">
      <div class="stat"><b>${thisWeek.length}</b><span>cette semaine</span></div>
      <div class="stat"><b>${thisWeek.reduce((s, x) => s + (Number(x.minutes) || 0), 0)}</b><span>minutes</span></div>
    </div>
    ${wk.slice(0, 12).map((x) => {
      const vol = (x.sets || []).reduce((s, st) => s + (Number(st.reps) || 0) * (Number(st.kg) || 0), 0);
      return `<div class="row" data-act="wo-edit" data-v="${x.id}"><div class="l"><div>${h(x.kind)}</div><div>${shortDate(x.date)}${x.minutes ? ' · ' + x.minutes + ' min' : ''}${vol ? ' · ' + Math.round(vol) + ' kg soulevés' : ''}</div></div><div class="r">›</div></div>`;
    }).join('') || '<div class="empty">Aucune séance.</div>'}
  </div>

  <div class="card">
    <h2>🥗 Nutrition (aujourd'hui) <button type="button" class="add" data-act="meal-edit">Modifier</button></h2>
    <div class="stats">
      <div class="stat"><b>${meal.kcal ?? '–'}</b><span>kcal</span></div>
      <div class="stat"><b>${meal.protein ?? '–'}</b><span>protéines (g)</span></div>
      <div class="stat"><b>${(S.journal[today()]?.water) || 0}</b><span>eau (ml)</span></div>
    </div>
    ${meal.note ? `<div class="muted" style="margin-top:8px">${h(meal.note)}</div>` : ''}
  </div>`;
}

// ----- Objectifs -----
function viewObjectifs() {
  setTitle('Objectifs');
  const t = today();
  const open = S.tasks.filter((x) => !x.done);
  const done = S.tasks.filter((x) => x.done);
  const groups = [
    ['En retard', open.filter((x) => x.due && x.due < t)],
    ["Aujourd'hui", open.filter((x) => x.due === t)],
    ['7 prochains jours', open.filter((x) => x.due && x.due > t && x.due <= addDays(t, 7))],
    ['Plus tard', open.filter((x) => x.due && x.due > addDays(t, 7))],
    ['Sans date', open.filter((x) => !x.due)],
  ].filter(([, l]) => l.length);
  const taskRow = (x) => {
    const g = S.goals.find((y) => y.id === x.goal);
    return `<div class="row ${x.done ? 'done' : ''}"><button type="button" class="check ${x.done ? 'on' : ''}" data-act="task-tog" data-v="${x.id}">${x.done ? '✓' : ''}</button>
      <div class="l" data-act="task-edit" data-v="${x.id}"><div>${h(x.title)}</div><div>${x.due ? `<span class="tag ${x.due < t ? 'late' : ''}">${shortDate(x.due)}</span> ` : ''}${g ? '🎯 ' + h(g.title) : ''}</div></div></div>`;
  };
  return `
  <div class="card">
    <h2>✅ Tâches <button type="button" class="add" data-act="task-new">＋</button></h2>
    ${groups.map(([n, l]) => `<div class="muted" style="font-size:13px;font-weight:700;margin-top:8px">${n.toUpperCase()}</div>${l.sort((a, b) => (a.due || '').localeCompare(b.due || '')).map(taskRow).join('')}`).join('') || '<div class="empty">Rien à faire. Profite 🙂</div>'}
    ${done.length ? `<div class="btns"><button type="button" class="btn light" data-act="show-done">${tab === 'objectifs' && showDone ? 'Masquer' : 'Voir'} les faites (${done.length})</button><button type="button" class="btn light" data-act="clear-done">Effacer les faites</button></div>` : ''}
    ${showDone ? done.map(taskRow).join('') : ''}
  </div>

  <div class="card">
    <h2>🎯 Objectifs <button type="button" class="add" data-act="goal-new">＋</button></h2>
    ${S.goals.length ? S.goals.map((g) => {
      const cur = goalCurrent(g);
      const span = (g.target ?? 0) - (g.start ?? 0);
      const pct = span ? Math.max(0, Math.min(100, ((cur - (g.start ?? 0)) / span) * 100)) : 0;
      return `<div class="row" style="display:block"><div data-act="goal-edit" data-v="${g.id}" style="display:flex;justify-content:space-between"><span>${h(g.title)}</span><span class="muted">${Math.round(pct)} %</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px"><small class="muted">${fmtN(cur)} ${h(g.unit || '')} · objectif ${fmtN(g.target)}${g.deadline ? ' · ' + shortDate(g.deadline) : ''}</small>
        <button type="button" class="add" data-act="goal-prog" data-v="${g.id}">＋ Avancement</button></div></div>`;
    }).join('') : '<div class="empty">Ex. : lire 12 livres, perdre 5 kg, épargner 3 000 $.</div>'}
  </div>

  <div class="card">
    <h2>📁 Projets <button type="button" class="add" data-act="proj-new">＋</button></h2>
    ${(S.projects ||= []).length ? S.projects.map((p) => {
      const ts = S.tasks.filter((x) => x.project === p.id);
      return `<div class="row" data-act="proj-edit" data-v="${p.id}"><div class="l"><div>${h(p.name)}</div><div>${h(p.status || '')}</div></div><div class="r muted">${ts.filter((x) => x.done).length}/${ts.length}</div></div>`;
    }).join('') : '<div class="empty">Aucun projet.</div>'}
  </div>`;
}
let showDone = false;
const fmtN = (n) => (n == null ? '–' : Number(n).toLocaleString('fr-CA', { maximumFractionDigits: 2 }));
function goalCurrent(g) {
  const p = [...(g.progress || [])].sort((a, b) => a.date.localeCompare(b.date));
  return p.length ? p[p.length - 1].value : g.start ?? 0;
}

// ----- Réglages -----
function viewReglages() {
  setTitle('Réglages', 'Tout est chiffré et reste dans ce téléphone');
  return `
  <div class="card">
    <h2>🔁 Habitudes <button type="button" class="add" data-act="habit-new">＋</button></h2>
    ${S.habits.map((x) => `<div class="row"><div class="l"><div>${h(x.name)}</div></div><button type="button" class="add" data-act="habit-del" data-v="${x.id}">Retirer</button></div>`).join('') || '<div class="empty">Aucune habitude.</div>'}
  </div>
  <div class="card">
    <h2>👤 Profil</h2>
    <div class="field"><label>Taille (cm), pour l'IMC</label><input type="number" inputmode="decimal" data-set="heightCm" value="${S.settings.heightCm ?? ''}"></div>
    <div class="field"><label>Objectif d'eau (ml)</label><input type="number" inputmode="numeric" data-set="waterGoal" value="${S.settings.waterGoal ?? ''}"></div>
  </div>
  <div class="card">
    <h2>💾 Sauvegarde</h2>
    <div class="muted" style="font-size:14px">Crée un fichier chiffré (ton code est nécessaire pour le rouvrir). Range-le dans Fichiers ou iCloud. Fais-le chaque semaine.</div>
    <div class="btns"><button type="button" class="btn" data-act="export">Sauvegarder</button><button type="button" class="btn light" data-act="import">Restaurer</button></div>
    <div class="muted" style="font-size:13px;margin-top:8px">Dernière sauvegarde : ${S.settings.lastBackup ? longDate(S.settings.lastBackup) : 'jamais'}</div>
  </div>
  <div class="card">
    <h2>🔒 Sécurité</h2>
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
    x ||= { date: today(), kind: 'Musculation', sets: [] };
    const setsTxt = (x.sets || []).map((s) => `${s.ex} ${s.reps}x${s.kg}`).join('\n');
    sheet({
      title: isNew ? 'Nouvelle séance' : 'Séance',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: x.date, required: true },
        { name: 'kind', label: 'Type', type: 'select', value: x.kind, options: ['Musculation', 'Cardio', 'Course', 'Marche', 'Sport', 'Mobilité'].map((k) => [k, k]) },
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
        if (v.date && !J(v.date).trained) J(v.date).trained = true;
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
      break;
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

// ---------- Démarrage ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
showLock();
