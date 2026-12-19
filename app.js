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

function toast(msg, undo) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('act', !!undo);
  if (undo) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Annuler';
    b.onclick = () => {
      t.classList.remove('show', 'act');
      undo();
    };
    t.append(b);
  }
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show', 'act'), undo ? 4500 : 1800);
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
let pasteWait = 0;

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
    health: {},
    goals: [],
    tasks: [],
    settings: { heightCm: null, waterGoal: 2000, kcalGoal: 2200 },
  };
}
function normalize(d) {
  const b = blank();
  for (const k of Object.keys(b)) if (d[k] === undefined) d[k] = b[k];
  d.settings = { ...b.settings, ...d.settings };
  d.health ||= {};
  // Compte Koho ajouté une seule fois (même identifiant sur tous les appareils, pour la synchro)
  if (!d.settings.kohoAdded && Array.isArray(d.accounts)) {
    if (!d.accounts.some((a) => a.id === 'koho' || /koho/i.test(a.name || ''))) d.accounts.push({ id: 'koho', name: 'Koho', kind: 'Chèque', opening: 0 });
    d.settings.kohoAdded = true;
  }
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
  if (S._sync && !syncBusy && !LifeSync.eq(syncPayload(), S._syncBase)) syncSoon(200);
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
// Le chiffre compte dès que le doigt touche l'écran (pointerdown) : même en tapant vite,
// avec deux doigts qui se chevauchent, aucun toucher n'est perdu.
$('#pad').addEventListener('pointerdown', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  e.preventDefault();
  b.classList.remove('hit');
  void b.offsetWidth;
  b.classList.add('hit');
  press(b.dataset.k);
});
// Clavier (Entrée / espace sur un bouton) : le clic sans pointeur a detail = 0.
$('#pad').addEventListener('click', (e) => e.detail === 0 && press(e.target.closest('button')?.dataset.k));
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
    S = normalize(blank());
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

// ----- Argent masqué : Face ID (clé d'accès de l'appareil) ou code -----
let moneyOpen = false;
let uvpa = false;
const blurMoney = () => S?.settings.moneyBlur !== false;
function setMoney(open) {
  moneyOpen = open;
  document.documentElement.classList.toggle('money-open', open || !blurMoney());
}
const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64e = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function verifyUser() {
  const id = S.settings.passkey;
  if (window.PublicKeyCredential && id) {
    try {
      const r = await navigator.credentials.get({ publicKey: { challenge: rnd(32), allowCredentials: [{ type: 'public-key', id: b64d(id) }], userVerification: 'required', timeout: 60000 } });
      // Octet 32 des données de l'authentificateur : bit 0x04 = utilisateur vérifié (Face ID).
      if (new Uint8Array(r.response.authenticatorData)[32] & 0x04) return true;
    } catch {
      // annulé ou indisponible : on passe au code
    }
    return askPin();
  }
  if (uvpa) {
    try {
      const c = await navigator.credentials.create({
        publicKey: {
          rp: { name: 'LIFE OS' },
          user: { id: rnd(16), name: 'LIFE OS', displayName: 'LIFE OS' },
          challenge: rnd(32),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
          timeout: 60000,
        },
      });
      S.settings.passkey = b64e(c.rawId);
      save();
      toast('Face ID activé pour l\'argent');
      return true;
    } catch {
      return askPin();
    }
  }
  return askPin();
}
function askPin() {
  return new Promise((resolve) => {
    let ok = false;
    sheet({
      title: 'Afficher l\'argent',
      fields: [{ name: 'pin', label: 'Ton code', type: 'password' }],
      saveLabel: 'Afficher',
      onSave(v) {
        kvGet('vault')
          .then((vault) => open(vault, String(v.pin || '')))
          .then(() => {
            ok = true;
            resolve(true);
            $('#sheet').close();
          })
          .catch(() => toast('Code incorrect'));
        return false;
      },
    });
    const inp = $('#f_pin');
    inp.setAttribute('inputmode', 'numeric');
    inp.setAttribute('autocomplete', 'off');
    inp.setAttribute('maxlength', String(PIN_LEN));
    inp.focus();
    $('#sheet').addEventListener('close', () => !ok && resolve(false), { once: true });
  });
}
async function openMoney() {
  if (!(await verifyUser())) return;
  setMoney(true);
  render();
  countUp();
}

function enter() {
  setMoney(false);
  if (window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable)
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((x) => (uvpa = x), () => {});
  rollTasks();
  $('#lock').classList.add('hidden');
  $('#app').classList.remove('hidden');
  day = today();
  tab = 'accueil';
  applyTheme(S.settings.theme || document.documentElement.dataset.theme);
  render();
  countUp();
  if (navigator.storage?.persist) navigator.storage.persist();
  syncSoon(400);
  // Retour d'AccèsD après un verrouillage : on rouvre la fenêtre « Coller »
  if (pasteWait && Date.now() - pasteWait < 15 * 60 * 1000) setTimeout(bankPasteSheet, 300);
  pasteWait = 0;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    flush().then(() => S?._sync && !LifeSync.eq(syncPayload(), S._syncBase) && syncNow());
    // L'argent se re-floute dès que l'app passe en arrière-plan.
    if (S && moneyOpen) setMoney(false), tab === 'argent' && render();
  } else if (S && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS) {
    showLock();
  } else if (S) syncCheck();
});
window.addEventListener('online', () => S && syncSoon(300));
// L'autre appareil voit les changements presque tout de suite :
// vérification légère toutes les 3 s quand l'app est au premier plan, et dès qu'on y revient.
window.addEventListener('focus', () => S && syncCheck());
document.addEventListener('pointerdown', () => S && Date.now() - syncLastCheck > 2500 && syncCheck(), true);
setInterval(() => S?._sync && !document.hidden && (document.hasFocus() || Date.now() - syncLastCheck > 12000) && syncCheck(), 3000);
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
  bell: '<path d="M6 8.5a6 6 0 0 1 12 0c0 6.5 2.5 8.5 2.5 8.5h-17S6 15 6 8.5"/><path d="M10.2 20.5a2 2 0 0 0 3.6 0"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  left: '<path d="m14.5 18-6-6 6-6"/>',
  right: '<path d="m9.5 18 6-6-6-6"/>',
  spark: '<path d="M12 3c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7z"/>',
  up: '<path d="M7 17 17 7M9 7h8v8"/>',
  down: '<path d="M7 7l10 10M17 9v8H9"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  bank: '<path d="M3 10 12 4l9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 12v6M9 15l3 3 3-3"/>',
  logo: '<path d="M5 19V5M5 19h14M9 15l3.5-4 3 2.5L19 8"/>',
};
const icon = (n, s = 20) =>
  `<svg class="ic" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[n]}</svg>`;
$('#bellIc').innerHTML = icon('bell', 19);
$('#gear').innerHTML = icon('gear', 19);
// Logo : la boucle (thème Sable) et l'écriture « lifeos »
const MARK = '<svg viewBox="0 0 120 120" aria-hidden="true"><rect width="120" height="120" rx="27" fill="#F3EEE6"/><path d="M60 60C48 42 26 42 26 60C26 78 48 78 60 60C72 42 94 42 94 60C94 78 72 78 60 60Z" fill="none" stroke="#1F1B16" stroke-width="9" stroke-linejoin="round"/><circle cx="94" cy="60" r="6" fill="#FF8A65"/></svg>';
const WORD = '<svg viewBox="62 -807 3274 822" aria-hidden="true"><path fill="currentColor" d="M63 -770H230V0H63ZM356 -575 439 -559 523 -575V0H356ZM439 -634Q394 -634 366 -657Q337 -681 337 -720Q337 -760 366 -783Q394 -807 439 -807Q485 -807 513 -783Q541 -760 541 -720Q541 -681 513 -657Q485 -634 439 -634ZM1023 -659Q953 -659 922 -631Q891 -604 891 -543V0H724V-532Q724 -610 755 -667Q785 -723 847 -754Q910 -785 1003 -785Q1046 -785 1080 -779Q1114 -772 1149 -761V-635Q1120 -647 1089 -653Q1058 -659 1023 -659ZM605 -400V-526H1137V-400ZM1533 15Q1432 15 1353 -23Q1273 -60 1228 -128Q1182 -196 1182 -286Q1182 -375 1226 -442Q1269 -509 1345 -546Q1421 -584 1518 -584Q1617 -584 1688 -540Q1759 -497 1798 -418Q1836 -339 1836 -232H1316V-343H1746L1681 -303Q1677 -353 1656 -388Q1636 -423 1601 -442Q1566 -461 1519 -461Q1468 -461 1431 -440Q1393 -420 1372 -383Q1352 -347 1352 -298Q1352 -239 1378 -197Q1404 -155 1454 -133Q1504 -111 1575 -111Q1639 -111 1704 -129Q1769 -148 1821 -182V-70Q1765 -30 1690 -7Q1616 15 1533 15ZM2260 15Q2154 15 2074 -22Q1994 -60 1949 -128Q1904 -195 1904 -284Q1904 -374 1949 -441Q1994 -509 2074 -546Q2154 -584 2260 -584Q2366 -584 2446 -546Q2526 -509 2571 -441Q2615 -374 2615 -284Q2615 -195 2571 -128Q2526 -60 2446 -22Q2366 15 2260 15ZM2260 -112Q2318 -112 2360 -133Q2401 -154 2424 -192Q2446 -231 2446 -284Q2446 -338 2424 -376Q2401 -415 2360 -436Q2318 -457 2260 -457Q2203 -457 2161 -436Q2119 -415 2096 -376Q2074 -338 2074 -284Q2074 -231 2096 -192Q2119 -154 2161 -133Q2203 -112 2260 -112ZM3335 -179Q3335 -118 3300 -74Q3264 -30 3194 -8Q3124 15 3023 15Q2919 15 2842 -11Q2765 -36 2722 -83Q2679 -130 2676 -192H2846Q2852 -164 2876 -143Q2900 -123 2938 -112Q2977 -101 3028 -101Q3099 -101 3136 -117Q3172 -133 3172 -165Q3172 -188 3146 -200Q3121 -212 3053 -218L2947 -226Q2852 -234 2796 -258Q2740 -282 2717 -318Q2693 -355 2693 -399Q2693 -460 2731 -501Q2769 -542 2837 -563Q2906 -584 2996 -584Q3088 -584 3160 -559Q3232 -534 3276 -490Q3319 -446 3325 -388H3155Q3151 -409 3132 -428Q3114 -446 3079 -458Q3044 -470 2988 -470Q2925 -470 2891 -455Q2857 -441 2857 -412Q2857 -392 2878 -380Q2899 -367 2956 -362L3094 -351Q3186 -343 3239 -321Q3292 -298 3314 -262Q3335 -226 3335 -179Z"/></svg>';
$('#lockLogo').innerHTML = MARK;
$('#lockWord').innerHTML = WORD;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- Thèmes ----------
const THEMES = [
  ['nuit', 'Nuit', '#5B8DEF', '#0A0A0C'],
  ['aurore', 'Aurore', '#FF8A65', '#110D12'],
  ['foret', 'Forêt', '#4ADE9B', '#08110E'],
  ['sable', 'Sable', '#D2603A', '#F3EEE6'],
];
function applyTheme(t) {
  const th = THEMES.find((x) => x[0] === t) || THEMES[1];
  document.documentElement.dataset.theme = th[0];
  try {
    localStorage.setItem('lifeos-theme2', th[0]);
  } catch {
    // stockage indisponible : thème par défaut au prochain lancement
  }
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', th[3]);
}
try {
  applyTheme(localStorage.getItem('lifeos-theme2'));
} catch {
  applyTheme('aurore');
}

// ---------- Rendu ----------
const TABS = [
  ['accueil', 'home', 'Accueil'],
  ['jour', 'book', 'Journal'],
  ['argent', 'wallet', 'Argent'],
  ['sante', 'pulse', 'Santé'],
  ['objectifs', 'target', 'Objectifs'],
];
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let navBuilt = false;
function buildNav() {
  $('#nav').innerHTML =
    `<div class="logo" title="lifeos">${MARK}</div><span class="ind" aria-hidden="true"></span>` +
    TABS.map(([id, ic, label]) => `<button type="button" data-tab="${id}" title="${label}" aria-label="${label}">${icon(ic, 22)}<span>${label}</span></button>`).join('') +
    `<button type="button" class="navlock" data-tab="__lock" title="Verrouiller" aria-label="Verrouiller">${icon('lock', 22)}</button>`;
  navBuilt = true;
}
function markNav() {
  let on = null;
  $('#nav')
    .querySelectorAll('[data-tab]')
    .forEach((b) => {
      const k = b.dataset.tab === tab;
      b.classList.toggle('on', k);
      if (k) on = b;
    });
  const ind = $('#nav .ind');
  ind.style.opacity = on ? 1 : 0;
  if (on) {
    ind.style.width = on.offsetWidth + 'px';
    ind.style.height = on.offsetHeight + 'px';
    ind.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
  }
  $('#gear').classList.toggle('on', tab === 'reglages');
}
window.addEventListener('resize', () => S && markNav());

