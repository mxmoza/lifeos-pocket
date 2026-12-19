// Synchronisation entre appareils : copie chiffrée dans un Gist secret GitHub.
// La clé de chiffrement (256 bits) n'existe que sur les appareils jumelés ;
// GitHub ne voit qu'un bloc illisible.
'use strict';
const LifeSync = (() => {
  const API = 'https://api.github.com';
  const FILE = 'lifeos.json';
  const te = new TextEncoder();
  const td = new TextDecoder();
  const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // ---------- Fusion à trois (base = dernier état commun) ----------
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  function stable(x) {
    if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
    if (isObj(x))
      return `{${Object.keys(x)
        .filter((k) => x[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stable(x[k])}`)
        .join(',')}}`;
    return JSON.stringify(x === undefined ? null : x);
  }
  const eq = (a, b) => a === b || stable(a) === stable(b);
  const idList = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => isObj(x) && typeof x.id === 'string');

  function merge(base, loc, rem) {
    if (eq(loc, rem)) return loc;
    if (base !== undefined && eq(base, loc)) return rem;
    if (base !== undefined && eq(base, rem)) return loc;
    if (loc === undefined) return rem; // modifié d'un côté, effacé de l'autre : on garde
    if (rem === undefined) return loc;
    if ((idList(loc) || (Array.isArray(loc) && !loc.length)) && (idList(rem) || (Array.isArray(rem) && !rem.length)) && (base === undefined || Array.isArray(base))) {
      const bm = new Map((base || []).filter(isObj).map((x) => [x.id, x]));
      const lm = new Map(loc.map((x) => [x.id, x]));
      const rm = new Map(rem.map((x) => [x.id, x]));
      const out = [];
      const done = new Set();
      for (const x of [...rem, ...loc]) {
        if (done.has(x.id)) continue;
        done.add(x.id);
        const v = merge(bm.get(x.id), lm.get(x.id), rm.get(x.id));
        if (v !== undefined) out.push(v);
      }
      return out;
    }
    if (Array.isArray(loc) && Array.isArray(rem) && loc.every((x) => typeof x !== 'object') && rem.every((x) => typeof x !== 'object')) {
      // Liste de valeurs simples (ex. habitudes cochées) : ajouts des deux côtés, retraits des deux côtés
      const b = new Set(Array.isArray(base) ? base : []);
      const l = new Set(loc);
      const r = new Set(rem);
      return [...new Set([...rem, ...loc])].filter((x) => !(b.has(x) && (!l.has(x) || !r.has(x))));
    }
    if (isObj(loc) && isObj(rem)) {
      const b = isObj(base) ? base : {};
      const out = {};
      for (const k of new Set([...Object.keys(rem), ...Object.keys(loc)])) {
        const v = merge(isObj(base) ? b[k] : undefined, loc[k], rem[k]);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    return loc; // vrai conflit sur une valeur : l'appareil qu'on utilise gagne
  }

  // ---------- Chiffrement ----------
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const aes = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  async function seal(obj, keyB64) {
    const iv = rand(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(unb64(keyB64)), te.encode(JSON.stringify(obj)));
    return JSON.stringify({ app: 'lifeos-sync', v: 1, iv: b64(iv), ct: b64(ct) });
  }
  async function unseal(text, keyB64) {
    const e = JSON.parse(text);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(e.iv) }, await aes(unb64(keyB64)), unb64(e.ct));
    return JSON.parse(td.decode(pt));
  }

  // ---------- GitHub ----------
  async function gh(token, path, opts = {}) {
    const res = await fetch(API + path, {
      ...opts,
      // keepalive : l'envoi peut finir même si on quitte l'app juste après (petits envois seulement)
      keepalive: !!opts.body && opts.body.length < 60000,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (res.status === 204) return null;
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(j.message || `GitHub ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return j;
  }
  async function fileText(g, name) {
    const f = g.files?.[name];
    if (!f) return null;
    if (!f.truncated) return f.content;
    const r = await fetch(f.raw_url, { cache: 'no-store' });
    return r.text();
  }
  async function checkToken(token) {
    const u = await gh(token, '/user');
    return u.login;
  }
  async function create(token, data) {
    const key = b64(rand(32));
    const g = await gh(token, '/gists', {
      method: 'POST',
      body: JSON.stringify({ description: 'LIFE OS — données chiffrées (ne pas modifier)', public: false, files: { [FILE]: { content: await seal(data, key) } } }),
    });
    return { gist: g.id, key, token, version: g.history?.[0]?.version || '' };
  }
  async function pull(cfg) {
    const g = await gh(cfg.token, `/gists/${cfg.gist}`);
    const t = await fileText(g, FILE);
    return { data: t ? await unseal(t, cfg.key) : null, version: g.history?.[0]?.version || '' };
  }
  async function version(cfg) {
    const g = await gh(cfg.token, `/gists/${cfg.gist}/commits?per_page=1`);
    return g?.[0]?.version || '';
  }
  // Vérification légère : 304 (« rien de neuf ») ne compte pas dans les limites de GitHub.
  async function latest(cfg, etag) {
    const res = await fetch(`${API}/gists/${cfg.gist}/commits?per_page=1`, {
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${cfg.token}`, ...(etag ? { 'If-None-Match': etag } : {}) },
    });
    if (res.status === 304) return { same: true, etag };
    if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status}`), { status: res.status });
    const j = await res.json();
    return { version: j?.[0]?.version || '', etag: res.headers.get('ETag') || '' };
  }
  async function push(cfg, data) {
    const g = await gh(cfg.token, `/gists/${cfg.gist}`, { method: 'PATCH', body: JSON.stringify({ files: { [FILE]: { content: await seal(data, cfg.key) } } }) });
    return g.history?.[0]?.version || '';
  }

  // ---------- Jumelage par code court ----------
  const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const newCode = () => {
    const r = rand(12);
    const s = [...r].map((x) => ALPHA[x % ALPHA.length]).join('');
    return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
  };
  const cleanCode = (c) =>
    String(c || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .replace(/O/g, '0')
      .replace(/I|L/g, '1');
  async function tagOf(code) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode('lifeos-pair|' + cleanCode(code))));
    return [...h.slice(0, 10)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  async function codeKey(code, tag) {
    const base = await crypto.subtle.importKey('raw', te.encode(cleanCode(code)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: te.encode(tag), iterations: 300000, hash: 'SHA-256' }, base, 256);
    return b64(bits);
  }
  // Appareil déjà jumelé : publie, pour quelques minutes, l'accès chiffré par le code.
  async function offer(cfg) {
    const code = newCode();
    const tag = await tagOf(code);
    const content = await seal({ gist: cfg.gist, key: cfg.key, token: cfg.token, exp: Date.now() + 15 * 60e3 }, await codeKey(code, tag));
    const g = await gh(cfg.token, '/gists', { method: 'POST', body: JSON.stringify({ description: `lifeos-pair ${tag}`, public: true, files: { 'pair.json': { content } } }) });
    return { code, pairGist: g.id, exp: Date.now() + 15 * 60e3 };
  }
  // Nouvel appareil : retrouve l'offre avec le code, la déchiffre, puis l'efface.
  async function join(owner, code) {
    if (cleanCode(code).length !== 12) throw Object.assign(new Error('Le code a 12 caractères'), { status: 0 });
    const tag = await tagOf(code);
    let hit = null;
    for (let i = 0; i < 4 && !hit; i++) {
      if (i) await new Promise((r) => setTimeout(r, 2500));
      const list = await gh(null, `/users/${encodeURIComponent(owner)}/gists?per_page=50&t=${Date.now()}`);
      hit = (list || []).find((g) => g.description === `lifeos-pair ${tag}`);
    }
    if (!hit) throw Object.assign(new Error('Code introuvable ou expiré'), { status: 404 });
    const g = await gh(null, `/gists/${hit.id}`);
    const cfg = await unseal(await fileText(g, 'pair.json'), await codeKey(code, tag));
    if (cfg.exp && Date.now() > cfg.exp) throw Object.assign(new Error('Code expiré'), { status: 410 });
    try {
      await gh(cfg.token, `/gists/${hit.id}`, { method: 'DELETE' });
    } catch {
      /* déjà effacé */
    }
    return { gist: cfg.gist, key: cfg.key, token: cfg.token };
  }
  const drop = (cfg, id) => gh(cfg.token, `/gists/${id}`, { method: 'DELETE' }).catch(() => {});

  return { merge, eq, stable, create, pull, push, version, latest, checkToken, offer, join, drop, cleanCode };
})();
if (typeof module !== 'undefined') module.exports = LifeSync;
