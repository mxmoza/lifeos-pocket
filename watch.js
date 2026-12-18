'use strict';
/*
 * Import des activités de montre (COROS, Garmin…), lu entièrement dans l'appareil.
 * Formats : .fit (natif des montres), .gpx, .tcx, .csv (liste Garmin Connect),
 * et l'export MyFitnessPal (.zip ou .csv : nutrition, poids, exercices)
 * et .zip (export Garmin « fichier d'origine » ou export complet du compte).
 * Rien n'est envoyé : les fichiers sont lus ici puis oubliés.
 */
const WatchImport = (() => {
  const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z en secondes Unix
  const FIT_SPORT = { 0: 'Autre', 1: 'Course', 2: 'Vélo', 4: 'Gym', 5: 'Natation', 7: 'Foot', 10: 'Gym', 11: 'Marche', 17: 'Marche' };

  function kindFromText(s) {
    const n = String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (/run|course|jog|trail|treadmill|tapis/.test(n)) return 'Course';
    if (/cycl|velo|bike|biking|ride|spin/.test(n)) return 'Vélo';
    if (/swim|natation|nage|pool|piscine/.test(n)) return 'Natation';
    if (/soccer|foot(?!ing)|football/.test(n)) return 'Foot';
    if (/walk|march|hik|randon/.test(n)) return 'Marche';
    if (/strength|muscu|gym|weight|fitness|training|cardio|hiit|entrain/.test(n)) return 'Gym';
    return 'Autre';
  }

  // ---------- FIT ----------
  function parseFit(buf) {
    const dv = new DataView(buf);
    if (buf.byteLength < 14) throw new Error('fit');
    const hs = dv.getUint8(0);
    const sig = String.fromCharCode(dv.getUint8(8), dv.getUint8(9), dv.getUint8(10), dv.getUint8(11));
    if (sig !== '.FIT') throw new Error('fit');
    const end = Math.min(buf.byteLength, hs + dv.getUint32(4, true));
    const defs = {};
    const sessions = [];
    let o = hs;
    const readData = (d) => {
      let p = o;
      const rec = d.gnum === 18 ? {} : null;
      for (const [num, size] of d.fields) {
        if (rec) {
          if (size === 1) rec[num] = dv.getUint8(p);
          else if (size === 2) rec[num] = dv.getUint16(p, d.le);
          else if (size === 4) rec[num] = dv.getUint32(p, d.le);
        }
        p += size;
      }
      if (rec) sessions.push(rec);
      return p + d.dev;
    };
    try {
      while (o < end) {
        const rh = dv.getUint8(o++);
        if (rh & 0x80) {
          const d = defs[(rh >> 5) & 3];
          if (!d) break;
          o = readData(d);
        } else if (rh & 0x40) {
          o++; // réservé
          const le = dv.getUint8(o++) === 0;
          const gnum = dv.getUint16(o, le);
          o += 2;
          const nf = dv.getUint8(o++);
          const fields = [];
          for (let i = 0; i < nf; i++, o += 3) fields.push([dv.getUint8(o), dv.getUint8(o + 1)]);
          let dev = 0;
          if (rh & 0x20) {
            const nd = dv.getUint8(o++);
            for (let i = 0; i < nd; i++, o += 3) dev += dv.getUint8(o + 1);
          }
          defs[rh & 0x0f] = { le, gnum, fields, dev };
        } else {
          const d = defs[rh & 0x0f];
          if (!d) break;
          o = readData(d);
        }
      }
    } catch {
      // fichier tronqué : on garde ce qui a été lu
    }
    const ok = (v, bad) => (v == null || v === bad ? null : v);
    return sessions
      .map((r) => {
        const start = ok(r[2], 0xffffffff) ?? ok(r[253], 0xffffffff);
        if (start == null) return null;
        const sport = ok(r[5], 0xff);
        const sub = ok(r[6], 0xff);
        const secs = (ok(r[8], 0xffffffff) ?? ok(r[7], 0xffffffff) ?? 0) / 1000;
        const dist = ok(r[9], 0xffffffff);
        return {
          start: new Date((start + FIT_EPOCH) * 1000),
          kind: sport === 10 && sub === 20 ? 'Gym' : FIT_SPORT[sport] || 'Autre',
          minutes: secs ? Math.round(secs / 60) : null,
          km: dist ? Math.round(dist / 1000) / 100 : null,
          kcal: ok(r[11], 0xffff),
          hr: ok(r[16], 0xff),
          maxHr: ok(r[17], 0xff),
        };
      })
      .filter(Boolean);
  }

  // ---------- GPX / TCX ----------
  const tag = (el, name) => el.getElementsByTagNameNS('*', name);
  function haversine(a, b) {
    const R = 6371;
    const r = (x) => (x * Math.PI) / 180;
    const dLat = r(b[0] - a[0]);
    const dLon = r(b[1] - a[1]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  function parseGpx(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const pts = [...tag(doc, 'trkpt')];
    const times = pts.map((p) => tag(p, 'time')[0]?.textContent).filter(Boolean);
    if (!times.length) return [];
    let km = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = [Number(pts[i - 1].getAttribute('lat')), Number(pts[i - 1].getAttribute('lon'))];
      const b = [Number(pts[i].getAttribute('lat')), Number(pts[i].getAttribute('lon'))];
      if (a.every(Number.isFinite) && b.every(Number.isFinite)) km += haversine(a, b);
    }
    const hrs = [...tag(doc, 'hr')].map((x) => Number(x.textContent)).filter((x) => x > 0);
    const t0 = new Date(times[0]);
    const t1 = new Date(times[times.length - 1]);
    return [
      {
        start: t0,
        kind: kindFromText(tag(doc, 'type')[0]?.textContent || tag(doc, 'name')[0]?.textContent),
        minutes: Math.round((t1 - t0) / 60000) || null,
        km: km ? Math.round(km * 100) / 100 : null,
        kcal: null,
        hr: hrs.length ? Math.round(hrs.reduce((s, x) => s + x, 0) / hrs.length) : null,
        maxHr: hrs.length ? Math.max(...hrs) : null,
      },
    ];
  }
  function parseTcx(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    return [...tag(doc, 'Activity')]
      .map((a) => {
        const laps = [...tag(a, 'Lap')];
        const start = tag(a, 'Id')[0]?.textContent || laps[0]?.getAttribute('StartTime');
        if (!start) return null;
        const sum = (n) => laps.reduce((s, l) => s + (Number(tag(l, n)[0]?.textContent) || 0), 0);
        const hrs = laps.map((l) => Number(tag(tag(l, 'AverageHeartRateBpm')[0] || l, 'Value')[0]?.textContent)).filter((x) => x > 0);
        const mx = laps.map((l) => Number(tag(tag(l, 'MaximumHeartRateBpm')[0] || l, 'Value')[0]?.textContent)).filter((x) => x > 0);
        const secs = sum('TotalTimeSeconds');
        const m = sum('DistanceMeters');
        return {
          start: new Date(start),
          kind: kindFromText(a.getAttribute('Sport')),
          minutes: secs ? Math.round(secs / 60) : null,
          km: m ? Math.round(m / 10) / 100 : null,
          kcal: sum('Calories') || null,
          hr: hrs.length ? Math.round(hrs.reduce((s, x) => s + x, 0) / hrs.length) : null,
          maxHr: mx.length ? Math.max(...mx) : null,
        };
      })
      .filter(Boolean);
  }

  // ---------- CSV (liste d'activités Garmin Connect) ----------
  function csvRows(text) {
    const rows = [];
    let row = [];
    let f = '';
    let q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') (f += '"'), i++;
        else if (c === '"') q = false;
        else f += c;
      } else if (c === '"') q = true;
      else if (c === ',' || c === ';') row.push(f), (f = '');
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(f);
        rows.push(row);
        row = [];
        f = '';
      } else f += c;
    }
    if (f || row.length) row.push(f), rows.push(row);
    return rows.filter((r) => r.some((x) => x.trim()));
  }
  function parseCsv(text) {
    const rows = csvRows(text.replace(/^\uFEFF/, ''));
    if (rows.length < 2) return [];
    const head = rows[0].map((x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim());
    const col = (...names) => head.findIndex((x) => names.some((n) => x === n || x.startsWith(n)));
    const iType = col('activity type', "type d'activite", 'type');
    const iDate = col('date');
    const iDist = col('distance');
    const iKcal = col('calories');
    const iTime = col('time', 'duree', 'temps');
    const iHr = col('avg hr', 'frequence cardiaque moyenne', 'fc moyenne');
    const iMax = col('max hr', 'frequence cardiaque maximale', 'fc max');
    if (iDate < 0) return [];
    const n = (s) => {
      const v = Number(String(s ?? '').replace(/\s/g, '').replace(',', '.'));
      return Number.isFinite(v) && v > 0 ? v : null;
    };
    return rows
      .slice(1)
      .map((r) => {
        const d = new Date(String(r[iDate] || '').replace(' ', 'T'));
        if (Number.isNaN(d.getTime())) return null;
        const tp = String(r[iTime] ?? '').split(':').map(Number);
        const mins = tp.length === 3 ? tp[0] * 60 + tp[1] + tp[2] / 60 : tp.length === 2 ? tp[0] + tp[1] / 60 : null;
        return {
          start: d,
          kind: kindFromText(r[iType]),
          minutes: mins ? Math.round(mins) : null,
          km: iDist >= 0 ? n(r[iDist]) : null,
          kcal: iKcal >= 0 ? n(r[iKcal]) : null,
          hr: iHr >= 0 ? n(r[iHr]) : null,
          maxHr: iMax >= 0 ? n(r[iMax]) : null,
        };
      })
      .filter(Boolean);
  }

  // ---------- Export MyFitnessPal (Premium : Nutrition, Progrès, Exercice) ----------
  const normH = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  function mfpDate(s) {
    s = String(s || '').trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    m = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/);
    if (!m) return null;
    // Format américain M/J/AAAA, sauf si le premier nombre ne peut pas être un mois.
    const [a, b] = Number(m[1]) > 12 ? [m[2], m[1]] : [m[1], m[2]];
    return `${m[3]}-${a.padStart(2, '0')}-${b.padStart(2, '0')}`;
  }
  const mfpNum = (s) => {
    const v = Number(String(s ?? '').replace(/[\s\u00a0]/g, '').replace(',', '.'));
    return Number.isFinite(v) ? v : null;
  };
  // Renvoie le type de fichier MyFitnessPal reconnu, ou null.
  function mfpKind(head) {
    const h = head.map(normH);
    const has = (...n) => h.some((x) => n.some((y) => x.startsWith(y)));
    if (!has('date')) return null;
    if (has('meal', 'repas') && has('calories', 'energie')) return 'food';
    if (has('exercise', 'exercice')) return 'exercise';
    if (has('weight', 'poids')) return 'progress';
    return null;
  }
  function parseMfp(text, res) {
    const rows = csvRows(text.replace(/^\uFEFF/, ''));
    if (rows.length < 2) return false;
    const kind = mfpKind(rows[0]);
    if (!kind) return false;
    const h = rows[0].map(normH);
    const col = (...n) => h.findIndex((x) => n.some((y) => x.startsWith(y)));
    const iDate = col('date');
    if (kind === 'food') {
      const iK = col('calories', 'energie');
      const iP = col('protein', 'proteine');
      const iC = col('carbohydrate', 'glucide');
      const iF = h.findIndex((x) => /^(fat|lipide|matieres grasses|graisses)/.test(x));
      for (const r of rows.slice(1)) {
        const d = mfpDate(r[iDate]);
        if (!d) continue;
        const o = (res.food[d] ||= { kcal: 0, protein: 0, carbs: 0, fat: 0 });
        o.kcal += mfpNum(r[iK]) || 0;
        if (iP >= 0) o.protein += mfpNum(r[iP]) || 0;
        if (iC >= 0) o.carbs += mfpNum(r[iC]) || 0;
        if (iF >= 0) o.fat += mfpNum(r[iF]) || 0;
      }
    } else if (kind === 'progress') {
      const iW = col('weight', 'poids');
      const lbs = /lb/.test(h[iW]);
      const kg = /kg/.test(h[iW]);
      const list = rows.slice(1).map((r) => [mfpDate(r[iDate]), mfpNum(r[iW])]).filter(([d, v]) => d && v > 0);
      const med = list.map((x) => x[1]).sort((a, b) => a - b)[Math.floor(list.length / 2)] || 0;
      const toKg = lbs || (!kg && med > 140) ? 0.45359237 : 1;
      for (const [d, v] of list) res.weights.push({ date: d, kg: Math.round(v * toKg * 10) / 10 });
    } else {
      const iN = col('exercise', 'exercice');
      const iK = col('exercise calories', 'calories', 'calories brulees');
      const iM = col('exercise minutes', 'minutes', 'duree');
      const iS = col('steps', 'pas');
      for (const r of rows.slice(1)) {
        const d = mfpDate(r[iDate]);
        if (!d) continue;
        const steps = iS >= 0 ? mfpNum(r[iS]) : null;
        if (steps > 0) res.steps[d] = Math.max(res.steps[d] || 0, steps);
        const min = iM >= 0 ? mfpNum(r[iM]) : null;
        const name = String(r[iN] || '').trim();
        if (min > 0 && name && !/adjust|ajustement|tracker|calorie/i.test(name))
          res.mfpEx.push({ date: d, name, kind: kindFromText(name), minutes: Math.round(min), kcal: iK >= 0 ? Math.round(mfpNum(r[iK]) || 0) || null : null });
      }
    }
    res.mfp = true;
    return true;
  }

  // ---------- ZIP ----------
  async function inflate(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const out = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(out).arrayBuffer();
  }
  async function unzip(buf) {
    const dv = new DataView(buf);
    let e = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--)
      if (dv.getUint32(i, true) === 0x06054b50) {
        e = i;
        break;
      }
    if (e < 0) throw new Error('zip');
    const count = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const files = [];
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true);
      const xlen = dv.getUint16(p + 30, true);
      const clen = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen));
      p += 46 + nlen + xlen + clen;
      if (name.endsWith('/') || !/\.(fit|gpx|tcx|csv|zip)$/i.test(name)) continue;
      const lstart = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
      files.push({ name, method, data: new Uint8Array(buf, lstart, csize) });
    }
    const out = [];
    for (const f of files) {
      if (f.method !== 0 && f.method !== 8) continue;
      out.push({ name: f.name, buf: f.method === 0 ? f.data.slice().buffer : await inflate(f.data) });
    }
    return out;
  }

  // ---------- Entrée ----------
  async function readOne(name, buf, depth, res) {
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    const head = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    const isFit = head.length >= 12 && String.fromCharCode(head[8], head[9], head[10], head[11]) === '.FIT';
    try {
      if (isZip && depth < 3) {
        for (const f of await unzip(buf)) await readOne(f.name, f.buf, depth + 1, res);
        return;
      }
      let acts = [];
      if (isFit || ext === 'fit') acts = parseFit(buf);
      else {
        const text = new TextDecoder().decode(buf);
        if (ext === 'gpx' || /<gpx[\s>]/.test(text.slice(0, 2000))) acts = parseGpx(text);
        else if (ext === 'tcx' || /<TrainingCenterDatabase/.test(text.slice(0, 2000))) acts = parseTcx(text);
        else if (ext === 'csv' && parseMfp(text, res)) return;
        else if (ext === 'csv') acts = parseCsv(text);
        else throw new Error('format');
      }
      if (!acts.length) res.empty++;
      for (const a of acts) res.acts.push({ ...a, file: name });
    } catch {
      res.bad.push(name);
    }
  }
  async function read(files) {
    const res = { acts: [], bad: [], empty: 0, food: {}, weights: [], steps: {}, mfpEx: [], mfp: false };
    for (const f of files) await readOne(f.name, await f.arrayBuffer(), 0, res);
    return res;
  }

  return { read, parseFit, parseGpx, parseTcx, parseCsv, parseMfp, kindFromText };
})();