function render() {
  if (!S) return;
  rollTasks();
  if (!navBuilt) buildNav();
  const views = { accueil: viewAccueil, jour: viewJour, argent: viewArgent, sante: viewSante, objectifs: viewObjectifs, reglages: viewReglages };
  const y = window.scrollY;
  const html = views[tab]();
  // Garde les valeurs affichées avant le rendu pour les animer vers les nouvelles.
  const prev = {};
  document.querySelectorAll('[data-ak]').forEach((el) => (prev[el.dataset.ak] = el.style.getPropertyValue(el.dataset.ap)));
  const body = ['accueil', 'objectifs', 'jour', 'reglages'].includes(tab) || (tab === 'argent' && !mpage) ? html : `<div class="cols">${html}</div>`;
  $('#view').innerHTML =
    tab === 'argent' && !moneyOpen && blurMoney()
      ? `<div class="vault" aria-hidden="true">${body}</div><button type="button" class="vault-btn" data-act="money-open">${icon('lock', 18)} Afficher</button>`
      : body;
  if (panel && $('#sheet').open) $('#sheetForm').innerHTML = panelHTML(panel);
  document.querySelectorAll('[data-ak]').forEach((el) => {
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
    const el = [...document.querySelectorAll('#view [data-act], #sheetForm [data-act]')].find((x) => actKey(x) === bumpKey);
    el?.classList.add('bump');
    bumpKey = null;
  }
  markNav();
  drawHeader();
  window.scrollTo(0, y);
}
let bumpKey = null;
const actKey = (el) => `${el.dataset.act}|${el.dataset.f || ''}|${el.dataset.v || ''}`;
const tabIndex = (t) => (t === 'reglages' ? 99 : TABS.findIndex((x) => x[0] === t));
function go(t) {
  const run = () => {
    tab = t;
    mpage = null;
    render();
    window.scrollTo(0, 0);
    const v = $('#view');
    v.classList.remove('enter');
    void v.offsetWidth;
    v.classList.add('enter');
    countUp();
  };
  if (document.startViewTransition && !reduced() && t !== tab) {
    document.documentElement.dataset.dir = tabIndex(t) >= tabIndex(tab) ? 'fwd' : 'back';
    document.startViewTransition(run);
  } else run();
}
$('#nav').addEventListener('click', (e) => {
  const t = e.target.closest('button')?.dataset.tab;
  if (!t) return;
  if (t === '__lock') return showLock();
  if (t === tab && t === 'argent' && mpage) return mgo(null);
  go(t);
});
$('#gear').addEventListener('click', () => go('reglages'));
function setTitle(t, sub = '') {
  $('#title').textContent = t;
  $('#subtitle').textContent = sub;
  $('#subtitle').classList.toggle('hidden', !sub);
}
function drawHeader() {
  $('#bellDot').classList.toggle('hidden', !alerts().length);
}
// Les chiffres montent jusqu'à leur valeur à l'arrivée sur une page.
function countUp() {
  if (reduced()) return;
  document.querySelectorAll('#view [data-count]').forEach((el) => {
    const to = Number(el.dataset.count);
    const fmt = el.dataset.fmt;
    const f = (v) => (fmt === '$' ? fmt$(v) : fmt === '%' ? `${Math.round(v)} %` : Math.round(v).toLocaleString('fr-CA'));
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / 900);
      el.textContent = f(to * (1 - (1 - k) ** 3));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
// Halo qui suit le doigt / la souris sur les tuiles
document.addEventListener('pointermove', (e) => {
  const t = e.target.closest?.('.tile, .card');
  if (!t) return;
  const r = t.getBoundingClientRect();
  t.style.setProperty('--mx', `${e.clientX - r.left}px`);
  t.style.setProperty('--my', `${e.clientY - r.top}px`);
});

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

const DONUT_COLORS = ['var(--c1)', 'var(--c4)', 'var(--c2)', 'var(--c3)', 'var(--dim)'];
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

// ----- Nutrition -----
const MEAL = (d = day) => (S.meals[d] ||= {});
// Besoin du jour (Mifflin-St Jeor × activité) + objectif, arrondi à 50 kcal.
const ACTIVITY = [['1.2', 'Peu actif'], ['1.375', 'Léger (1-3 j/sem.)'], ['1.55', 'Modéré (3-5 j/sem.)'], ['1.725', 'Actif (6-7 j/sem.)'], ['1.9', 'Très actif']];
const KGOALS = [['-500', 'Perdre (−0,5 kg/sem.)'], ['-250', 'Perdre doucement'], ['0', 'Garder mon poids'], ['250', 'Prendre doucement'], ['500', 'Prendre (+0,5 kg/sem.)']];
const lastKg = () => [...S.weights].sort((a, b) => a.date.localeCompare(b.date)).pop()?.kg ?? null;
function kcalCalc() {
  const st = S.settings;
  const kg = Number(lastKg());
  const cm = Number(st.heightCm);
  const age = st.birthYear ? new Date().getFullYear() - Number(st.birthYear) : null;
  if (!kg || !cm || !age || !st.sex) return null;
  const bmr = 10 * kg + 6.25 * cm - 5 * age + (st.sex === 'f' ? -161 : 5);
  const k = bmr * Number(st.activity || 1.375) + Number(st.kgoal || 0);
  return Math.max(st.sex === 'f' ? 1200 : 1500, Math.round(k / 50) * 50);
}
const kcalGoal = () => (S.settings.kcalAuto !== false && kcalCalc()) || Number(S.settings.kcalGoal) || 2200;
// 1 quand on est à ±10 % de l'objectif, puis baisse doucement.
function nutriScore(d) {
  const k = Number(S.meals[d]?.kcal) || 0;
  if (!k) return 0;
  const g = kcalGoal();
  return Math.max(0, Math.min(1, 1 - (Math.abs(k - g) / g - 0.1) * 2));
}
function dayScore(d) {
  const e = S.journal[d] || {};
  const parts = [prayerCount(e) / 5, Math.min(1, (e.water || 0) / (S.settings.waterGoal || 2000)), e.trained ? 1 : 0];
  parts.push(nutriScore(d));
  return Math.round((parts.reduce((a, b) => a + b, 0) / parts.length) * 100);
}
function calMini() {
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
    const s = iso > t ? 0 : dayScore(iso);
    cells.push(
      `<button type="button" class="hm ${iso === t ? 'today' : ''} ${iso > t ? 'fut' : ''}" style="--s:${s}" data-act="calday" data-v="${iso}" aria-label="${longDate(iso)} : ${s} %">${d}</button>`,
    );
  }
  return `<div class="tile span2 calt">
    <div class="tl-top"><span class="tl-h">${cap(first.toLocaleDateString('fr-CA', { month: 'long', year: 'numeric' }))}</span>
      <span class="navs"><button type="button" class="sq" data-act="cal" data-v="-1" aria-label="Mois précédent">${icon('left', 16)}</button><button type="button" class="sq" data-act="cal" data-v="1" aria-label="Mois suivant">${icon('right', 16)}</button></span></div>
    <div class="hmap">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((x) => `<span class="wd">${x}</span>`).join('')}${cells.join('')}</div>
  </div>`;
}
function viewAccueil() {
  const t = today();
  const e = S.journal[t] || {};
  setTitle(cap(longDate(t)));
  const goal = S.settings.waterGoal || 2000;
  const water = e.water || 0;
  const wp = Math.min(100, Math.round((water / goal) * 100));
  const pc = prayerCount(e);
  const sc = dayScore(t);
  const R = 42;
  const C = 2 * Math.PI * R;
  const sp = (e.sports || []).map((k) => SPORTS.find((s) => s[0] === k)?.[2] || '').join('');
  const total = totalBalance();
  const days7 = Array.from({ length: 7 }, (_, i) => addDays(t, i - 6));
  const spend = days7.map((d) => sumTx('depense', d, addDays(d, 1)));
  const spMax = Math.max(1, ...spend);
  const next = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next))[0];
  const due = S.tasks.filter((x) => !x.done && x.due && x.due <= t).length;
  return `${installCard()}<div class="bento">
    <div class="tile hero beam span2" data-act="go" data-v="jour" role="button" tabindex="0">
      <div class="ringbig"><svg viewBox="0 0 100 100"><circle class="rbg" cx="50" cy="50" r="${R}"/><circle class="rfg" cx="50" cy="50" r="${R}" stroke-dasharray="${C}" data-ak="day-ring" data-ap="stroke-dashoffset" style="stroke-dashoffset:${C * (1 - sc / 100)}"/></svg>
        <div><b data-count="${sc}" data-fmt="%">${sc} %</b><small>aujourd'hui</small></div></div>
      <ul class="lg2">
        <li><i style="background:var(--c1)"></i>Prières<b>${pc}/5</b></li>
        <li><i style="background:var(--c2)"></i>Eau<b>${wp} %</b></li>
        <li><i style="background:var(--c3)"></i>Sport<b>${sp || (e.trained ? '✓' : '—')}</b></li>
        <li><i style="background:var(--acc2)"></i>Nutrition<b>${S.meals[t]?.kcal ? fmtN(S.meals[t].kcal) + ' kcal' : '—'}</b></li>
      </ul>
    </div>
    <div class="tile pmt" data-act="go" data-v="jour" role="button" tabindex="0">
      <span class="tl-h">Prières</span>
      <b class="tl-v">${pc}<small>/5</small></b>
      <div class="dots5">${PRAYERS.map(([k]) => `<i class="${e[k] ? 'on' : ''}"></i>`).join('')}</div>
      <div class="pm"><button type="button" class="mn" data-act="pray-undo" aria-label="Enlever une prière">−</button><button type="button" class="pp" data-act="pray-next" aria-label="Prière suivante faite">+1</button></div>
    </div>
    <div class="tile watert pmt" data-act="go" data-v="jour" role="button" tabindex="0">
      <div class="minig"><div class="fill" data-ak="home-water" data-ap="height" style="height:${wp}%"><svg class="wave" viewBox="0 0 240 14" preserveAspectRatio="none"><path d="M0 7 Q15 0 30 7 T60 7 T90 7 T120 7 T150 7 T180 7 T210 7 T240 7 V14 H0z"/></svg></div></div>
      <span class="tl-h">Eau</span>
      <b class="tl-v">${fmtN(water / 1000)}<small> L</small></b>
      <div class="pm"><button type="button" class="mn" data-act="water-today" data-v="-250" aria-label="Enlever un verre">−</button><button type="button" class="pp" data-act="water-today" data-v="250" aria-label="Ajouter un verre">+</button></div>
    </div>
    <div class="tile span2 moneyt priv" data-act="go" data-v="argent" role="button" tabindex="0">
      <div><span class="tl-h">Solde</span><b class="tl-v ${total < 0 ? 'neg' : ''}" data-count="${total}" data-fmt="$">${fmt$(total)}</b><small class="tl-s">7 jours : −${fmt$(spend.reduce((a, b) => a + b, 0))}</small></div>
      <div class="spark">${spend
        .map((v, i) => `<span><i style="height:${Math.max(6, (v / spMax) * 100)}%" class="${i === 6 ? 'on' : ''}"></i><small>${new Date(days7[i] + 'T12:00').toLocaleDateString('fr-CA', { weekday: 'narrow' })}</small></span>`)
        .join('')}</div>
    </div>
    <div class="tile priv" data-act="go" data-v="argent" role="button" tabindex="0">
      <span class="tl-h">Prochain paiement</span>
      ${next ? `<b class="tl-m">${h(next.name)}</b><small class="tl-s">${fmt$(next.amount)} · ${shortDate(next.next)}</small>${next.next < t ? '<span class="pill r">En retard</span>' : next.next <= addDays(t, 3) ? '<span class="pill o">Bientôt</span>' : '<span class="pill g">Prévu</span>'}` : '<small class="tl-s">Aucun</small>'}
    </div>
    <div class="tile" data-act="go" data-v="objectifs" role="button" tabindex="0">
      <span class="tl-h">Tâches</span>
      <b class="tl-v">${due}</b>
      <small class="tl-s">${due ? "pour aujourd'hui" : 'Rien à faire 🎉'}</small>
    </div>
    <div class="tile dsk span2 nutt" data-act="go" data-v="jour" role="button" tabindex="0">
      <span class="tl-h">Nutrition</span>
      <b class="tl-v">${S.meals[t]?.kcal ? fmtN(S.meals[t].kcal) : '–'}<small> / ${fmtN(kcalGoal())} kcal</small></b>
      <div class="hbar"><i style="width:${Math.min(100, ((Number(S.meals[t]?.kcal) || 0) / kcalGoal()) * 100)}%"></i></div>
      <small class="tl-s">${[['Protéines', S.meals[t]?.protein], ['Glucides', S.meals[t]?.carbs], ['Lipides', S.meals[t]?.fat]].filter((x) => x[1] != null).map(([l, v]) => `${l} ${fmtN(v)} g`).join(' · ') || "Qu'as-tu mangé aujourd'hui ?"}</small>
    </div>
    <div class="tile dsk" data-act="go" data-v="sante" role="button" tabindex="0">
      <span class="tl-h">Cœur</span>
      <b class="tl-v">${S.health[t]?.rest ?? S.health[t]?.hr?.mean ?? '–'}<small> bpm</small></b>
      <small class="tl-s">${S.health[t]?.rest ? 'au repos' : 'Synchronise dans Santé'}</small>
    </div>
    <div class="tile dsk" data-act="go" data-v="sante" role="button" tabindex="0">
      <span class="tl-h">Pas</span>
      <b class="tl-v">${S.health[t]?.steps != null ? fmtN(S.health[t].steps) : '–'}</b>
      <small class="tl-s">${S.health[t]?.active ? `${fmtN(S.health[t].active)} kcal actives` : "aujourd'hui"}</small>
    </div>
    ${calMini()}
  </div>`;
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
  const how = isIOS ? '••• → Partager → Sur l\'écran d\'accueil' : installEvt ? 'Un clic et c\'est fait' : 'Icône d\'installation dans la barre d\'adresse';
  return `<div class="install"><span class="ii">📲</span><div class="it"><b>Installer l'app</b><small>${how}</small></div>${installEvt ? '<button type="button" class="add" data-act="install">Installer</button>' : ''}<button type="button" class="sq" data-act="install-hide" aria-label="Masquer">${icon('close', 14)}</button></div>`;
}

