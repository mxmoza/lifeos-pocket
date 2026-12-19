// Import bancaire (Desjardins AccèsD et fichiers semblables) : CSV ou OFX/QFX.
// Lecture 100 % locale : rien ne quitte l'appareil.
'use strict';
const BankImport = (() => {
  const strip = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  function decode(buf) {
    if (typeof buf === 'string') return buf.replace(/^\uFEFF/, '');
    const u8 = new Uint8Array(buf);
    let t;
    // UTF-16 (avec ou sans BOM) : beaucoup d'octets nuls
    const nul = (start) => {
      let n = 0;
      for (let i = start; i < Math.min(u8.length, 400); i += 2) if (u8[i] === 0) n++;
      return n;
    };
    const half = Math.min(u8.length, 400) / 2;
    if ((u8[0] === 0xff && u8[1] === 0xfe) || (half > 4 && nul(1) > half * 0.6)) return new TextDecoder('utf-16le').decode(u8).replace(/^\uFEFF/, '');
    if ((u8[0] === 0xfe && u8[1] === 0xff) || (half > 4 && nul(0) > half * 0.6)) return new TextDecoder('utf-16be').decode(u8).replace(/^\uFEFF/, '');
    try {
      t = new TextDecoder('utf-8', { fatal: true }).decode(u8);
    } catch {
      t = new TextDecoder('windows-1252').decode(u8); // Desjardins exporte souvent en Latin-1
    }
    return t.replace(/^\uFEFF/, '');
  }

  // Montant : « 1 234,56 », « 1,234.56 », « -12.30 $ », « (12.30) »
  function money(s) {
    let x = String(s ?? '').replace(/[\s\u00a0\u202f$]/g, '');
    if (!x) return null;
    let neg = false;
    if (/^\(.*\)$/.test(x)) (neg = true), (x = x.slice(1, -1));
    if (/-$/.test(x)) (neg = true), (x = x.slice(0, -1));
    const c = x.lastIndexOf(',');
    const d = x.lastIndexOf('.');
    if (c > -1 && d > -1) x = c > d ? x.replace(/\./g, '').replace(',', '.') : x.replace(/,/g, '');
    else if (c > -1) x = /,\d{3}$/.test(x) && x.split(',').length > 2 ? x.replace(/,/g, '') : x.replace(',', '.');
    const n = Number(x);
    if (!Number.isFinite(n)) return null;
    return neg ? -Math.abs(n) : n;
  }

  const pad = (n) => String(n).padStart(2, '0');
  function day(s) {
    const t = String(s ?? '').trim();
    let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
    m = t.match(/^(\d{4})(\d{2})(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
    if (m) {
      let [a, b] = [Number(m[1]), Number(m[2])];
      // Jour/mois au Québec ; mois/jour si le 2e nombre dépasse 12
      const [dd, mm] = b > 12 ? [b, a] : [a, b];
      return `${m[3]}-${pad(mm)}-${pad(dd)}`;
    }
    return null;
  }

  function splitCsv(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
    const count = (ch) => lines.reduce((s, l) => s + (l.split(ch).length - 1), 0);
    const delim = [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
    const rows = [];
    let row = [];
    let cell = '';
    let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') {
          if (text[i + 1] === '"') (cell += '"'), i++;
          else q = false;
        } else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === delim) row.push(cell), (cell = '');
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell);
        if (row.some((c) => c.trim())) rows.push(row.map((c) => c.trim()));
        (row = []), (cell = '');
      } else cell += ch;
    }
    row.push(cell);
    if (row.some((c) => c.trim())) rows.push(row.map((c) => c.trim()));
    return rows;
  }

  // Codes de compte Desjardins
  function djKind(code, folio) {
    const c = strip(code).toUpperCase();
    if (/^EOP|^CH|CHEQ/.test(c)) return 'Chèque';
    if (/VISA|MASTER|CARTE|^CC$|^CR$/.test(c)) return 'Carte de crédit';
    if (/^MC|MARGE/.test(c)) return 'Marge de crédit';
    if (/^PR|PRET|HYP/.test(c)) return 'Prêt';
    if (/^E|^CS|^CET|^RE|^CELI|^TFSA/.test(c)) return 'Épargne';
    // Numéro de carte masqué (16 chiffres, sans tirets de folio)
    if (!/-/.test(folio) && String(folio).replace(/\D/g, '').length >= 12) return 'Carte de crédit';
    return 'Compte';
  }
  const debtKind = (k) => k === 'Carte de crédit' || k === 'Marge de crédit' || k === 'Prêt';

  function addTx(map, key, base, tx) {
    let a = map.get(key);
    if (!a) map.set(key, (a = { ...base, key, txs: [], balance: null, balDate: null, _bi: -1 }));
    a.txs.push(tx);
    return a;
  }

  // Format AccèsD sans en-tête : Caisse, Folio, Type, Date, Séquence, Descriptif, Chèque, Retrait, Dépôt, …, Solde
  function parseDesjardins(rows) {
    const map = new Map();
    rows.forEach((c, i) => {
      if (c.length < 9 || !/^\d{4}[/-]\d{2}[/-]\d{2}$/.test(c[3])) return;
      const date = day(c[3]);
      const folio = c[1];
      const kind = djKind(c[2], folio);
      const key = `dj|${folio}|${c[2]}`;
      const out = money(c[7]) || money(c[11]) || 0;
      const inn = money(c[8]) || money(c[12]) || (kind === 'Prêt' ? money(c[10]) : 0) || 0;
      const amt = Math.round((Math.abs(inn) - Math.abs(out)) * 100) / 100;
      if (!amt) return;
      const seq = c[4] || String(i);
      const a = addTx(map, key, { kind, label: `${c[2]} ${String(folio).slice(-4)}`, last: String(folio).replace(/\D/g, '').slice(-3) }, { date, amt, desc: c[5] || c[6] || '', id: `${key}|${date}|${seq}|${amt}` });
      const bal = money(c[13] ?? c[c.length - 1]);
      const order = `${date}|${String(seq).padStart(8, '0')}|${String(i).padStart(6, '0')}`;
      if (bal != null && (a._bo == null || order >= a._bo)) {
        a._bo = order;
        a.balance = debtKind(kind) ? -Math.abs(bal) : bal;
        a.balDate = date;
      }
    });
    return [...map.values()];
  }

  // CSV avec en-tête (autres exports, cartes, autres banques)
  function parseHeader(rows, name) {
    const norm = (s) => strip(s).toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    let hi = -1;
    let col = {};
    for (let i = 0; i < Math.min(rows.length, 15) && hi < 0; i++) {
      const hs = rows[i].map(norm);
      const find = (re) => hs.findIndex((x) => re.test(x));
      const c = {
        date: find(/^(date|date de (l )?(transaction|operation|inscription|publication)|transaction date|posting date|posted date|date operation)$/),
        desc: find(/desc|libelle|marchand|merchant|payee|beneficiaire|details|nom|name|memo/),
        out: find(/retrait|debit|withdraw|sortie/),
        inn: find(/depot|credit|deposit|entree/),
        amt: find(/^(montant|amount|montant cad|amount cad)$/),
        bal: find(/^(solde|balance)$/),
        acc: find(/^(compte|account|carte|card|numero de compte|account number)$/),
      };
      if (c.date < 0) c.date = find(/date/);
      if (c.date > -1 && (c.amt > -1 || c.out > -1 || c.inn > -1)) (hi = i), (col = c);
    }
    if (hi < 0) return [];
    const base = strip(name || 'fichier').replace(/\.[a-z]+$/i, '');
    const cardFile = /visa|master|carte|credit|card/i.test(base);
    const map = new Map();
    rows.slice(hi + 1).forEach((c, i) => {
      const date = day(c[col.date]);
      if (!date) return;
      let amt;
      if (col.amt > -1 && c[col.amt] !== '') amt = money(c[col.amt]);
      else amt = Math.abs(money(c[col.inn]) || 0) - Math.abs(money(c[col.out]) || 0);
      if (!amt) return;
      const accName = col.acc > -1 ? c[col.acc] : '';
      const key = `csv|${accName || base}`;
      const kind = cardFile || /visa|master|carte|card/i.test(accName) ? 'Carte de crédit' : 'Compte';
      const desc = col.desc > -1 ? c[col.desc] : '';
      const a = addTx(map, key, { kind, label: accName || base, last: String(accName).replace(/\D/g, '').slice(-3), _amtCol: col.amt > -1 }, { date, amt: Math.round(amt * 100) / 100, desc, id: `${key}|${date}|${i}|${amt}|${strip(desc).slice(0, 24)}` });
      const bal = col.bal > -1 ? money(c[col.bal]) : null;
      if (bal != null && (!a.balDate || date >= a.balDate)) (a.balance = debtKind(kind) ? -Math.abs(bal) : bal), (a.balDate = date);
    });
    const out = [...map.values()];
    // Relevé de carte en une colonne « Montant » : les achats y sont souvent positifs.
    for (const a of out)
      if (a.kind === 'Carte de crédit' && a._amtCol && a.txs.filter((t) => t.amt > 0).length > a.txs.length * 0.6) for (const t of a.txs) t.amt = -t.amt;
    // L'identifiant ne doit pas dépendre de l'ordre des lignes : on numérote par jour.
    for (const a of out) {
      const n = {};
      for (const t of a.txs) {
        const k = `${t.date}|${t.amt}|${strip(t.desc).slice(0, 24)}`;
        n[k] = (n[k] || 0) + 1;
        t.id = `${a.key}|${k}|${n[k]}`;
      }
    }
    return out;
  }

  function parseOfx(text) {
    // Valeur sur la même ligne ou la suivante, avec ou sans balise fermante, préfixe d'espace de noms toléré
    const tag = (s, t) => {
      const m = s.match(new RegExp(`<(?:\\w+:)?${t}>\\s*([^<\\r\\n]*)`, 'i'));
      return m ? m[1].trim() : '';
    };
    const out = [];
    let blocks = text.split(/<(?:\w+:)?(?:CC)?STMTRS>/i).slice(1);
    if (!blocks.length && /<(?:\w+:)?STMTTRN>/i.test(text)) blocks = [text];
    for (const b of blocks) {
      const isCC = /<(?:\w+:)?CCACCTFROM>/i.test(b);
      const acct = tag(b, 'ACCTID');
      const type = tag(b, 'ACCTTYPE');
      const kind = isCC ? 'Carte de crédit' : /CREDITLINE/i.test(type) ? 'Marge de crédit' : /SAVINGS/i.test(type) ? 'Épargne' : /CHECKING/i.test(type) ? 'Chèque' : djKind(acct.split(/[-\s]/).pop(), acct);
      const key = `ofx|${acct}`;
      const a = { key, kind, label: acct, last: acct.replace(/\D/g, '').slice(-3), txs: [], balance: null, balDate: null };
      for (const s of b.split(/<(?:\w+:)?STMTTRN>/i).slice(1)) {
        const amt = money(tag(s, 'TRNAMT'));
        const date = day(tag(s, 'DTPOSTED'));
        if (!amt || !date) continue;
        const nm = tag(s, 'NAME');
        const memo = tag(s, 'MEMO');
        const desc = nm && memo && !memo.toUpperCase().includes(nm.toUpperCase()) ? `${nm} – ${memo}` : memo.length > nm.length ? memo : nm;
        a.txs.push({ date, amt: Math.round(amt * 100) / 100, desc: desc.replace(/&amp;/g, '&'), id: `${key}|${tag(s, 'FITID') || `${date}|${amt}|${desc}`}` });
      }
      const lb = b.split(/<(?:\w+:)?LEDGERBAL>/i)[1];
      if (lb) {
        const bal = money(tag(lb, 'BALAMT'));
        if (bal != null) (a.balance = bal), (a.balDate = day(tag(lb, 'DTASOF')) || null);
      }
      if (a.txs.length || a.balance != null) out.push(a);
    }
    return out;
  }

  // Ce que contient vraiment un fichier refusé (pour l'expliquer)
  function sniff(buf) {
    const u8 = new Uint8Array(typeof buf === 'string' ? new TextEncoder().encode(buf.slice(0, 64)) : buf.slice(0, 64));
    const head = String.fromCharCode(...u8.slice(0, 16));
    if (!u8.length) return 'vide';
    if (head.startsWith('%PDF')) return 'pdf';
    if (head.startsWith('PK')) return 'zip';
    if (/^\x89PNG|^\xFF\xD8\xFF|^GIF8|ftypheic|ftypmif1/.test(head) || /ftyp/.test(String.fromCharCode(...u8.slice(4, 12)))) return 'image';
    if (/^\xD0\xCF\x11\xE0/.test(head)) return 'excel';
    const all = decode(buf);
    const t = all.trim().slice(0, 600).toLowerCase();
    if (/^<!doctype html|^<html|<head>|<body/.test(t)) return 'html';
    if (/<(?:\w+:)?stmttrn>/i.test(all)) return 'ofx-illisible';
    if (/ofxheader|<(?:\w+:)?ofx>|<(?:\w+:)?stmtrs>/i.test(all)) return 'ofx-vide';
    return 'texte';
  }

  // ---------- Texte collé (page AccèsD copiée, ou contenu du fichier) ----------
  const MOIS = { jan: 1, fev: 2, fevr: 2, feb: 2, mar: 3, mars: 3, avr: 4, apr: 4, mai: 5, may: 5, juin: 6, jun: 6, juil: 7, jul: 7, aou: 8, aout: 8, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const DATE_RE = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})|(\d{1,2})(?:er)?\s+(janv?|fevr?|feb|mars?|avr|apr|mai|may|juin|jun|juil|jul|aout|aou|aug|sept?|oct|nov|dec)[a-z]*\.?(?:\s+(\d{4}))?/i;
  function pastedDate(line, now) {
    const m = strip(line).match(DATE_RE);
    if (!m) return null;
    // strip() garde la longueur d'un texte NFC : la position sert à retirer la date du texte d'origine
    const rest = line.slice(0, m.index) + ' ' + line.slice(m.index + m[0].length);
    if (m[1]) return { d: day(`${m[1]}-${m[2]}-${m[3]}`), rest };
    if (m[4]) return { d: day(`${m[4]}/${m[5]}/${m[6]}`), rest };
    const mo = MOIS[m[8].toLowerCase()] || MOIS[m[8].toLowerCase().slice(0, 3)];
    if (!mo) return null;
    let y = Number(m[9]) || now.getFullYear();
    const pad2 = (n) => String(n).padStart(2, '0');
    let iso = `${y}-${pad2(mo)}-${pad2(m[7])}`;
    if (!m[9] && iso > now.toISOString().slice(0, 10)) iso = `${y - 1}-${pad2(mo)}-${pad2(m[7])}`;
    return { d: iso, rest };
  }
  const AMT_RE = /(?:[-−–+]\s?)?\(?\$?\s?\d{1,3}(?:[ \u00a0\u202f,.]\d{3})*[.,]\d{2}\)?(?:\s?\$)?(?:\s?(?:CR|DR))?/g;
  function parsePasted(text, now = new Date()) {
    const lines = text.normalize('NFC').split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
    // Tableau copié avec en-tête (cellules séparées par des tabulations)
    if (lines.some((l) => l.includes('\t'))) {
      const acc = parseHeader(lines.map((l) => l.split('\t').map((c) => c.trim())), 'colle');
      if (acc.length) {
        for (const a of acc) (a.key = 'colle|' + a.key), (a.kind = a.kind === 'Compte' ? 'Chèque' : a.kind), (a.label = 'Transactions collées');
        for (const a of acc) for (const t of a.txs) t.id = 'colle|' + t.id;
        return acc;
      }
    }
    // Sinon : un bloc par date (sur mobile, chaque case du tableau est sur sa propre ligne)
    const blocks = [];
    for (const l of lines) {
      const d = pastedDate(l, now);
      if (d && d.d) blocks.push({ date: d.d, text: d.rest });
      else if (blocks.length) blocks[blocks.length - 1].text += ' | ' + l;
    }
    const rows = [];
    for (const b of blocks) {
      const am = [...b.text.matchAll(AMT_RE)].map((m) => m[0]).filter((x) => /\d[.,]\d{2}/.test(x));
      if (!am.length) continue;
      const vals = am.map((x) => {
        const neg = /^[-−–]|\(|DR$/i.test(x.trim());
        const pos = /^\+|CR$/i.test(x.trim());
        const v = Math.abs(money(x.replace(/[−–]/g, '-').replace(/CR|DR|[()+-]/gi, '')) || 0);
        return { v, neg, pos };
      });
      let desc = b.text;
      for (const x of am) desc = desc.replace(x, ' ');
      desc = desc.replace(/\|/g, ' ').replace(/\s+/g, ' ').replace(/^[\s\-–:]+|[\s\-–:]+$/g, '').trim();
      rows.push({ date: b.date, a: vals[0], bal: vals.length > 1 ? vals[vals.length - 1].v : null, desc });
    }
    if (!rows.length) return [];
    // Signe : d'après le solde qui suit chaque ligne (ordre de la page, récent d'abord ou ancien d'abord)
    const fits = (dir) => rows.filter((r, i) => {
      const p = rows[i + dir];
      return r.bal != null && p && p.bal != null && Math.abs(Math.abs(r.bal - p.bal) - r.a.v) < 0.011;
    }).length;
    const dir = fits(1) >= fits(-1) ? 1 : -1; // 1 : récent d'abord
    const n = {};
    const txs = rows.map((r, i) => {
      let sign;
      const p = rows[i + dir];
      if (r.a.neg) sign = -1;
      else if (r.a.pos) sign = 1;
      else if (r.bal != null && p && p.bal != null && Math.abs(Math.abs(r.bal - p.bal) - r.a.v) < 0.011) sign = r.bal >= p.bal ? 1 : -1;
      else sign = /\b(depot|credit|remboursement|paie|salaire|recu|interac recu|virement recu|deposit|refund)\b/i.test(strip(r.desc)) ? 1 : -1;
      const amt = Math.round(sign * r.a.v * 100) / 100;
      const k = `${r.date}|${amt}|${strip(r.desc).toUpperCase().slice(0, 24)}`;
      n[k] = (n[k] || 0) + 1;
      return { date: r.date, amt, desc: r.desc, id: `colle|${k}|${n[k]}` };
    }).filter((t) => t.amt);
    const withBal = rows.filter((r) => r.bal != null);
    const latest = withBal.length ? withBal.reduce((a, b) => (b.date > a.date || (b.date === a.date && dir === -1) ? b : a)) : null;
    return [{ key: 'colle|releve', kind: 'Chèque', label: 'Transactions collées', last: '', txs, balance: latest ? latest.bal : null, balDate: latest ? latest.date : null }];
  }
  // Texte collé : contenu d'un fichier CSV/OFX, ou page copiée
  function parseText(text) {
    const t = String(text || '').trim();
    if (!t) return [];
    const r = parse(t, 'colle');
    if (r.accounts.length) {
      // Tableau collé sans numéro de compte : on demandera à quel compte il appartient
      for (const a of r.accounts)
        if (a.key === 'csv|colle') Object.assign(a, { key: 'colle|releve', kind: a.kind === 'Compte' ? 'Chèque' : a.kind, label: 'Transactions collées' });
      return r.accounts;
    }
    return parsePasted(t);
  }

  function parse(buf, name = '') {
    const text = decode(buf);
    if (/<(?:\w+:)?OFX>|<(?:\w+:)?STMTTRN>|OFXHEADER\s*:/i.test(text)) return { format: 'OFX', accounts: parseOfx(text) };
    const rows = splitCsv(text);
    let accounts = parseDesjardins(rows);
    if (!accounts.length) accounts = parseHeader(rows, name);
    for (const a of accounts) delete a._bo, delete a._bi, delete a._amtCol;
    return { format: 'CSV', accounts: accounts.filter((a) => a.txs.length || a.balance != null) };
  }

  // Marchand : la partie utile du descriptif (« Achat direct Interac / IGA EXTRA #8123 » → « IGA EXTRA »)
  function merchant(desc) {
    let s = strip(desc).toUpperCase();
    const parts = s.split('/').map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) s = parts[parts.length - 1];
    s = s
      .replace(/^(ACHAT( DIRECT)?( INTERAC)?|PAIEMENT( DIRECT| FACTURE| PREAUTORISE)?|PAIEMENT|ACHAT|POS|DEBIT|RETRAIT|DEPOT( DIRECT)?|ACCESD( INTERNET)?|INTERNET|INTERAC)\b[\s:-]*/g, '')
      .replace(/[#*]\s*\w*\d\w*/g, ' ')
      .replace(/\b\d[\d-]*\b/g, ' ')
      .replace(/[^A-Z&' ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return s.split(' ').slice(0, 3).join(' ');
  }

  // Catégories courantes au Québec (nom de catégorie, type)
  const RULES = [
    [/\b(PAIE|SALAIRE|PAYROLL|DEPOT DIRECT|REMUNERATION|EMPLOYEUR)\b/, 'Salaire', 'revenu', 'in'],
    [/\b(IGA|METRO|MAXI|PROVIGO|SUPER ?C|LOBLAWS|WALMART|COSTCO|ADONIS|AVRIL|SAVE ON|SOBEYS|FOOD BASICS|MARCHE|EPICERIE|BOUCHERIE|BOULANGERIE|PA DU|INTERMARCHE|RACHELLE)\b/, 'Épicerie', 'depense'],
    [/\b(TIM HORTONS|MCDONALD|STARBUCKS|SUBWAY|A ?& ?W|UBER ?EATS|DOORDASH|SKIP ?THE|RESTO|RESTAURANT|PIZZA|ST ?HUBERT|BENNY|POULET|SUSHI|BURGER|CAFE|BAR|BISTRO|DOMINOS|KFC|PFK|THAI|SHAWARMA|POKE|COMMENSAL|SECOND CUP|VAN HOUTTE|DUNKIN|CHEZ)\b/, 'Restaurants', 'depense'],
    [/\b(SHELL|ESSO|ULTRAMAR|PETRO|IRVING|HARNOIS|SONIC|CROWN|ESSENCE|GAZ|STM|RTC|EXO|OPUS|STL|RTL|UBER|LYFT|TAXI|SAAQ|STATIONNEMENT|PARKING|COMMUNAUTO|BIXI|VIA RAIL|AIR CANADA|TRANSAT|PNEU|GARAGE|NAPA)\b/, 'Transport', 'depense'],
    [/\b(HYDRO|LOYER|HYPOTHEQUE|ENERGIR|VIDEOTRON|BELL|ROGERS|FIZZ|FIDO|KOODO|TELUS|VIRGIN|COGECO|EBOX|ASSURANCE|INTACT|BELAIR|LA CAPITALE|TAXES? (MUNICIPALE|SCOLAIRE)|VILLE DE)\b/, 'Logement', 'depense'],
    [/\b(NETFLIX|SPOTIFY|APPLE ?COM|APPLE|ITUNES|DISNEY|CRAVE|PRIME VIDEO|AMAZON PRIME|YOUTUBE|GOOGLE|ICLOUD|PLAYSTATION|XBOX|STEAM|CHATGPT|OPENAI|ANTHROPIC|CLAUDE|PATREON|TWITCH|AUDIBLE|DEEZER)\b/, 'Abonnements', 'depense'],
    [/\b(PHARMAPRIX|JEAN COUTU|UNIPRIX|FAMILIPRIX|BRUNET|PROXIM|PHARMACIE|CLINIQUE|DENTISTE|OPTOMETRISTE|PHYSIO|ENERGIE CARDIO|NAUTILUS|GYM|ECONOFITNESS|YMCA|FIT)\b/, 'Santé & sport', 'depense'],
    [/\b(AMAZON|AMZN|WINNERS|SIMONS|DOLLARAMA|CANADIAN TIRE|IKEA|BEST BUY|SPORT ?EXPERTS|DECATHLON|SEPHORA|ZARA|H ?& ?M|UNIQLO|LA MAISON|RONA|HOME DEPOT|BMR|STAPLES|BUREAU EN GROS|SAQ|SQDC|SHEIN|TEMU|ALIEXPRESS|EBAY|ETSY)\b/, 'Magasinage', 'depense'],
    [/\b(FRAIS|INTERETS?|INTEREST|FEE|COTISATION ANNUELLE)\b/, 'Frais bancaires', 'depense', 'out'],
  ];
  function guess(desc, amt) {
    const s = ' ' + strip(desc).toUpperCase().replace(/[^A-Z0-9&' ]/g, ' ') + ' ';
    for (const [re, cat, kind, dir] of RULES) {
      if (dir === 'in' && amt < 0) continue;
      if (dir === 'out' && amt > 0) continue;
      if (kind === 'depense' && amt > 0) continue;
      if (re.test(s)) return { cat, kind };
    }
    return null;
  }
  // Virement entre comptes ou paiement de carte : ce n'est pas une dépense.
  const isTransfer = (desc) => /virement|transfert|transfer|paiement.*(visa|carte|master|marge)|visa desjardins|remboursement.*(carte|marge)|payment.*(thank|merci)|paiement.*merci|merci.*paiement|^paiement$|^payment$|paiement recu|retrait.*(epargne|ceti|celi)/i.test(strip(desc));
  const isCardPayment = (desc) => /visa|mastercard|carte de credit|paiement.*carte|payment.*thank|paiement recu|merci/i.test(strip(desc));

  return { parse, parseText, sniff, merchant, guess, isTransfer, isCardPayment, money, day, debtKind };
})();
if (typeof module !== 'undefined') module.exports = BankImport;
