// Lit le texte que le raccourci iPhone « LIFE OS Santé » copie dans le presse-papiers.
// Les données viennent d'Apple Santé, où écrivent MyFitnessPal, Garmin Connect et COROS.
// Tout reste sur l'appareil : ce fichier ne fait aucune requête réseau.
//
// Format attendu (souple : unités, espaces et virgules décimales acceptés) :
//   LIFEOS
//   date: 2026-12-18        (facultatif, sinon aujourd'hui)
//   kcal: 650 kcal          (une ligne par échantillon : on additionne)
//         820 kcal
//   prot: 42 g
//   gluc: 180 g
//   lip: 55 g
//   pas: 8 432
//   actif: 512 kcal
//   repos: 54 bpm
//   fc: 14:00 72 bpm        (heure + valeur sur la ligne, ou)
//       73                  (valeurs seules, avec les heures dans « fch: »)
//   fch: 14:00
'use strict';
(function () {
  const KEYS = {
    date: 'date', jour: 'date',
    kcal: 'kcal', calories: 'kcal', energie: 'kcal', mange: 'kcal',
    prot: 'prot', proteines: 'prot', protein: 'prot',
    gluc: 'gluc', glucides: 'gluc', carbs: 'gluc',
    lip: 'lip', lipides: 'lip', fat: 'lip',
    pas: 'pas', steps: 'pas',
    actif: 'actif', active: 'actif', actives: 'actif',
    repos: 'repos', rest: 'repos',
    fc: 'fc', bpm: 'fc', coeur: 'fc', hr: 'fc',
    fch: 'fch', heures: 'fch',
  };
  const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const TIME = /\b([01]?\d|2[0-3])\s*[:h]\s*([0-5]\d)(?::[0-5]\d)?\b/;
  const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b|\b\d{1,2}\s+[a-zéû]{3,9}\.?\s+\d{4}\b/gi;
  const NUM = /-?\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?|-?\d+(?:[.,]\d+)?/;

  function numberIn(line) {
    const m = line.replace(DATE, ' ').replace(new RegExp(TIME.source, 'g'), ' ').match(NUM);
    if (!m) return null;
    const v = Number(m[0].replace(/[ \u00a0\u202f]/g, '').replace(',', '.'));
    return Number.isFinite(v) ? v : null;
  }
  function hourIn(line) {
    const m = line.match(TIME);
    return m ? Number(m[1]) + Number(m[2]) / 60 : null;
  }
  function isoDate(line) {
    const m = line.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[0];
    const f = line.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/);
    return f ? `${f[3]}-${f[2].padStart(2, '0')}-${f[1].padStart(2, '0')}` : null;
  }

  // now : Date de la synchro (pour placer une courbe sans heures).
  function parse(text, now = new Date()) {
    if (typeof text !== 'string' || !/lifeos/i.test(text)) return null;
    const sec = {};
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.trim();
      const m = line.match(/^([a-zA-Zéèêàûô]+)\s*[:=]\s*(.*)$/);
      if (m && KEYS[norm(m[1])]) {
        cur = KEYS[norm(m[1])];
        sec[cur] ||= [];
        line = m[2].trim();
      }
      if (cur && line) sec[cur].push(line);
    }
    const nums = (k) => (sec[k] || []).map(numberIn).filter((v) => v != null);
    const sum = (k) => {
      const v = nums(k);
      return v.length ? Math.round(v.reduce((a, b) => a + b, 0)) : null;
    };
    const out = {
      date: (sec.date && isoDate(sec.date.join(' '))) || null,
      kcal: sum('kcal'),
      prot: sum('prot'),
      gluc: sum('gluc'),
      lip: sum('lip'),
      pas: sum('pas'),
      actif: sum('actif'),
      repos: null,
      hr: null,
    };
    const rest = nums('repos').filter((v) => v > 20 && v < 150);
    if (rest.length) out.repos = Math.round(rest[rest.length - 1]);

    // Fréquence cardiaque : on range chaque mesure dans son heure (0 à 23).
    const lines = sec.fc || [];
    const hoursList = (sec.fch || []).map(hourIn);
    const pts = [];
    lines.forEach((l, i) => {
      const v = numberIn(l);
      if (v == null || v < 25 || v > 230) return;
      const hr = hourIn(l) ?? hoursList[i] ?? null;
      pts.push([hr, v]);
    });
    if (pts.length) {
      const sameDay = !out.date || out.date === localISO(now);
      const endH = sameDay ? now.getHours() : 23;
      const untimed = pts.filter((p) => p[0] == null);
      // Sans heures : on suppose une mesure par heure, la dernière à l'heure de la synchro.
      if (untimed.length && untimed.length <= 24) untimed.forEach((p, i) => (p[0] = Math.max(0, endH - (untimed.length - 1 - i))));
      else if (untimed.length) untimed.forEach((p, i) => (p[0] = Math.floor((i / untimed.length) * (endH + 1))));
      const buckets = Array.from({ length: 24 }, () => []);
      for (const [hh, v] of pts) buckets[Math.min(23, Math.max(0, Math.floor(hh)))].push(v);
      const all = pts.map((p) => p[1]);
      out.hr = {
        avg: buckets.map((b) => (b.length ? Math.round(b.reduce((a, c) => a + c, 0) / b.length) : null)),
        max: buckets.map((b) => (b.length ? Math.round(Math.max(...b)) : null)),
        mean: Math.round(all.reduce((a, c) => a + c, 0) / all.length),
        hi: Math.round(Math.max(...all)),
        lo: Math.round(Math.min(...all)),
        n: all.length,
      };
    }
    const any = ['kcal', 'prot', 'gluc', 'lip', 'pas', 'actif', 'repos', 'hr'].some((k) => out[k] != null);
    return any ? out : null;
  }
  function localISO(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const api = { parse };
  if (typeof module !== 'undefined') module.exports = api;
  else self.HealthSync = api;
})();