// ----- Alertes -----
function alerts() {
  const t = today();
  const a = [];
  const late = S.tasks.filter((x) => !x.done && x.due && x.due < t);
  if (late.length) a.push({ c: 'r', label: `${late.length} tâche${late.length > 1 ? 's' : ''} en retard`, sub: late.map((x) => x.title).slice(0, 3).join(', '), run: () => go('objectifs') });
  for (const r of S.recurring)
    if (r.next <= t) a.push({ c: r.next < t ? 'r' : 'o', label: `${r.next < t ? 'Paiement en retard' : "À payer aujourd'hui"} : ${r.name}`, sub: `${fmt$(r.amount)} · ${shortDate(r.next)}`, m: true, run: () => go('argent') });
  const m = t.slice(0, 7);
  for (const c of S.categories) {
    if (c.kind !== 'depense' || !c.budget) continue;
    const s = S.tx.filter((x) => x.type === 'depense' && x.category === c.id && x.date.startsWith(m)).reduce((z, x) => z + Number(x.amount), 0);
    if (s > c.budget) a.push({ c: 'o', label: `Budget dépassé : ${c.name}`, sub: `${fmt$(s)} / ${fmt$(c.budget)}`, m: true, run: () => go('argent') });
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
    ? noteItems.map((x, i) => `<button type="button" data-i="${i}"><span class="pill ${x.c}" style="width:8px;height:8px;padding:0"></span><span class="pl"><b>${h(x.label)}</b><small class="${x.m ? 'privt' : ''}">${h(x.sub)}</small></span></button>`).join('')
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
  if (!e.target.closest('#notes,#bell')) $('#notes').classList.add('hidden');
});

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

const MOODS = ['😞', '😕', '😐', '🙂', '😄'];
const MOOD_TXT = ['Difficile', 'Bof', 'Neutre', 'Bien', 'Super'];
let panel = null;
function viewJour() {
  const e = J();
  const t = today();
  setTitle(day === t ? "Aujourd'hui" : cap(longDate(day)));
  const pc = prayerCount(e);
  const goal = S.settings.waterGoal || 2000;
  const water = e.water || 0;
  const wp = Math.min(100, (water / goal) * 100);
  const sports = e.sports || [];
  const w0 = mondayOf(day);
  const week = Array.from({ length: 7 }, (_, i) => addDays(w0, i));
  const sel = week.indexOf(day);
  return `
  <div class="wk">
    <button type="button" class="sq" data-act="day" data-v="-7" aria-label="Semaine précédente">${icon('left', 16)}</button>
    <div class="wkd">
      <span class="wind" data-ak="wk-ind" data-ap="transform" style="transform:translateX(${sel * 100}%)"></span>
      ${week
        .map(
          (d) => `<button type="button" data-act="pick" data-v="${d}" class="${d === day ? 'on' : ''} ${d === t ? 'today' : ''} ${d > t ? 'fut' : ''}">
        <small>${new Date(d + 'T12:00').toLocaleDateString('fr-CA', { weekday: 'narrow' })}</small><b>${Number(d.slice(8))}</b><i style="--s:${d > t ? 0 : dayScore(d)}"></i></button>`,
        )
        .join('')}
    </div>
    <button type="button" class="sq" data-act="day" data-v="7" aria-label="Semaine suivante">${icon('right', 16)}</button>
  </div>

  <div class="bento jb">
    <div class="tile span2 prt">
      <div class="tl-top"><span class="tl-h">Prières</span><b class="tl-n">${pc}/5</b></div>
      <div class="prs">${PRAYERS.map(
        ([k, n, ic]) => `<button type="button" data-act="tog" data-f="${k}" class="${e[k] ? 'on' : ''}"><span>${ic}</span><small>${n}</small></button>`,
      ).join('')}</div>
    </div>

    <div class="tile watert pmt" data-act="open" data-v="eau" role="button" tabindex="0">
      <div class="minig"><div class="fill" data-ak="jour-water" data-ap="height" style="height:${wp}%"><svg class="wave" viewBox="0 0 240 14" preserveAspectRatio="none"><path d="M0 7 Q15 0 30 7 T60 7 T90 7 T120 7 T150 7 T180 7 T210 7 T240 7 V14 H0z"/></svg></div></div>
      <span class="tl-h">Eau</span>
      <b class="tl-v">${fmtN(water / 1000)}<small> L</small></b>
      <small class="tl-s">sur ${fmtN(goal / 1000)} L</small>
      <div class="pm"><button type="button" class="mn" data-act="water" data-v="-250" aria-label="Enlever un verre">−</button><button type="button" class="pp" data-act="water" data-v="250" aria-label="Ajouter un verre">+</button></div>
    </div>

    <div class="tile" data-act="open" data-v="sport" role="button" tabindex="0">
      <span class="tl-h">Sport</span>
      <div class="tl-emo">${sports.length ? sports.map((k) => SPORTS.find((s) => s[0] === k)?.[2] || '').join('') : e.trained ? '✅' : '<span class="ghost">＋</span>'}</div>
      <small class="tl-s">${sports.length ? sports.map((k) => SPORTS.find((s) => s[0] === k)?.[1]).join(' + ') + (e.cardio ? ` · ${e.cardio} min` : '') : 'Quel sport ?'}</small>
    </div>

    <div class="tile" data-act="open" data-v="sommeil" role="button" tabindex="0">
      <span class="tl-h">Sommeil</span>
      <b class="tl-v">${e.sleep != null ? fmtN(e.sleep) : '–'}<small> h</small></b>
      <div class="q5">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= (e.sleepQ || 0) ? 'on' : ''}"></i>`).join('')}</div>
    </div>

    <div class="tile" data-act="open" data-v="coran" role="button" tabindex="0">
      <span class="tl-h">Coran</span>
      <b class="tl-v">${e.quran || 0}<small> min</small></b>
      <button type="button" class="plus" data-act="inc" data-f="quran" data-v="5" aria-label="Ajouter 5 minutes">+5</button>
    </div>

    ${nutriTile()}

    ${tasksTile()}
  </div>`;
}

// Chaque jour, une seule fois : une tâche simple cochée hier disparaît ; une tâche
// « chaque jour » ou « chaque semaine » cochée revient, décochée, à sa prochaine date.
const REP_LBL = { jour: 'chaque jour', semaine: 'chaque semaine' };
function rollTasks() {
  const t = today();
  if (S.settings.tasksRolled === t) return;
  S.tasks = S.tasks.filter((x) => {
    if (x.rep === 'jour') {
      if (x.done && (x.doneOn || '') < t) (x.done = false), (x.doneOn = null), (x.due = t);
      else if (!x.done && x.due && x.due < t) x.due = t;
      return true;
    }
    if (x.rep === 'semaine') {
      if (x.done && (x.doneOn || '') < t) {
        let n = x.due || t;
        while (n <= (x.doneOn || t)) n = addDays(n, 7);
        Object.assign(x, { done: false, doneOn: null, due: n });
      }
      return true;
    }
    if (x.done && !x.doneOn) x.doneOn = t;
    return !(x.done && x.doneOn < t);
  });
  S.settings.tasksRolled = t;
  save();
}
// Tâches du jour : celles prévues ce jour-là ; aujourd'hui aussi celles en retard (et celles cochées aujourd'hui).
function dayTasks(d) {
  const t = today();
  return S.tasks
    .filter((x) => x.due === d || (d === t && x.due && x.due < t && (!x.done || x.doneOn === t)))
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.due || '').localeCompare(b.due || ''));
}
const delBtn = (x) => `<button type="button" class="tdel" data-act="task-del" data-v="${x.id}" aria-label="Retirer « ${h(x.title)} »">${icon('close', 16)}</button>`;
function tasksTile() {
  const list = dayTasks(day);
  const nd = list.filter((x) => x.done).length;
  return `<div class="tile span2 taskt">
      <div class="tl-top"><span class="tl-h">Tâches</span>${list.length ? `<b class="tl-n">${nd}/${list.length}</b>` : ''}</div>
      ${list.length ? `<div class="tlist">${list
        .map(
          (x) => `<div class="trw"><button type="button" class="trow jt ${x.done ? 'done' : ''}" data-act="task-tog" data-v="${x.id}" aria-pressed="${!!x.done}">
          <span class="tcheck ${x.done ? 'on' : ''}">${CHECK_SVG}</span><span class="tl"><b>${h(x.title)}</b>${x.rep ? `<small class="tag">🔁 ${REP_LBL[x.rep]}</small>` : ''}${x.due && x.due < day ? `<small class="tag late">En retard</small>` : ''}</span></button>${delBtn(x)}</div>`,
        )
        .join('')}</div>` : ''}
      <form class="jadd" data-form="jtask" autocomplete="off"><input name="t" type="text" placeholder="Ajouter une tâche" enterkeyhint="done" aria-label="Nouvelle tâche"><select name="r" aria-label="Répétition"><option value="">1 fois</option><option value="jour">Chaque jour</option><option value="semaine">Chaque sem.</option></select><button type="submit" aria-label="Ajouter">${icon('plus', 18)}</button></form>
    </div>`;
}
function nutriTile() {
  const m = S.meals[day] || {};
  const g = kcalGoal();
  const k = Number(m.kcal) || 0;
  const pct = Math.min(100, (k / g) * 100);
  const mac = [['P', m.protein], ['G', m.carbs], ['L', m.fat]].filter((x) => x[1] != null);
  return `<div class="tile span2 nutt" data-act="open" data-v="nutrition" role="button" tabindex="0">
      <div class="tl-top"><span class="tl-h">Nutrition</span>${m.src === 'sante' || m.src === 'mfp' ? '<span class="pill n">MyFitnessPal</span>' : ''}</div>
      <b class="tl-v">${k ? fmtN(k) : '–'}<small> / ${fmtN(g)} kcal</small></b>
      <div class="hbar"><i class="${k > g * 1.1 ? 'over' : ''}" data-ak="kcal" data-ap="width" style="width:${pct}%"></i></div>
      <small class="tl-s">${mac.length ? mac.map(([l, v]) => `${l} ${fmtN(v)} g`).join(' · ') : k ? `Reste ${fmtN(Math.max(0, g - k))} kcal` : "Qu'as-tu mangé ?"}</small>
      <button type="button" class="plus" data-act="kcal" data-v="250" aria-label="Ajouter 250 kcal">+250</button>
    </div>`;
}
function panelHTML(p) {
  const e = J();
  const head = (t) => `<div class="ph"><h3>${t}</h3><button type="button" class="sq" data-sheet="cancel" aria-label="Fermer">${icon('close', 16)}</button></div>`;
  const stepper = (f, val, stepv, unit) =>
    `<div class="stepper"><button type="button" data-act="inc" data-f="${f}" data-v="${-stepv}" aria-label="Moins">−</button><b>${val != null ? fmtN(val) : '–'}<small> ${unit}</small></b><button type="button" data-act="inc" data-f="${f}" data-v="${stepv}" aria-label="Plus">+</button></div>`;
  if (p === 'eau') return head('Eau') + waterCard(e.water || 0, S.settings.waterGoal || 2000);
  if (p === 'sport') {
    const sp = e.sports || [];
    return (
      head('Quel sport ?') +
      `<div class="sports">${SPORTS.map(([k, l, ic]) => `<button type="button" data-act="sport" data-v="${k}" class="${sp.includes(k) ? 'on' : ''}"><i>${ic}</i>${l}</button>`).join('')}</div>` +
      (sp.length || e.trained ? `<div class="plabel">Durée</div>${stepper('cardio', e.cardio || 0, 15, 'min')}` : '')
    );
  }
  if (p === 'sommeil') return head('Sommeil') + stepper('sleep', e.sleep, 0.5, 'h') + `<div class="plabel">Qualité</div>${seg('sleepQ', e.sleepQ)}`;
  if (p === 'humeur')
    return head('Humeur') + `<div class="moods">${MOODS.map((m, i) => `<button type="button" data-act="seg" data-f="mood" data-v="${i + 1}" class="${e.mood === i + 1 ? 'on' : ''}"><span>${m}</span><small>${MOOD_TXT[i]}</small></button>`).join('')}</div>`;
  if (p === 'nutrition') {
    const m = S.meals[day] || {};
    const mi = (k, l) => `<label class="mac"><small>${l}</small><input type="number" inputmode="numeric" data-meal="${k}" value="${m[k] ?? ''}" placeholder="–"></label>`;
    return (
      head('Nutrition') +
      `<div class="stepper"><button type="button" data-act="kcal" data-v="-100" aria-label="Moins 100">−</button><b>${m.kcal ? fmtN(m.kcal) : '–'}<small> kcal</small></b><button type="button" data-act="kcal" data-v="100" aria-label="Plus 100">+</button></div>
      <div class="quickk">${[250, 500, 800].map((v) => `<button type="button" data-act="kcal" data-v="${v}">+${v}</button>`).join('')}</div>
      <div class="plabel">Macros (g)</div><div class="macs">${mi('protein', 'Protéines')}${mi('carbs', 'Glucides')}${mi('fat', 'Lipides')}</div>
      <button type="button" class="kgoal" data-act="kcal-set">Objectif : ${fmtN(kcalGoal())} kcal par jour <span>Modifier ›</span></button>
      <button type="button" class="btn light syncb" data-act="health-sync">${icon('spark', 16)} Prendre dans MyFitnessPal</button>
      <button type="button" class="linkbtn mfpimp" data-act="watch-import">Importer l'export MyFitnessPal (.zip)</button>`
    );
  }
  if (p === 'coran') return head('Coran') + stepper('quran', e.quran || 0, 5, 'min');
  if (p === 'priorite') return head('Priorité du jour') + `<input class="bigin" type="text" data-j="priority" value="${h(e.priority)}" placeholder="La chose la plus importante" autocomplete="off">`;
  if (p === 'soir')
    return (
      head('Bilan du soir') +
      `<div class="plabel">Travail</div>${stepper('work', e.work || 0, 0.5, 'h')}
      ${(e.work || 0) >= 0.5 ? `<div class="plabel">Concentration</div>${seg('focus', e.focus)}` : ''}
      <div class="plabel">Alimentation</div>${seg('food', e.food)}
      <div class="prow"><span>Écrans coupés 30 min avant</span>${sw('screens', e.screens)}</div>
      <div class="plabel">Réussite du jour</div><input class="bigin" type="text" data-j="win" value="${h(e.win)}" autocomplete="off">
      <div class="plabel">À améliorer demain</div><input class="bigin" type="text" data-j="improve" value="${h(e.improve)}" autocomplete="off">
      <div class="plabel">Note</div><textarea class="bigin" data-j="note">${h(e.note)}</textarea>`
    );
  return head('');
}
function openPanel(p, fromEl) {
  panel = p;
  const d = $('#sheet');
  const f = $('#sheetForm');
  f.onsubmit = (ev) => ev.preventDefault();
  f.onclick = (ev) => {
    if (ev.target.closest('[data-sheet=cancel]')) closeSheet();
  };
  f.innerHTML = panelHTML(p);
  d.classList.add('panel');
  d.showModal();
  if (!fromEl || reduced()) return;
  // Animation « partagée » : la fenêtre naît de la tuile touchée.
  const a = fromEl.getBoundingClientRect();
  const b = d.getBoundingClientRect();
  d.animate(
    [
      { transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`, borderRadius: '22px', opacity: 0.5 },
      { transform: 'none', opacity: 1 },
    ],
    { duration: 460, easing: 'cubic-bezier(.2,.9,.15,1)' },
  );
  f.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 320, delay: 140, easing: 'ease-out', fill: 'backwards' });
}
function closeSheet() {
  const d = $('#sheet');
  if (!d.open) return;
  if (reduced()) return d.close();
  d.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateY(48px)', opacity: 0 }], { duration: 220, easing: 'cubic-bezier(.4,0,1,1)' }).onfinish = () => d.close();
}
let panelDirty = false;
$('#sheet').addEventListener('close', () => {
  if (panelDirty) {
    panelDirty = false;
    panel = null;
    render();
  }
  panel = null;
  $('#sheet').classList.remove('panel');
});
$('#sheet').addEventListener('click', (e) => {
  if (e.target === $('#sheet')) closeSheet();
});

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
let mpage = null; // sous-page d'Argent ouverte, ou null pour l'écran principal
const MPAGES = {
  comptes: 'Comptes',
  budgets: 'Budgets du mois',
  depenses: 'Dépenses',
  ou: "Où va l'argent",
  recurrents: 'Paiements récurrents',
  epargne: 'Épargne',
  transactions: 'Transactions',
};
function mgo(p) {
  const run = () => {
    mpage = p;
    render();
    window.scrollTo(0, 0);
    const v = $('#view');
    v.classList.remove('enter');
    void v.offsetWidth;
    v.classList.add('enter');
    countUp();
  };
  if (document.startViewTransition && !reduced()) {
    document.documentElement.dataset.dir = p ? 'fwd' : 'back';
    document.startViewTransition(run);
  } else run();
}
function monthNums() {
  const m = monthKey(today());
  const monthTx = S.tx.filter((t) => monthKey(t.date) === m);
  const spent = monthTx.filter((t) => t.type === 'depense').reduce((s, t) => s + Number(t.amount), 0);
  const earned = monthTx.filter((t) => t.type === 'revenu').reduce((s, t) => s + Number(t.amount), 0);
  return { monthTx, spent, earned };
}
function cardComptes() {
  return `<div class="card">
    <h2>Comptes <button type="button" class="add" data-act="acc-new">＋</button></h2>
    ${S.accounts.length ? S.accounts
      .map((a) => {
        const b = balance(a.id);
        return `<div class="row" data-act="acc-edit" data-v="${a.id}"><div class="l"><div>${h(a.name)}</div><div>${h(a.kind || '')}</div></div><div class="r ${b < 0 ? 'neg' : ''}">${fmt$(b)}</div></div>`;
      })
      .join('') : '<div class="empty">Crée ton premier compte avec son solde de départ.</div>'}
  </div>`;
}
function cardBudgets() {
  const { monthTx } = monthNums();
  const cats = S.categories.filter((c) => c.kind === 'depense');
  return `<div class="card">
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
  </div>`;
}
function cardRecurrents() {
  const due = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next));
  return `<div class="card">
    <h2>Paiements récurrents <button type="button" class="add" data-act="rec-new">＋</button></h2>
    ${due.length ? due.map((r) => {
      const late = r.next <= today();
      return `<div class="row"><div class="l" data-act="rec-edit" data-v="${r.id}"><div>${h(r.name)}</div><div>${shortDate(r.next)} · ${h(freqLabel[r.freq])}</div></div>
        <div class="r">${fmt$(r.amount)}</div>${late ? `<button type="button" class="add" data-act="rec-pay" data-v="${r.id}">Payer</button>` : ''}</div>`;
    }).join('') : '<div class="empty">Loyer, abonnements, assurances…</div>'}
  </div>`;
}
const savCur = (g) => (g.account ? balance(g.account) : Number(g.current) || 0);
function cardEpargne() {
  return `<div class="card">
    <h2>Épargne <button type="button" class="add" data-act="sav-new">＋</button></h2>
    ${S.savings.length ? S.savings.map((g) => {
      const cur = savCur(g);
      const pct = g.target ? Math.max(0, Math.min(100, (cur / g.target) * 100)) : 0;
      return `<div class="row" data-act="sav-edit" data-v="${g.id}" style="display:block">
        <div style="display:flex;justify-content:space-between"><span>${h(g.name)}</span><span class="muted">${fmt$(cur)} / ${fmt$(g.target)}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div></div>`;
    }).join('') : '<div class="empty">Fonds d\'urgence, voyage…</div>'}
  </div>`;
}
const recentTx = (n) => [...S.tx].sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).slice(0, n);
function txRow(t) {
  const cat = S.categories.find((c) => c.id === t.category);
  const acc = S.accounts.find((a) => a.id === t.account);
  const sign = t.type === 'depense' ? '−' : t.type === 'revenu' ? '+' : '⇄';
  return `<div class="row" data-act="tx-edit" data-v="${t.id}"><div class="l"><div>${h(t.note || cat?.name || typeLabel[t.type])}</div><div>${shortDate(t.date)} · ${h(acc?.name || '?')}${cat && t.note ? ' · ' + h(cat.name) : ''}</div></div>
        <div class="r ${t.type === 'depense' ? 'neg' : t.type === 'revenu' ? 'pos' : ''}">${sign} ${fmt$(t.amount)}</div></div>`;
}
function cardTransactions() {
  const recent = recentTx(60);
  return `<div class="card">
    <h2>Dernières transactions <span class="h2b"><button type="button" class="add" data-act="bank-import">${icon('file', 15)} Desjardins</button><button type="button" class="add" data-act="tx-new">＋</button></span></h2>
    ${recent.length ? recent.map(txRow).join('') : '<div class="empty">Aucune transaction.</div>'}
  </div>`;
}
function viewArgent() {
  if (mpage && MPAGES[mpage]) {
    setTitle(MPAGES[mpage]);
    const body = {
      comptes: cardComptes,
      budgets: cardBudgets,
      depenses: cardFlow,
      ou: cardDonut,
      recurrents: cardRecurrents,
      epargne: cardEpargne,
      transactions: cardTransactions,
    }[mpage]();
    return `<button type="button" class="mback" data-act="mback">${icon('left', 16)} Argent</button>${body}`;
  }
  mpage = null;
  setTitle('Argent');
  const hideBtn = blurMoney() && moneyOpen ? `<button type="button" class="mhide" data-act="money-hide">${icon('lock', 14)} Masquer</button>` : '';
  const t = today();
  const total = totalBalance();
  const { monthTx, spent, earned } = monthNums();
  const cats = S.categories.filter((c) => c.kind === 'depense' && Number(c.budget));
  const over = cats.filter((c) => monthTx.filter((x) => x.type === 'depense' && x.category === c.id).reduce((a, x) => a + Number(x.amount), 0) > Number(c.budget)).length;
  const budTot = cats.reduce((a, c) => a + Number(c.budget), 0);
  const budSpent = monthTx.filter((x) => x.type === 'depense' && cats.some((c) => c.id === x.category)).reduce((a, x) => a + Number(x.amount), 0);
  const from30 = addDays(t, -29);
  const by = new Map();
  for (const x of S.tx) if (x.type === 'depense' && x.date >= from30 && x.date <= t) by.set(x.category || '', (by.get(x.category || '') || 0) + (Number(x.amount) || 0));
  const top = [...by.entries()].sort((a, b) => b[1] - a[1])[0];
  const next = [...S.recurring].sort((a, b) => a.next.localeCompare(b.next))[0];
  const savTot = S.savings.reduce((a, g) => a + savCur(g), 0);
  const savTarget = S.savings.reduce((a, g) => a + (Number(g.target) || 0), 0);
  const last = recentTx(2);
  const week = sumTx('depense', addDays(t, -6), addDays(t, 1));
  const tile = (p, main, sub = '', extra = '', cls = '') =>
    `<div class="tile mt ${cls}" data-act="mpage" data-v="${p}" role="button" tabindex="0"><span class="mt-h">${MPAGES[p]}</span><span class="chev">${icon('right', 16)}</span>${main}${sub ? `<small class="tl-s">${sub}</small>` : ''}${extra}</div>`;
  return `${hideBtn}<div class="bento mhub">
    <div class="tile span2 mtot beam" data-act="mpage" data-v="comptes" role="button" tabindex="0">
      <span class="tl-h">Solde total</span>
      <b class="tl-v ${total < 0 ? 'neg' : ''}" data-count="${total}" data-fmt="$">${fmt$(total)}</b>
      <small class="tl-s">${S.accounts.length} compte${S.accounts.length > 1 ? 's' : ''}</small>
      <button type="button" class="plus" data-act="money-add" aria-label="Ajouter">${icon('plus', 18)}</button>
    </div>
    <div class="tile mnum" data-act="mpage" data-v="depenses" role="button" tabindex="0">
      <span class="tl-h">Dépensé ce mois</span><b class="tl-m neg">− ${fmt$(spent)}</b>
    </div>
    <div class="tile mnum" data-act="mpage" data-v="depenses" role="button" tabindex="0">
      <span class="tl-h">Gagné ce mois</span><b class="tl-m pos">+ ${fmt$(earned)}</b>
    </div>
    ${tile('comptes', `<b class="tl-m">${S.accounts.length || '–'}</b>`, S.accounts.length ? 'Voir les soldes' : 'Ajouter un compte')}
    ${tile('budgets', `<b class="tl-m ${over ? 'neg' : ''}">${budTot ? `${fmt$(budSpent)}` : '–'}</b>`, budTot ? (over ? `${over} dépassé${over > 1 ? 's' : ''}` : `sur ${fmt$(budTot)}`) : 'Fixer un budget')}
    ${tile('depenses', `<b class="tl-m">${fmt$(week)}</b>`, '7 derniers jours')}
    ${tile('ou', `<b class="tl-m">${top ? h(catName(top[0])) : '–'}</b>`, top ? `${fmt$(top[1])} en 30 jours` : 'Aucune dépense')}
    ${tile('recurrents', `<b class="tl-m">${next ? h(next.name) : '–'}</b>`, next ? `${fmt$(next.amount)} · ${shortDate(next.next)}` : 'Loyer, abonnements…', next && next.next < t ? '<span class="pill r">En retard</span>' : '')}
    ${tile('epargne', `<b class="tl-m">${S.savings.length ? fmt$(savTot) : '–'}</b>`, S.savings.length && savTarget ? `sur ${fmt$(savTarget)}` : "Fonds d'urgence, voyage…")}
    ${tile('transactions', last.length ? `<div class="mtx">${last.map(txRow).join('')}</div>` : '<small class="tl-s">Aucune transaction.</small>', '', '', 'span2')}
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
// ----- Apple Santé (MyFitnessPal, Garmin, COROS) -----
function healthCard() {
  const t = today();
  const hd = S.health[t];
  const hr = hd?.hr;
  const hi = hr ? Math.max(...hr.max.filter((x) => x != null), 1) : 1;
  const lo = hr ? Math.max(30, Math.min(...hr.avg.filter((x) => x != null)) - 15) : 40;
  const peak = hr ? hr.max.indexOf(hr.hi) : -1;
  const imported = S.workouts.filter((x) => x.ext).length;
  const stat = (v, l) => `<div class="stat"><b>${v ?? '–'}</b><span>${l}</span></div>`;
  return `<div class="card hcard">
    <div class="ch"><h2>Cœur & activité</h2><button type="button" class="add" data-act="health-sync">${icon('spark', 14)} Synchroniser</button></div>
    ${
      hr
        ? `<div class="hrc">${hr.avg
            .map((v, i) => `<span title="${i} h : ${v ?? '–'} bpm"><i style="height:${v ? Math.max(4, ((v - lo) / (hi - lo)) * 100) : 0}%" class="${i === peak ? 'pk' : ''}"></i>${hr.max[i] && hr.max[i] > (v || 0) + 4 ? `<em style="bottom:${((hr.max[i] - lo) / (hi - lo)) * 100}%"></em>` : ''}</span>`)
            .join('')}</div>
      <div class="hrx"><span>0 h</span><span>6 h</span><span>12 h</span><span>18 h</span><span>23 h</span></div>
      <p class="hrnote">${peak >= 0 ? `Pic à <b>${hr.hi} bpm</b> vers ${peak} h` : ''}</p>`
        : `<div class="estate"><i>❤️</i><b>Pas encore de données aujourd'hui</b><small>Garmin, COROS et MyFitnessPal passent par Apple Santé.</small></div>`
    }
    <div class="stats s4">${stat(hd?.rest, 'repos')}${stat(hr?.mean, 'moyenne')}${stat(hr?.hi, 'max')}${stat(hd?.steps != null ? fmtN(hd.steps) : null, 'pas')}</div>
    <div class="hmeta">${hd?.active != null ? `${fmtN(hd.active)} kcal actives · ` : ''}${hd ? `synchro à ${new Date(hd.at).toLocaleTimeString('fr-CA', { hour: '2-digit', minute: '2-digit' })}` : ''}</div>
    <details class="how"><summary>Configurer (une seule fois)</summary>
      <ol class="steps">
        <li><b>Brancher les apps sur Santé</b> : MyFitnessPal (Plus → Applis et appareils → Santé), Garmin Connect (Plus → Réglages → Applications connectées → Apple Santé) ou COROS (Profil → Réglages → Applis tierces → Apple Santé). Autorise tout.</li>
        <li><b>Créer le raccourci</b> « LIFE OS Santé » dans l'app Raccourcis — suis le guide de LIFE OS.</li>
        <li>Ensuite, chaque soir : lance le raccourci, puis ici <b>Synchroniser</b> → <b>Coller</b>.</li>
      </ol>
      <button type="button" class="linkbtn" data-act="health-paste">Coller le texte à la main</button>
    </details>
    <div class="hmeta">Fichier montre (.fit) ou export MyFitnessPal (.zip) : <button type="button" class="linkbtn" data-act="watch-import">Importer</button>${imported ? ` · ${imported} importée${imported > 1 ? 's' : ''}` : ''}</div>
  </div>`;
}
async function syncHealth() {
  let txt = '';
  try {
    txt = await navigator.clipboard.readText();
  } catch {
    txt = '';
  }
  const r = HealthSync.parse(txt);
  if (!r) {
    toast('Lance d\'abord le raccourci « LIFE OS Santé »');
    return pasteHealth();
  }
  applyHealth(r);
  save();
  render();
}
function applyHealth(r) {
  const d = r.date || today();
  const prev = S.health[d] || {};
  S.health[d] = { at: new Date().toISOString(), steps: r.pas ?? prev.steps ?? null, active: r.actif ?? prev.active ?? null, rest: r.repos ?? prev.rest ?? null, hr: r.hr || prev.hr || null };
  const parts = [];
  if (r.kcal || r.prot != null || r.gluc != null || r.lip != null) {
    const m = (S.meals[d] ||= {});
    if (r.kcal) Object.assign(m, { kcal: r.kcal, src: 'sante' });
    if (r.prot != null) m.protein = r.prot;
    if (r.gluc != null) m.carbs = r.gluc;
    if (r.lip != null) m.fat = r.lip;
    if (r.kcal) parts.push(`${fmtN(r.kcal)} kcal mangées`);
  }
  if (r.hr) parts.push(`cœur ${r.hr.mean} bpm`);
  if (r.pas != null) parts.push(`${fmtN(r.pas)} pas`);
  toast(parts.length ? `Synchro ✓ ${parts.join(' · ')}` : 'Synchro ✓');
}
function pasteHealth() {
  sheet({
    title: 'Coller les données Santé',
    fields: [{ name: 't', label: 'Texte copié par le raccourci', type: 'textarea', value: '' }],
    saveLabel: 'Importer',
    onSave(v) {
      const r = HealthSync.parse(v.t);
      if (!r) {
        toast('Aucune donnée LIFE OS trouvée');
        return false;
      }
      applyHealth(r);
    },
  });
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
  const imported = S.workouts.filter((x) => x.ext).length;
  return `
  ${healthCard()}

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
      return `<div class="row" data-act="wo-edit" data-v="${x.id}"><span class="wic">${ic}</span><div class="l"><div>${h(x.kind)}${x.ext ? ` <span class="tag">${x.ext.startsWith('mfp|') ? 'MyFitnessPal' : 'montre'}</span>` : ''}</div><div>${shortDate(x.date)}${x.minutes ? ' · ' + x.minutes + ' min' : ''}${x.km ? ' · ' + fmtN(x.km) + ' km' : ''}${x.hr ? ' · ' + x.hr + ' bpm' : ''}${x.kcal ? ' · ' + x.kcal + ' kcal' : ''}${vol ? ' · ' + Math.round(vol) + ' kg soulevés' : ''}</div></div><div class="r muted">›</div></div>`;
    }).join('') || '<div class="empty">Aucune séance.</div>'}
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
        <div class="tl" data-act="task-edit" data-v="${x.id}"><b>${h(x.title)}</b>${due || g || pr || x.rep ? `<small>${x.rep ? `<span class="tag">🔁 ${REP_LBL[x.rep]}</span> ` : ''}${due}${g ? ` <span class="tag">🎯 ${h(g.title)}</span>` : ''}${pr ? ` <span class="tag">📁 ${h(pr.name)}</span>` : ''}</small>` : ''}</div>
        ${delBtn(x)}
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
      <select name="d" aria-label="Échéance"><option value="0">Aujourd'hui</option><option value="1">Demain</option><option value="7">Dans 1 sem.</option><option value="">Sans date</option><option value="r:jour">Chaque jour</option><option value="r:semaine">Chaque semaine</option></select>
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
const opts = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${String(cur ?? '') === String(v) ? 'selected' : ''}>${l}</option>`).join('');
function kcalCalcLine() {
  const c = kcalCalc();
  if (!c) return 'Remplis ton profil pour calculer tes calories.';
  if (S.settings.kcalAuto !== false) return `Calculé d'après ton profil : <b>${fmtN(c)} kcal</b>`;
  return `Conseillé : <b>${fmtN(c)} kcal</b> <button type="button" class="linkbtn" data-act="kcal-auto">Utiliser</button>`;
}
function refreshKcal() {
  const c = $('#kcalCalc');
  if (c) c.innerHTML = kcalCalcLine();
  const i = $('#kcalIn');
  if (i && document.activeElement !== i) i.value = kcalGoal();
}
function viewReglages() {
  setTitle('Réglages');
  const st = S.settings;
  const cur = document.documentElement.dataset.theme;
  return `<div class="set">
  <div class="slabel">Thème</div>
  <div class="themes">${THEMES.map(([k, l, acc, bg]) => `<button type="button" data-act="theme" data-v="${k}" class="${cur === k ? 'on' : ''}" style="--sw-acc:${acc};--sw-bg:${bg}"><i></i><span>${l}</span></button>`).join('')}</div>
  <div class="slabel">Profil</div>
  <div class="card list">
    <div class="field"><label>Sexe</label><select data-sett="sex">${opts([['', '—'], ['h', 'Homme'], ['f', 'Femme']], st.sex)}</select></div>
    <div class="field"><label>Année de naissance</label><input type="number" inputmode="numeric" data-set="birthYear" value="${st.birthYear ?? ''}" placeholder="2000"></div>
    <div class="field"><label>Taille (cm)</label><input type="number" inputmode="decimal" data-set="heightCm" value="${st.heightCm ?? ''}"></div>
    <div class="field"><label>Poids (kg)</label><input type="number" inputmode="decimal" data-weight="1" value="${lastKg() ?? ''}"></div>
    <div class="field"><label>Activité</label><select data-sett="activity">${opts(ACTIVITY, st.activity || '1.375')}</select></div>
    <div class="field"><label>Objectif</label><select data-sett="kgoal">${opts(KGOALS, st.kgoal || '0')}</select></div>
  </div>
  <div class="slabel">Chaque jour</div>
  <div class="card list">
    <div class="field"><label>Calories</label><input type="number" inputmode="numeric" data-set="kcalGoal" id="kcalIn" value="${kcalGoal()}"></div>
    <div class="kcalc" id="kcalCalc">${kcalCalcLine()}</div>
    <div class="field"><label>Eau (ml)</label><input type="number" inputmode="numeric" data-set="waterGoal" value="${st.waterGoal ?? ''}"></div>
  </div>
  <div class="slabel">Habitudes</div>
  <div class="card list">
    ${S.habits.map((x) => `<div class="row"><div class="l"><div>${h(x.name)}</div></div><button type="button" class="sq" data-act="habit-del" data-v="${x.id}" aria-label="Retirer">${icon('close', 14)}</button></div>`).join('')}
    <button type="button" class="rowbtn" data-act="habit-new">${icon('plus', 16)} Ajouter</button>
  </div>
  <div class="slabel">Synchronisation</div>
  ${syncCard()}
  <div class="slabel">Données</div>
  <div class="minibtns"><button type="button" data-act="export">Sauvegarder</button><button type="button" data-act="import">Restaurer</button></div>
  <div class="slabel">Sécurité</div>
  <div class="card list"><div class="prow sw1"><span>Flouter l'argent</span><button type="button" class="switch ${blurMoney() ? 'on' : ''}" data-act="money-blur" aria-pressed="${blurMoney()}" aria-label="Flouter l'argent"></button></div></div>
  <div class="minibtns"><button type="button" data-act="lock">Verrouiller</button><button type="button" data-act="pin">Code</button><button type="button" class="danger" data-act="wipe">Effacer</button></div>
  <div class="foot">LIFE OS ${APP_VERSION}${S.settings.lastBackup ? ` · sauvegardé le ${shortDate(S.settings.lastBackup)}` : ''}</div>
  </div>`;
}

// ---------- Formulaires (feuille du bas) ----------
function sheet({ title, fields, onSave, onDelete, saveLabel = 'Enregistrer', intro = '' }) {
  panel = null;
  pasteWait = 0;
  $('#sheet').classList.remove('panel');
  if ($('#sheet').open) $('#sheet').close();
  const f = $('#sheetForm');
  f.innerHTML = `<h3>${h(title)}</h3>${intro}${fields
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
    if (a === 'cancel') ($('#sheet').close(), (pasteWait = 0));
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
  panel = null;
  $('#sheet').classList.remove('panel');
  if ($('#sheet').open) $('#sheet').close();
  const f = $('#sheetForm');
  f.innerHTML = `<h3>${h(title)}</h3>${html}<div class="btns" style="grid-template-columns:1fr"><button type="button" class="btn" data-sheet="cancel">Fermer</button></div>`;
  f.onsubmit = (e) => e.preventDefault();
  f.onclick = (e) => {
    if (e.target.dataset.sheet === 'cancel') $('#sheet').close();
  };
  $('#sheet').showModal();
}
const accOpts = () => S.accounts.map((a) => [a.id, a.name]);

// ----- Synchronisation ordinateur ↔ téléphone -----
// Réglages propres à chaque appareil (jamais envoyés)
const LOCAL_SET = ['passkey', 'lastBackup', 'moneyBlur', 'theme'];
let syncBusy = false;
let syncTimer = null;
let syncEtag = '';
let syncSeen = '';
let syncLastCheck = 0;
// Vérifie s'il y a du neuf sur l'autre appareil ; ne télécharge que dans ce cas.
async function syncCheck() {
  const cfg = S?._sync;
  if (!cfg || syncBusy || !navigator.onLine) return;
  syncLastCheck = Date.now();
  try {
    const r = await LifeSync.latest(cfg, syncEtag);
    if (!r.same) (syncEtag = r.etag), (syncSeen = r.version);
  } catch {
    return;
  }
  if (S?._sync && syncSeen && syncSeen !== S._sync.ver) syncNow();
}
function syncPayload() {
  const { _sync, _syncBase, ...d } = S;
  const st = { ...d.settings };
  for (const k of LOCAL_SET) delete st[k];
  return JSON.parse(JSON.stringify({ ...d, settings: st }));
}
function syncSoon(ms = 1500) {
  if (!S?._sync) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(), ms);
}
// Pas de mise à jour de l'écran pendant qu'on tape ou qu'une feuille est ouverte
const syncBlocked = () => $('#sheet').open || (document.activeElement && $('#view').contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName));
function syncOwner() {
  const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
  return m ? m[1] : localStorage.getItem('lifeos-owner') || '';
}
// Premier jumelage : les deux appareils avaient leurs propres catégories, habitudes, comptes…
function dedupeJoin(d) {
  const remap = new Map();
  const n = (x) => String(x || '').trim().toLowerCase();
  const uniq = (list, keyf) => {
    const seen = new Map();
    return (list || []).filter((x) => {
      const k = keyf(x);
      if (!k) return true;
      if (seen.has(k)) return remap.set(x.id, seen.get(k)), false;
      seen.set(k, x.id);
      return true;
    });
  };
  d.categories = uniq(d.categories, (c) => `${n(c.name)}|${c.kind}`);
  d.habits = uniq(d.habits, (x) => n(x.name));
  d.accounts = uniq(d.accounts, (a) => `${n(a.name)}|${a.kind}`);
  const walk = (o) => {
    if (Array.isArray(o)) return o.map(walk);
    if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [remap.get(k) || k, walk(v)]));
    return typeof o === 'string' && remap.has(o) ? remap.get(o) : o;
  };
  if (remap.size) d = walk(d);
  d.tx = uniq(d.tx, (t) => (t.ext ? `${t.account}|${t.ext}` : ''));
  d.workouts = uniq(d.workouts, (w) => w.ext || '');
  d.weights = uniq(d.weights, (w) => w.date);
  d.tasks = uniq(d.tasks, (t) => (t.done ? '' : `${n(t.title)}|${t.due || ''}`));
  for (const e of Object.values(d.journal || {})) if (Array.isArray(e?.habits)) e.habits = [...new Set(e.habits)];
  return d;
}
function applyMerged(m) {
  const loc = {};
  for (const k of LOCAL_SET) if (S.settings[k] !== undefined) loc[k] = S.settings[k];
  const keep = { _sync: S._sync };
  S = normalize({ ...JSON.parse(JSON.stringify(m)), ...keep });
  S.settings = { ...S.settings, ...loc };
}
async function syncNow(manual) {
  const cfg = S?._sync;
  if (!cfg) return;
  if (syncBusy) return syncSoon(1500);
  if (!navigator.onLine) {
    if (manual) toast('Pas de connexion internet');
    return;
  }
  syncBusy = true;
  let changed = false;
  let again = false;
  try {
    if (cfg.pair && Date.now() > cfg.pair.exp) LifeSync.drop(cfg, cfg.pair.id), delete cfg.pair;
    // Chemin rapide : rien de neuf en ligne depuis notre dernière synchro → on envoie directement.
    let fast = false;
    if (S._syncBase && cfg.ver) {
      const lt = await LifeSync.latest(cfg, '').catch(() => ({}));
      if (lt.version && lt.version === cfg.ver) {
        fast = true;
        const local = syncPayload();
        if (!LifeSync.eq(local, S._syncBase)) {
          const pushed = await LifeSync.push(cfg, local);
          await new Promise((r) => setTimeout(r, 1500));
          const now = await LifeSync.version(cfg).catch(() => '');
          if (now && pushed && now !== pushed) again = true;
          else {
            S._syncBase = local;
            cfg.ver = syncSeen = pushed;
            cfg.at = Date.now();
            cfg.err = '';
          }
        }
      }
    }
    for (let i = 0; i < 3 && !fast; i++) {
      const remote = await LifeSync.pull(cfg);
      if (!S?._sync) return;
      const local = syncPayload();
      const first = !S._syncBase;
      let merged = remote.data ? LifeSync.merge(first ? undefined : S._syncBase, local, remote.data) : local;
      if (first && remote.data) merged = dedupeJoin(merged);
      changed = !LifeSync.eq(merged, local);
      if (changed && syncBlocked() && !manual) return syncSoon(4000);
      let pushed = '';
      if (!remote.data || !LifeSync.eq(merged, remote.data)) {
        const v = await LifeSync.version(cfg).catch(() => '');
        if (v && remote.version && v !== remote.version && i < 2) continue; // l'autre appareil vient d'écrire : on refusionne
        pushed = (await LifeSync.push(cfg, merged)) || '-';
      }
      if (changed) applyMerged(merged);
      // Les deux appareils ont écrit au même moment ? Si notre version a été remplacée,
      // on garde l'ancienne base : la prochaine fusion remettra nos changements.
      if (pushed) {
        await new Promise((r) => setTimeout(r, 1500));
        const now = await LifeSync.version(cfg).catch(() => '');
        if (now && pushed !== '-' && now !== pushed) {
          again = true;
          break;
        }
      }
      S._syncBase = merged;
      S._sync.ver = syncSeen = pushed && pushed !== '-' ? pushed : remote.version;
      S._sync.at = Date.now();
      S._sync.err = '';
      break;
    }
  } catch (e) {
    if (S?._sync) S._sync.err = e.status === 401 ? 'Jeton GitHub refusé ou expiré' : e.status === 404 ? 'Copie introuvable sur GitHub' : 'Pas de connexion à GitHub';
    if (manual) toast(S?._sync?.err || 'Erreur de synchronisation');
  } finally {
    syncBusy = false;
  }
  if (!S) return;
  await flush();
  if (changed && !syncBlocked()) render();
  else if (tab === 'reglages' && !syncBlocked()) render();
  if (again) syncSoon(800);
  if (changed) toast('Mis à jour depuis ton autre appareil');
  else if (manual && !S._sync?.err) toast('Synchronisé ✓');
}
function syncCard() {
  const c = S._sync;
  if (!c)
    return `<div class="card list syncc">
    <p class="sdesc">Les mêmes données sur ton ordinateur et ton téléphone. Tout est chiffré avant de partir : seuls tes appareils peuvent le lire.</p>
    <button type="button" class="rowbtn" data-act="sync-first">${icon('up', 16)} Commencer ici (ordinateur)</button>
    <button type="button" class="rowbtn" data-act="sync-join">${icon('down', 16)} J'ai un code de jumelage</button>
  </div>`;
  const when = c.at ? new Date(c.at).toLocaleString('fr-CA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'jamais';
  return `<div class="card list syncc">
    <div class="prow"><span><i class="sdot ${c.err ? 'bad' : 'ok'}"></i>${c.err ? h(c.err) : 'Synchronisé'}</span><small>${when}</small></div>
    <button type="button" class="rowbtn" data-act="sync-now">${icon('spark', 16)} Synchroniser maintenant</button>
    <button type="button" class="rowbtn" data-act="sync-pair">${icon('plus', 16)} Jumeler un autre appareil</button>
    <button type="button" class="rowbtn dim" data-act="sync-stop">${icon('close', 16)} Arrêter sur cet appareil</button>
  </div>`;
}
const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=gist&description=LIFE%20OS%20synchro';
function syncFirstSheet() {
  sheet({
    title: 'Synchroniser tes appareils',
    saveLabel: 'Activer',
    intro: `<ol class="steps">
      <li>Ouvre <a href="${TOKEN_URL}" target="_blank" rel="noopener">ce lien GitHub</a> (connecte-toi si demandé).</li>
      <li>À <b>Expiration</b>, choisis <b>No expiration</b>. La case <b>gist</b> est déjà cochée : ne coche rien d'autre.</li>
      <li>En bas, touche <b>Generate token</b>, puis copie le code qui commence par <b>ghp_</b>.</li>
      <li>Colle-le ici et touche <b>Activer</b>.</li></ol>
      <small class="sfine">Ce jeton permet seulement de gérer des « gists ». Tes données y sont gardées chiffrées, illisibles pour GitHub.</small>`,
    fields: [{ name: 'token', label: 'Jeton GitHub', ph: 'ghp_…', required: true }],
    onSave(v) {
      syncStart(String(v.token || '').trim());
      return false;
    },
  });
}
async function syncStart(token) {
  if (!/^(ghp_|github_pat_|gho_)\w{20,}$/.test(token)) return toast('Colle le jeton complet (il commence par ghp_)');
  toast('Connexion à GitHub…');
  try {
    const login = await LifeSync.checkToken(token);
    const own = syncOwner();
    if (own && login.toLowerCase() !== own.toLowerCase()) return toast(`Ce jeton est celui de ${login}, pas de ${own}`);
    await flush();
    const cfg = await LifeSync.create(token, syncPayload());
    S._sync = { gist: cfg.gist, key: cfg.key, token: cfg.token, ver: cfg.version, at: Date.now(), err: '' };
    S._syncBase = syncPayload();
    await flush();
    $('#sheet').close();
    render();
    syncPair();
  } catch (e) {
    toast(e.status === 401 ? 'Jeton refusé : recopie-le' : 'Impossible de joindre GitHub');
  }
}
async function syncPair() {
  const cfg = S._sync;
  if (!cfg) return;
  toast('Création du code…');
  try {
    if (cfg.pair) LifeSync.drop(cfg, cfg.pair.id);
    const o = await LifeSync.offer(cfg);
    cfg.pair = { id: o.pairGist, exp: o.exp };
    save();
    info(
      'Code de jumelage',
      `<div class="paircode">${o.code}</div>
      <ol class="steps"><li>Sur ton <b>téléphone</b>, ouvre LIFE OS → <b>Réglages</b> → <b>Synchronisation</b>.</li>
      <li>Touche <b>J'ai un code de jumelage</b> et tape ce code.</li></ol>
      <small class="sfine">Valable 15 minutes, une seule fois.</small>`,
    );
  } catch (e) {
    toast(e.status === 401 ? 'Jeton GitHub refusé ou expiré' : 'Impossible de créer le code');
  }
}
function syncJoinSheet() {
  sheet({
    title: 'Jumeler cet appareil',
    saveLabel: 'Jumeler',
    intro: `<ol class="steps"><li>Sur ton <b>ordinateur</b> : Réglages → Synchronisation → <b>Jumeler un autre appareil</b> (ou <b>Commencer ici</b> la première fois).</li><li>Tape ici le code affiché.</li></ol>
      <small class="sfine">Les données de cet appareil et celles de l'autre seront combinées.</small>`,
    fields: [{ name: 'code', label: 'Code de jumelage', ph: 'ABCD-EFGH-JKMN', required: true }],
    onSave(v) {
      syncJoin(v.code);
      return false;
    },
  });
}
async function syncJoin(code) {
  const owner = syncOwner();
  if (!owner) return toast('Ouvre l\'app depuis son adresse github.io');
  toast('Recherche du code…');
  try {
    const cfg = await LifeSync.join(owner, code);
    S._sync = { ...cfg, at: 0, err: '' };
    delete S._syncBase;
    $('#sheet').close();
    await syncNow(true);
    render();
  } catch (e) {
    toast(e.status === 0 ? e.message : e.status === 404 ? 'Code introuvable : vérifie-le, ou crée-en un nouveau' : e.status === 410 ? 'Code expiré : crée-en un nouveau' : 'Impossible de joindre GitHub');
  }
}

// ----- Import Desjardins (fichier CSV ou OFX d'AccèsD) -----
const BANK_ALT = `<div class="altw"><b>Deux solutions sans fichier sur l'iPhone :</b>
  <button type="button" class="addopt" data-act="bank-paste"><span>${icon('file', 20)}</span><b>Coller les transactions</b><small>Copie la liste dans AccèsD, colle-la ici</small></button>
  <div class="note"><b>Sur l'ordinateur</b> : télécharge le CSV dans AccèsD, ouvre LIFE OS sur l'ordi → Argent → <b>＋</b> → Importer (ou <b>glisse le fichier</b> sur la fenêtre). La synchro l'envoie au téléphone en quelques secondes.</div></div>`;
function bankPasteSheet() {
  sheet({
    title: 'Coller les transactions',
    saveLabel: 'Importer',
    intro: `<ol class="steps">
      <li>Dans <b>AccèsD</b> (Safari), ouvre ton compte pour voir la <b>liste des transactions</b>. Ou ouvre le fichier CSV/OFX téléchargé.</li>
      <li>Appuie longuement sur le texte → <b>Tout sélectionner</b> → <b>Copier</b>.</li>
      <li>Reviens ici (si l'app demande ton code, cette fenêtre se rouvre) et touche <b>Coller</b>, puis <b>Importer</b>.</li></ol>
      <button type="button" class="btn light pastebtn" data-act="paste-clip">${icon('down', 16)} Coller</button>`,
    fields: [{ name: 'txt', label: 'Transactions', type: 'textarea', value: '' }],
    onSave(v) {
      pasteWait = 0;
      const accts = BankImport.parseText(v.txt);
      if (!accts.length || !accts.some((a) => a.txs.length)) {
        toast('Aucune transaction trouvée : il faut des dates et des montants');
        return false;
      }
      hiddenAt = 0;
      setTimeout(() => bankRoute(accts), 60);
    },
  });
  pasteWait = Date.now();
}
const BANK_HOW = `<details class="howto"><summary>Comment obtenir le fichier ?</summary><ol>
  <li>Ouvre <b>AccèsD dans Safari</b> (desjardins.com), pas dans l'app Desjardins.</li>
  <li><b>Rechercher des transactions</b> → <b>téléchargez la liste de transactions</b>.</li>
  <li>Choisis la période, coche <b>tous tes comptes et ta carte</b>, format <b>CSV</b> (ou OFX), puis <b>Télécharger</b>.</li>
  <li>Reviens ici : <b>＋</b> → <b>Importer un relevé</b> → dossier <b>Téléchargements</b>.</li>
  <li>Pour <b>Koho</b> : dans l'app Koho, profil → Réglages → <b>Documents</b> → <b>Monthly statements</b>, choisis le mois et le format <b>CSV</b>. Koho ne fournit que les mois terminés.</li>
  <li><b>Plus simple :</b> fais-le sur l'<b>ordinateur</b> (télécharge le CSV, puis glisse-le sur LIFE OS ouvert dans Argent). La synchro l'envoie au téléphone.</li>
  <li>Le fichier ne s'ouvre pas sur l'iPhone ? Utilise <b>Coller les transactions</b>.</li></ol>
  <small>Le fichier est lu sur ton appareil seulement. Réimporter la même période n'ajoute aucun doublon.</small></details>`;
function moneyAdd() {
  const last = S.settings.lastBankImport;
  info(
    'Ajouter',
    `<div class="addch">
      <button type="button" class="addopt" data-act="bank-import"><span>${icon('bank', 22)}</span><b>Importer un relevé</b><small>${last ? `Dernier import : ${shortDate(last)}` : 'Fichier CSV ou OFX (Desjardins, Koho)'}</small></button>
      <button type="button" class="addopt" data-act="bank-paste"><span>${icon('file', 22)}</span><b>Coller les transactions</b><small>Copiées depuis AccèsD ou depuis le fichier</small></button>
      <button type="button" class="addopt" data-act="tx-new"><span>${icon('plus', 22)}</span><b>Transaction</b><small>Dépense, revenu ou virement</small></button>
    </div>${BANK_HOW}`,
  );
}
const dayGap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const BANK_NAME = { 'Chèque': 'Desjardins chèque', 'Épargne': 'Desjardins épargne', 'Carte de crédit': 'Visa Desjardins', 'Marge de crédit': 'Marge Desjardins', 'Prêt': 'Prêt Desjardins', Compte: 'Desjardins' };
function bankName(a, all) {
  const base = BANK_NAME[a.kind] || 'Desjardins';
  const twin = all.filter((x) => x.kind === a.kind).length > 1 || S.accounts.some((x) => x.name === base);
  return twin && a.last ? `${base} ···${a.last}` : base;
}
function bankGuessAcc(a) {
  if (/koho/i.test(`${a.label} ${a.key}`)) {
    const k = S.accounts.find((x) => /koho/i.test(x.name));
    if (k) return k.id;
  }
  const same = S.accounts.filter((x) => x.kind === a.kind);
  const named = same.filter((x) => /desjardins|visa|caisse/i.test(x.name));
  const pick = named.length === 1 ? named[0] : same.length === 1 && /desjardins|visa|caisse/i.test(same[0].name) ? same[0] : null;
  // Même compte même s'il a déjà été importé dans l'autre format (CSV ↔ OFX)
  return pick ? pick.id : 'new';
}
// Lecture d'un fichier choisi (FileReader si le navigateur n'a pas Blob.arrayBuffer)
const readBuf = (f) =>
  typeof f.arrayBuffer === 'function'
    ? f.arrayBuffer()
    : new Promise((ok, ko) => {
        const r = new FileReader();
        r.onload = () => ok(r.result);
        r.onerror = () => ko(r.error);
        r.readAsArrayBuffer(f);
      });
// Pourquoi un fichier est refusé, d'après ce qu'il contient vraiment
const BANK_WHY = {
  vide: 'Le fichier est <b>vide</b> (0 octet). Sur iPhone, ça arrive quand le téléchargement n\'est pas allé au bout, ou que le fichier est encore dans iCloud. Télécharge-le de nouveau depuis AccèsD.',
  pdf: 'C\'est un <b>relevé PDF</b>. Il faut l\'export des transactions en <b>CSV</b> ou <b>OFX</b>.',
  image: 'C\'est une <b>image</b>. Il faut l\'export des transactions en <b>CSV</b> ou <b>OFX</b>.',
  zip: 'C\'est un <b>fichier compressé</b> (.zip). Ouvre-le d\'abord dans Fichiers (un toucher le décompresse), puis choisis le fichier qui en sort.',
  excel: 'C\'est un <b>fichier Excel</b>. Choisis plutôt le format <b>CSV</b> ou <b>OFX</b> au moment du téléchargement.',
  html: 'C\'est une <b>page web</b>, pas le relevé : la banque a sans doute affiché une page (session expirée ou erreur) au lieu du fichier. Reconnecte-toi à AccèsD dans Safari et télécharge-le de nouveau.',
  'ofx-vide': 'C\'est bien un fichier <b>OFX</b>, mais il ne contient <b>aucune opération</b> ni solde. Choisis une période plus longue au moment du téléchargement.',
  'ofx-illisible': 'C\'est bien un fichier <b>OFX</b> avec des opérations, mais leur format n\'est pas encore pris en charge. Fais une capture de ce message et envoie-la à Claude.',
  erreur: 'Le fichier n\'a pas pu être lu. Télécharge-le de nouveau, ou utilise une des solutions ci-dessous.',
  lecture: 'L\'iPhone n\'a <b>pas réussi à ouvrir</b> ce fichier (« fichier introuvable » : souvent il est resté dans iCloud ou le téléchargement n\'est pas fini). Utilise une des deux solutions ci-dessous : elles marchent sans passer par Fichiers.',
  texte: 'Ce fichier ne ressemble pas à un export de transactions. Il faut le fichier <b>.csv</b> ou <b>.ofx</b> téléchargé depuis AccèsD (ou Koho).',
};
async function bankFiles(files) {
  hiddenAt = 0;
  toast('Lecture du fichier…');
  const byKey = new Map();
  const seenFiles = [];
  const whyBad = [];
  let format = '';
  for (const f of files) {
    seenFiles.push(`${f.name || 'sans nom'} (${Math.max(1, Math.round(f.size / 1024))} Ko)`);
    try {
      const buf = await readBuf(f);
      const r = BankImport.parse(buf, f.name);
      if (!r.accounts.length) whyBad.push(BankImport.sniff(buf));
      format ||= r.format;
      for (const a of r.accounts) {
        const o = byKey.get(a.key);
        if (!o) byKey.set(a.key, a);
        else {
          const ids = new Set(o.txs.map((t) => t.id));
          o.txs.push(...a.txs.filter((t) => !ids.has(t.id)));
          if (a.balDate && (!o.balDate || a.balDate >= o.balDate)) (o.balance = a.balance), (o.balDate = a.balDate);
        }
      }
    } catch (e) {
      whyBad.push(/NotFound|NotReadable|Security|Abort/i.test(e?.name || '') ? 'lecture' : 'erreur');
      console.warn('Import bancaire', e);
    }
  }
  const accts = [...byKey.values()];
  if (!accts.length) {
    const why = BANK_WHY[whyBad[0]] || BANK_WHY.texte;
    return info('Fichier non reconnu', `<div class="note">Fichier choisi : <b>${h(seenFiles.join(', '))}</b><br>${why}</div>${BANK_ALT}${BANK_HOW}`);
  }
  bankRoute(accts);
}
// Texte collé : on demande toujours à quel compte il appartient (il n'a pas de numéro de compte)
function bankRoute(accts) {
  const map = (S.settings.bankMap ||= {});
  const need = accts.filter((a) => a.key.startsWith('colle|') || !(map[a.key] && byId(S.accounts, map[a.key])));
  if (!need.length) {
    const r = bankApply(accts);
    save();
    render();
    return bankReport(r);
  }
  sheet({
    title: 'Importer un relevé',
    saveLabel: 'Importer',
    fields: need.map((a, i) => ({
      name: 'a' + i,
      label: `${a.kind}${a.last ? ` ···${a.last}` : ''} · ${a.txs.length} opération${a.txs.length > 1 ? 's' : ''}${a.balance != null ? ` · solde ${fmt$(a.balance)}` : ''}`,
      type: 'select',
      value: a.key.startsWith('colle|') && map[a.key] && byId(S.accounts, map[a.key]) ? map[a.key] : bankGuessAcc(a),
      options: [['new', `＋ Nouveau compte : ${bankName(a, accts)}`], ...accOpts(), ['skip', 'Ne pas importer']],
    })),
    onSave(v) {
      need.forEach((a, i) => {
        const x = v['a' + i];
        if (x === 'skip') a.skip = true;
        else if (x === 'new') {
          const acc = { id: uid(), name: bankName(a, accts), kind: a.kind === 'Compte' ? 'Chèque' : a.kind, opening: 0 };
          S.accounts.push(acc);
          map[a.key] = acc.id;
        } else map[a.key] = x;
      });
      const r = bankApply(accts);
      setTimeout(() => bankReport(r), 80);
    },
  });
}
function bankCat(name, kind) {
  let c = S.categories.find((x) => x.kind === kind && x.name.toLowerCase() === name.toLowerCase());
  if (!c) S.categories.push((c = { id: uid(), name, kind, budget: null }));
  return c.id;
}
function bankNote(desc) {
  const d = String(desc || '').replace(/\s+/g, ' ').trim();
  if (BankImport.isTransfer(d)) return d.slice(0, 70);
  const parts = d.split('/').map((x) => x.trim()).filter((x) => /[a-zà-ÿ]{2}/i.test(x));
  return (parts.length > 1 ? parts[parts.length - 1] : d).replace(/\s+#?\d{3,}\b.*$/, '').slice(0, 70) || d.slice(0, 70);
}
function learnCat(t, v) {
  const mk = BankImport.merchant(t.note);
  if (!mk) return;
  (S.settings.merchCat ||= {})[mk] = v.category;
  for (const x of S.tx) if (x !== t && x.ext && !x.category && x.type === v.type && BankImport.merchant(x.note) === mk) x.category = v.category;
}
// Solde d'un compte à une date (opérations jusqu'à ce jour inclus)
function balanceAt(accId, d) {
  let b = 0;
  for (const t of S.tx) {
    if (t.date > d) continue;
    const m = Number(t.amount) || 0;
    if (t.account === accId) b += t.type === 'revenu' ? m : -m;
    if (t.type === 'transfert' && t.to === accId) b += m;
  }
  return b;
}
function bankApply(accts) {
  const map = S.settings.bankMap || {};
  const learned = S.settings.merchCat || {};
  const seen = new Set();
  for (const t of S.tx) {
    if (t.ext) seen.add(t.ext);
    if (t.ext2) seen.add(t.ext2);
  }
  const r = { added: 0, dup: 0, linked: 0, transfers: 0, uncat: 0, accs: [] };
  const fresh = [];
  for (const a of accts) {
    const accId = !a.skip && map[a.key];
    if (!accId || !byId(S.accounts, accId)) continue;
    for (const ft of a.txs) {
      if (seen.has(ft.id)) {
        r.dup++;
        continue;
      }
      seen.add(ft.id);
      const type = ft.amt < 0 ? 'depense' : 'revenu';
      const amount = Math.round(Math.abs(ft.amt) * 100) / 100;
      const mk = BankImport.merchant(ft.desc);
      const same = (t) => Math.abs(Number(t.amount) - amount) < 0.005;
      // Même opération déjà importée depuis l'autre format (CSV ↔ OFX)
      const pre = ft.id.split('|')[0];
      if (S.tx.some((t) => t.ext && t.account === accId && t.type === type && same(t) && t.date === ft.date && (!t.ext.startsWith(pre + '|') || BankImport.merchant(t.note) === mk))) {
        r.dup++;
        continue;
      }
      // Opération saisie à la main : on la relie au lieu de la doubler
      const manual = S.tx.find((t) => !t.ext && t.account === accId && t.type === type && same(t) && dayGap(t.date, ft.date) <= 3);
      if (manual) {
        manual.ext = ft.id;
        const g = !manual.category && BankImport.guess(ft.desc, ft.amt);
        if (g && g.kind === type) manual.category = bankCat(g.cat, g.kind);
        r.linked++;
        continue;
      }
      // Autre côté d'un virement déjà importé
      const xfer = BankImport.isTransfer(ft.desc) || BankImport.isCardPayment(ft.desc);
      const half = xfer && S.tx.find((t) => t.type === 'transfert' && same(t) && dayGap(t.date, ft.date) <= 3 && (type === 'revenu' ? t.to === accId && !t.ext2 : t.account === accId && !t.ext));
      if (half) {
        if (type === 'revenu') half.ext2 = ft.id;
        else half.ext = ft.id;
        r.dup++;
        continue;
      }
      // L'autre côté avait été importé seul (ex. paiement Visa vu d'abord dans le compte chèque) : on en fait un virement
      const other = xfer && S.tx.find((t) => t.ext && !t.ext2 && t.account !== accId && same(t) && dayGap(t.date, ft.date) <= 3 && t.type === (type === 'revenu' ? 'depense' : 'revenu') && (BankImport.isTransfer(t.note) || BankImport.isCardPayment(t.note)));
      if (other) {
        if (type === 'depense') (other.to = other.account), (other.account = accId);
        else other.to = accId;
        Object.assign(other, { type: 'transfert', category: '', ext2: ft.id });
        r.transfers++;
        continue;
      }
      fresh.push({ accId, kind: a.kind, ft, type, amount, mk, xfer });
    }
  }
  const used = new Set();
  const push = (t) => (S.tx.push({ id: uid(), to: '', category: '', ...t }), r.added++);
  // Virements entre deux comptes du même fichier
  for (const o of fresh) {
    if (o.type !== 'depense' || used.has(o)) continue;
    const p = fresh.find((i) => !used.has(i) && i.type === 'revenu' && i.accId !== o.accId && Math.abs(i.amount - o.amount) < 0.005 && dayGap(i.ft.date, o.ft.date) <= 3 && (o.xfer || i.xfer));
    if (!p) continue;
    used.add(o).add(p);
    push({ ext: o.ft.id, ext2: p.ft.id, date: o.ft.date, type: 'transfert', amount: o.amount, account: o.accId, to: p.accId, note: bankNote(o.ft.desc) });
    r.transfers++;
  }
  const cards = S.accounts.filter((a) => a.kind === 'Carte de crédit');
  const cheques = S.accounts.filter((a) => a.kind === 'Chèque');
  for (const o of fresh) {
    if (used.has(o)) continue;
    const acc = byId(S.accounts, o.accId);
    const isCard = acc.kind === 'Carte de crédit';
    // Paiement de la carte depuis le compte chèque (ou reçu sur la carte)
    if (o.type === 'depense' && !isCard && cards.length === 1 && BankImport.isCardPayment(o.ft.desc)) {
      push({ ext: o.ft.id, date: o.ft.date, type: 'transfert', amount: o.amount, account: o.accId, to: cards[0].id, note: bankNote(o.ft.desc) });
      r.transfers++;
      continue;
    }
    if (o.type === 'revenu' && isCard && cheques.length === 1 && o.xfer) {
      push({ ext: '', ext2: o.ft.id, date: o.ft.date, type: 'transfert', amount: o.amount, account: cheques[0].id, to: o.accId, note: bankNote(o.ft.desc) });
      r.transfers++;
      continue;
    }
    let category = learned[o.mk] && S.categories.some((c) => c.id === learned[o.mk] && c.kind === o.type) ? learned[o.mk] : '';
    if (!category) {
      const g = BankImport.guess(o.ft.desc, o.type === 'depense' ? -o.amount : o.amount);
      if (g && g.kind === o.type) category = bankCat(g.cat, g.kind);
    }
    if (!category && o.type === 'depense') r.uncat++;
    push({ ext: o.ft.id, date: o.ft.date, type: o.type, amount: o.amount, account: o.accId, category, note: bankNote(o.ft.desc) });
  }
  // Le solde suit celui de Desjardins
  for (const a of accts) {
    const accId = !a.skip && map[a.key];
    const acc = accId && byId(S.accounts, accId);
    if (!acc) continue;
    if (a.balance != null && a.balDate) acc.opening = Math.round((a.balance - balanceAt(acc.id, a.balDate)) * 100) / 100;
    r.accs.push(acc);
  }
  S.settings.lastBankImport = today();
  return r;
}
function bankReport(r) {
  const uniq = [...new Set(r.accs)];
  info(
    'Import Desjardins',
    `<div class="rep"><div><small>Opérations ajoutées</small><b class="pos">${r.added}</b></div><div><small>Déjà présentes</small><b>${r.dup + r.linked}</b></div></div>
    ${uniq.map((a) => { const b = balance(a.id); return `<div class="row"><div class="l"><div>${h(a.name)}</div><div>${h(a.kind || '')}</div></div><div class="r ${b < 0 ? 'neg' : ''}">${fmt$(b)}</div></div>`; }).join('')}
    ${r.transfers ? `<div class="note">${r.transfers} virement${r.transfers > 1 ? 's' : ''} entre tes comptes (pas compté${r.transfers > 1 ? 's' : ''} comme dépense).</div>` : ''}
    ${r.linked ? `<div class="note">${r.linked} opération${r.linked > 1 ? 's' : ''} que tu avais déjà entrée${r.linked > 1 ? 's' : ''} à la main : reliée${r.linked > 1 ? 's' : ''}, pas doublée${r.linked > 1 ? 's' : ''}.</div>` : ''}
    ${r.uncat ? `<div class="note">${r.uncat} dépense${r.uncat > 1 ? 's' : ''} sans catégorie. Touche-la dans Transactions et choisis la catégorie : l'app retiendra ce marchand pour les prochains imports.</div>` : ''}`,
  );
}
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
        if (!isNew && t.ext && v.category && v.category !== t.category && v.type !== 'transfert') learnCat(t, v);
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
        { name: 'kind', label: 'Type', type: 'select', value: a.kind, options: ['Chèque', 'Épargne', 'Carte de crédit', 'Marge de crédit', 'Comptant', 'Placement', 'Prêt'].map((x) => [x, x]) },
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
        { name: 'rep', label: 'Répétition', type: 'select', value: x.rep || '', options: [['', 'Une seule fois (effacée le lendemain une fois cochée)'], ['jour', 'Chaque jour'], ['semaine', 'Chaque semaine']] },
        { name: 'goal', label: 'Objectif lié', type: 'select', value: x.goal, options: [['', '—'], ...S.goals.map((g) => [g.id, g.title])] },
        { name: 'project', label: 'Projet', type: 'select', value: x.project, options: [['', '—'], ...(S.projects || []).map((p) => [p.id, p.name])] },
      ],
      onSave(v) {
        if (v.rep && !v.due) v.due = today();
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
async function onAct(e) {
  // Montant flouté : le toucher demande Face ID au lieu d'ouvrir la tuile.
  if (!moneyOpen && blurMoney() && e.target.closest?.('.priv')) {
    e.stopPropagation();
    return openMoney();
  }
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
    case 'mpage':
      return mgo(v);
    case 'mback':
      return mgo(null);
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
    case 'open':
      return openPanel(v, el);
    case 'pick':
      day = v;
      return render();
    case 'theme':
      S.settings.theme = v;
      applyTheme(v);
      save();
      return render();
    case 'water-today': {
      const et = J(today());
      et.water = Math.max(0, (et.water || 0) + Number(v));
      save();
      return render();
    }
  }
  const e0 = J();
  switch (act) {
    case 'day':
      day = addDays(day, Number(v));
      return render();
    case 'inc': {
      if (e0[f] == null && f === 'sleep') e0[f] = 7;
      else e0[f] = Math.max(0, Math.round(((Number(e0[f]) || 0) + Number(v)) * 100) / 100);
      break;
    }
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
    case 'kcal': {
      const m = MEAL();
      m.kcal = Math.max(0, (Number(m.kcal) || 0) + Number(v)) || null;
      m.src = 'manuel';
      break;
    }
    case 'money-blur':
      if (blurMoney() || (await verifyUser())) S.settings.moneyBlur = !blurMoney();
      setMoney(false);
      break;
    case 'money-open':
      return openMoney();
    case 'money-hide':
      setMoney(false);
      return render();
    case 'kcal-auto':
      S.settings.kcalAuto = true;
      break;
    case 'kcal-set':
      $('#sheet').close();
      return go('reglages');
    case 'pray-next': {
      const k = PRAYERS.find(([x]) => !J(today())[x]);
      if (k) J(today())[k[0]] = true;
      else return toast('Les 5 prières sont faites ✓');
      break;
    }
    case 'pray-undo': {
      const k = [...PRAYERS].reverse().find(([x]) => J(today())[x]);
      if (k) J(today())[k[0]] = false;
      break;
    }
    case 'health-sync':
      return syncHealth();
    case 'health-paste':
      return pasteHealth();
    case 'habit': {
      const s = new Set(e0.habits || []);
      s.has(v) ? s.delete(v) : s.add(v);
      e0.habits = [...s];
      break;
    }
    case 'tx-new': return forms.tx();
    case 'money-add': return moneyAdd();
    case 'bank-paste': return bankPasteSheet();
    case 'paste-clip':
      hiddenAt = 0;
      return navigator.clipboard?.readText
        ? navigator.clipboard.readText().then(
            (t) => {
              $('#f_txt').value = t || '';
              if (!t) toast('Le presse-papiers est vide');
            },
            () => toast('Appuie longuement dans la case, puis « Coller »'),
          )
        : toast('Appuie longuement dans la case, puis « Coller »');
    case 'sync-first': return syncFirstSheet();
    case 'sync-join': return syncJoinSheet();
    case 'sync-pair': return syncPair();
    case 'sync-now':
      toast('Synchronisation…');
      return syncNow(true);
    case 'sync-stop':
      if (!confirm('Arrêter la synchronisation sur cet appareil ? Tes données restent ici.')) return;
      delete S._sync;
      delete S._syncBase;
      break;
    case 'bank-import':
      if ($('#sheet').open) $('#sheet').close();
      return $('#bankFile').click();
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
      t.doneOn = t.done ? today() : null;
      break;
    }
    case 'task-del': {
      const i = S.tasks.findIndex((x) => x.id === v);
      if (i < 0) return;
      const [t] = S.tasks.splice(i, 1);
      save();
      render();
      toast('Tâche retirée', () => {
        S.tasks.splice(Math.min(i, S.tasks.length), 0, t);
        save();
        render();
      });
      return;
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
}
$('#view').addEventListener('click', onAct);
$('#sheetForm').addEventListener('click', onAct);
function onChange(e) {
  const el = e.target;
  if (el.dataset.j) {
    const f = el.dataset.j;
    J()[f] = el.type === 'number' ? num(el.value) : el.value;
    save();
    if (['work', 'food'].includes(f)) render();
  }
  if (el.dataset.meal) {
    const m = MEAL();
    m[el.dataset.meal] = num(el.value);
    if (el.dataset.meal === 'kcal') m.src = 'manuel';
    save();
    panelDirty = true;
  }
  if (el.dataset.weight) {
    const kg = num(el.value);
    if (kg) {
      const w = S.weights.find((x) => x.date === today());
      if (w) w.kg = kg;
      else S.weights.push({ id: uid(), date: today(), kg });
    }
    save();
    refreshKcal();
  }
  if (el.dataset.set === 'kcalGoal') S.settings.kcalAuto = false;
  if (el.dataset.set) {
    S.settings[el.dataset.set] = num(el.value);
    save();
    refreshKcal();
  }
  if (el.dataset.sett) {
    S.settings[el.dataset.sett] = el.value.trim();
    save();
    drawHeader();
    refreshKcal();
  }
  if (el.dataset.ui === 'donut') {
    donutDays = Number(el.value);
    render();
  }
}
$('#view').addEventListener('change', onChange);
$('#sheetForm').addEventListener('change', onChange);
$('#view').addEventListener('submit', (e) => {
  if (e.target.dataset.form === 'jtask') {
    e.preventDefault();
    const inp = e.target.elements.t;
    const title = inp.value.trim();
    if (!title) return inp.focus();
    S.tasks.push({ id: uid(), title, due: day, rep: e.target.elements.r?.value || '', done: false, goal: '', project: '' });
    save();
    render();
    $('#view .jadd input')?.focus();
    return;
  }
  if (e.target.dataset.form === 'task') {
    e.preventDefault();
    const title = e.target.t.value.trim();
    if (!title) return e.target.t.focus();
    const d = e.target.d.value;
    const r = d.startsWith('r:') ? d.slice(2) : '';
    S.tasks.push({ id: uid(), title, due: r ? today() : d === '' ? '' : addDays(today(), Number(d)), rep: r, done: false, goal: '', project: '' });
    taskFilter = r || d === '0' ? 'auj' : d === '' ? 'sans' : 'avenir';
    save();
    render();
    $('#view .quick input')?.focus();
    return toast('Tâche ajoutée ✓');
  }
});
function onInput(e) {
  const el = e.target;
  if (el.dataset.j && el.type !== 'number') {
    J()[el.dataset.j] = el.value;
    save();
  }
}
$('#view').addEventListener('input', onInput);
$('#sheetForm').addEventListener('input', onInput);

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
// Ordinateur : glisser un relevé sur la fenêtre
document.addEventListener('dragover', (e) => {
  if (!S || !e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  document.body.classList.add('dropping');
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dropping');
});
document.addEventListener('drop', async (e) => {
  document.body.classList.remove('dropping');
  const files = [...(e.dataTransfer?.files || [])];
  if (!S || !files.length) return;
  e.preventDefault();
  if (blurMoney() && !moneyOpen) {
    await openMoney();
    if (!moneyOpen) return;
  }
  bankFiles(files);
});
$('#bankFile').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length && S) bankFiles(files);
});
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
  // Export MyFitnessPal : nutrition par jour, poids, pas et exercices.
  const foodDays = Object.keys(res.food);
  for (const d of foodDays) {
    const f = res.food[d];
    const m = (S.meals[d] ||= {});
    Object.assign(m, { kcal: Math.round(f.kcal) || null, protein: Math.round(f.protein) || null, carbs: Math.round(f.carbs) || null, fat: Math.round(f.fat) || null, src: 'mfp' });
  }
  let wAdded = 0;
  for (const w of res.weights) {
    const old = S.weights.find((x) => x.date === w.date);
    if (old) old.kg = w.kg;
    else S.weights.push({ id: uid(), ...w }), wAdded++;
  }
  for (const [d, n] of Object.entries(res.steps)) {
    const hd = (S.health[d] ||= { at: new Date().toISOString() });
    hd.steps = Math.max(hd.steps || 0, n);
  }
  for (const x of res.mfpEx) {
    const ext = `mfp|${x.date}|${x.name}`;
    if (seen.has(ext)) {
      dup++;
      continue;
    }
    seen.add(ext);
    S.workouts.push({ id: uid(), ext, date: x.date, kind: x.kind, minutes: x.minutes, km: null, hr: null, maxHr: null, kcal: x.kcal, sets: [], note: x.name });
    markSport(x.date, x.kind);
    added++;
  }
  S.settings.lastWatchImport = today();
  save();
  render();
  const mfpRep = res.mfp
    ? `<div class="rep"><div><small>Jours de nutrition</small><b class="pos">${foodDays.length}</b></div><div><small>Pesées</small><b>${res.weights.length}</b></div></div>`
    : '';
  info(
    res.mfp ? 'Import MyFitnessPal' : 'Import de la montre',
    `${mfpRep}<div class="rep"><div><small>Activités ajoutées</small><b class="pos">${added}</b></div><div><small>Déjà présentes</small><b>${dup}</b></div></div>
    ${res.bad.length ? `<div class="note">Fichiers non reconnus (${res.bad.length}) : ${h(res.bad.slice(0, 5).join(', '))}${res.bad.length > 5 ? '…' : ''}</div>` : ''}
    ${res.empty && !added && !dup && !res.mfp ? '<div class="note">Certains fichiers ne contenaient aucune activité (ex. données de sommeil ou de pas).</div>' : ''}`,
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
const APP_VERSION = '4.11';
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
