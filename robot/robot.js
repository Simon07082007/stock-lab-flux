// Robot Stock Lab v4 : alertes de prix, lignes tracées et signaux de l'IA, 24 h/24.
// Lit les comptes dans Firebase (Firestore), envoie les notifications par Firebase Cloud Messaging.
const admin = require('firebase-admin');
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;

const fmt = p => !isFinite(p) ? '—' : p >= 1000 ? p.toLocaleString('fr-FR', { maximumFractionDigits: 2 }) : p >= 1 ? p.toLocaleString('fr-FR', { maximumFractionDigits: 4 }) : p.toLocaleString('fr-FR', { maximumSignificantDigits: 5 });
const clamp = (x, a = -1, b = 1) => Math.max(a, Math.min(b, x));
const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; for (const v of a) e = v * k + e * (1 - k); return e; };
const rsi = (c, n = 14) => { let g = 0, l = 0; for (let i = c.length - n; i < c.length; i++) { const d = c[i] - c[i - 1]; d > 0 ? g += d : l -= d; } return l === 0 ? 100 : 100 - 100 / (1 + g / l); };
const lineVal = (l, t) => l.k === 'hline' || l.t2 === l.t1 ? l.p1 : l.p1 + (l.p2 - l.p1) * (t - l.t1) / (l.t2 - l.t1);

const BASES = ['https://data-api.binance.vision/api/v3', 'https://api.binance.com/api/v3'];
let baseI = 0;
async function bn(path) {
  let err;
  for (let k = 0; k < BASES.length; k++) {
    const i = (baseI + k) % BASES.length, ac = new AbortController(), t = setTimeout(() => ac.abort(), 10000);
    try { const r = await fetch(BASES[i] + path, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); baseI = i; return await r.json(); }
    catch (e) { err = e; } finally { clearTimeout(t); }
  }
  throw err;
}
let PRICES = {}, SCORES = {};
async function price(s) { if (PRICES[s] === undefined) { try { PRICES[s] = +(await bn(`/ticker/price?symbol=${s}USDT`)).price; } catch (e) { PRICES[s] = null; } } return PRICES[s]; }

// Score allégé, même méthode que le scanner de l'appli : flux d'ordres, tendance, carnet profond.
async function score(s) {
  if (SCORES[s]) return SCORES[s];
  const sym = s + 'USDT';
  const [ag, dp, k15, k1h, k4h] = await Promise.all([bn(`/aggTrades?symbol=${sym}&limit=1000`), bn(`/depth?symbol=${sym}&limit=500`),
    bn(`/klines?symbol=${sym}&interval=15m&limit=60`), bn(`/klines?symbol=${sym}&interval=1h&limit=60`), bn(`/klines?symbol=${sym}&interval=4h&limit=60`)]);
  const lt = ag.length ? ag[ag.length - 1].T : 0; let bu = 0, se = 0;
  for (const x of ag) { if (lt - x.T > 3e5) continue; const u = x.p * x.q; x.m ? se += u : bu += u; }
  const f = clamp((bu - se) / ((bu + se) || 1) * 2.5);
  const mid = (+dp.bids[0][0] + +dp.asks[0][0]) / 2, lo = mid * .995, hi = mid * 1.005; let bv = 0, av = 0;
  for (const [p, q] of dp.bids) if (+p >= lo) bv += p * q; for (const [p, q] of dp.asks) if (+p <= hi) av += p * q;
  const b = clamp((bv - av) / ((bv + av) || 1) * 2);
  const tr = k => { const c = k.map(x => +x[4]), e20 = ema(c, 20), e50 = ema(c, 50), last = c[c.length - 1]; return clamp((e20 / e50 - 1) * 40 + (last / e20 - 1) * 30 + (rsi(c) - 50) / 60); };
  const t = (tr(k15) + tr(k1h) * 1.3 + tr(k4h) * 1.3) / 3.6;
  const sc = Math.round(clamp(50 + 50 * 1.2 * (.25 * f + .25 * t + .15 * b) / .65, 0, 100));
  const why = [['les acheteurs pressés dominent', 'les vendeurs pressés dominent', f], ['la tendance est haussière', 'la tendance est baissière', t], ["plus d'ordres d'achat en attente", "plus d'ordres de vente en attente", b]]
    .sort((x, y) => Math.abs(y[2]) - Math.abs(x[2])).filter(x => Math.abs(x[2]) > .1).map(x => ({ t: x[2] > 0 ? x[0] : x[1], up: x[2] > 0 }));
  return SCORES[s] = { sc, price: +k15[k15.length - 1][4], why };
}

// Les 100 cryptos les plus échangées (mêmes exclusions que le scanner de l'appli).
const EXCL = /^(USDC|FDUSD|TUSD|USDP|DAI|BUSD|EUR|AEUR|EURI|USDE|USD1|RLUSD|PYUSD|BFUSD|XUSD|PAXG|XAUT|WBTC|WBETH|BNSOL|STETH|WSTETH|BETH)$/;
// Actions tokenisées (GOOGLB, CRCLB, MUB…) : ce ne sont pas des cryptos. Même règle que dans l'appli.
const isStock = s => s === 'MUB' || (/^[A-Z]{4,}B$/.test(s));
const KEEP = 1500;            // signaux gardés dans le journal
const REPEAT = 24 * 36e5;     // même crypto + même sens : un seul signal par 24 h
const PEND_MAX = 25 * 6e4;    // au-delà, une attente de confirmation est périmée
let UNIV = null;
async function universe() {
  if (UNIV) return UNIV;
  try {
    const all = await bn('/ticker/24hr'); const out = [];
    for (const x of all) {
      if (!x.symbol.endsWith('USDT')) continue; const s = x.symbol.slice(0, -4), lp = +x.lastPrice, hi = +x.highPrice, lo = +x.lowPrice;
      if (!s || EXCL.test(s) || isStock(s) || /USD|EUR|GBP|TRY|BRL/.test(s) || (/(UP|DOWN|BULL|BEAR)$/.test(s) && s.length > 4)) continue;
      if (+x.quoteVolume <= 0 || lp <= 0) continue;
      if (lp > .97 && lp < 1.03 && (Math.abs(+x.priceChangePercent) < .5 || (lo > 0 && hi / lo < 1.02))) continue;
      out.push([s, +x.quoteVolume]); PRICES[s] = lp;
    }
    UNIV = out.sort((a, b) => b[1] - a[1]).slice(0, 100).map(x => x[0]);
  } catch (e) { console.log('Liste des cryptos impossible', e.message); UNIV = []; }
  return UNIV;
}
// Calcule les scores en parallèle (6 à la fois) pour rester rapide.
async function scoreAll(list) {
  let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (i < list.length) { const s = list[i++]; try { await score(s); } catch (e) { SCORES[s] = null; } } }));
}

const sideOf = g => g.side || (g.score >= 50 ? 'buy' : 'sell');
async function pool(list, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) await fn(list[i++]); })); }

async function runUser(doc) {
  const u = doc.data(), uid = doc.id, sref = doc.ref.collection('robot').doc('state');
  const data = u.data || {}, ra = data.ra || {}, set = data.settings || {};
  const UP = +set.up || 70, DN = +set.dn || 30;
  const alerts = ra.alerts || [], lines = ra.lines === false ? [] : (u.lines || []);
  const watch = [...new Set([...(u.watch || []), ...(await universe())])].filter(s => !isStock(s)), sigOn = ra.signals !== false;
  if (sigOn) await scoreAll(watch);
  const appSig = data.sig || [];
  let tokens = [...new Set(u.tokens || [])];
  const snap = await sref.get(); const st = snap.exists ? snap.data() : {};
  for (const k of ['sides', 'fired', 'pend']) st[k] = st[k] || {};
  st.sig = st.sig || []; st.welcomed = st.welcomed || [];
  const recent = Date.now() - (st.lastWrite || 0) < 20 * 6e4; // lancé régulièrement : le passage suivant confirmera
  for (const k of Object.keys(st.pend)) if (Date.now() - st.pend[k].t > PEND_MAX) delete st.pend[k];
  const before = JSON.stringify([st.sides, st.fired, st.pend, st.sig, st.welcomed]);
  const app = u.app || 'https://simon07082007.github.io/stock-lab-flux/';

  async function notify(title, body, tag) {
    if (!tokens.length) return;
    const res = await admin.messaging().sendEachForMulticast({ tokens, data: { title, body, tag: tag || '', url: app }, webpush: { headers: { Urgency: 'high', TTL: '3600' } } });
    const bad = [];
    res.responses.forEach((r, i) => { if (!r.success) { const c = r.error && r.error.code; console.log('Échec', c); if (/not-registered|invalid-registration|invalid-argument/.test(c || '')) bad.push(tokens[i]); } });
    if (bad.length) { tokens = tokens.filter(t => !bad.includes(t)); await doc.ref.update({ tokens: FV.arrayRemove(...bad) }); }
    console.log(uid, 'notification :', title, `(${res.successCount}/${res.responses.length})`);
  }

  const newTok = tokens.filter(t => !st.welcomed.includes(t));
  if (newTok.length) { const keep = tokens; tokens = newTok; await notify('Robot Stock Lab connecté ✅', `Je surveille ${alerts.length} seuil(s), ${lines.length} ligne(s)${sigOn ? ` et les signaux de ${watch.length} cryptos` : ''}, 24 h/24.`, 'welcome'); tokens = keep; st.welcomed = [...new Set([...st.welcomed, ...newTok])].slice(-20); }

  const now = Date.now() / 1000;
  for (const a of alerts) {
    if (st.fired[a.id]) continue; const p = await price(a.s); if (!p) continue;
    if (a.d === '>' ? p >= a.px : p <= a.px) { await notify(`${a.s} ${a.d === '>' ? 'au-dessus de' : 'en dessous de'} ${fmt(a.px)} $`, `Prix actuel : ${fmt(p)} $. Ton seuil est atteint.`, 'seuil-' + a.id); st.fired[a.id] = Date.now(); }
  }
  for (const l of lines) {
    const p = await price(l.s); if (!p) continue;
    const v = lineVal(l, now), side = p >= v ? 1 : -1, prev = st.sides[l.id];
    if (prev && prev !== side) await notify(`${l.s} a ${side > 0 ? 'franchi à la hausse' : 'cassé à la baisse'} ta ligne`, `${l.k === 'hline' ? 'Ligne horizontale' : 'Ligne de tendance'} à ${fmt(v)} $ · prix ${fmt(p)} $`, 'ligne-' + l.id);
    st.sides[l.id] = side;
  }
  let sent = 0; const extra = [];
  if (sigOn) for (const s of watch) {
    const r = SCORES[s]; if (!r) continue;
    const side = r.sc >= UP ? 'buy' : r.sc <= DN ? 'sell' : null;
    if (!side) { delete st.pend[s]; continue; }
    if (!st.pend[s] || st.pend[s].side !== side) { st.pend[s] = { side, t: Date.now() }; continue; }
    if ([...st.sig, ...appSig].some(g => g.s === s && sideOf(g) === side && Date.now() - g.t < REPEAT)) { delete st.pend[s]; continue; }
    const px = (await price(s)) || r.price;
    const pro = r.why.filter(x => x.up === (side === 'buy')).map(x => x.t), con = r.why.filter(x => x.up !== (side === 'buy')).map(x => x.t);
    st.sig.unshift({ id: `r-${s}-${Date.now()}`, t: Date.now(), s, side, score: r.sc, px, why: pro, con, src: 'robot' }); delete st.pend[s];
    if (++sent <= 3) await notify(`Signal ${side === 'buy' ? 'acheteur' : 'vendeur'} ${s} (score ${r.sc})`, `Prix ${fmt(px)} $ · ${pro.join(' ; ')}${con.length ? ` · mais ${con.join(' ; ')}` : ''}`, 'sig-' + s);
    else extra.push(s);
  }
  if (extra.length) await notify(`${extra.length} autre${extra.length > 1 ? 's' : ''} ${extra.length > 1 ? 'signaux' : 'signal'}`, extra.join(', ') + ' · détails dans le journal', 'sig-extra');
  // Résultat 1 h, 4 h et 24 h après chaque signal (6 vérifications en parallèle, 400 au plus par passage)
  const todo = [];
  for (const g of st.sig) {
    if (!g.px) continue; const age = Date.now() - g.t;
    if (!g.done && age >= 36e5) todo.push([g, 1]);
    for (const [h, k] of [[4, 'r4'], [24, 'r24']]) if (g[k] == null && age >= h * 36e5) todo.push([g, h, k]);
  }
  await pool(todo.slice(0, 400), 6, async ([g, h, k]) => {
    try {
      const x = await bn(`/klines?symbol=${g.s}USDT&interval=1m&startTime=${g.t + h * 36e5}&limit=1`);
      if (!x.length) { if (k && Date.now() - g.t > (h + 2) * 36e5) g[k] = 'x'; return; }
      const p = +x[0][4], r = (p / g.px - 1) * 100;
      if (k) g[k] = r; else Object.assign(g, { done: 1, after: p, r, ok: g.side === 'buy' ? r > 0 : r < 0 });
    } catch (e) {}
  });
  // Au-delà des 300 plus récents, on retire le texte des raisons pour que le journal reste léger
  st.sig = st.sig.slice(0, KEEP);
  st.sig.slice(300).forEach(g => { delete g.why; delete g.con; });
  const ids = new Set([...alerts.map(a => a.id), ...lines.map(l => l.id)]);
  for (const k of Object.keys(st.fired)) if (!ids.has(k)) delete st.fired[k];
  for (const k of Object.keys(st.sides)) if (!ids.has(k)) delete st.sides[k];
  if (Object.values(PRICES).some(Boolean) || !Object.keys(PRICES).length) delete st.err; else st.err = 'Binance injoignable depuis le robot';
  const changed = before !== JSON.stringify([st.sides, st.fired, st.pend, st.sig, st.welcomed]);
  if (changed || !st.lastWrite || Date.now() - st.lastWrite > 15 * 60e3) { st.last = Date.now(); st.lastWrite = st.last; await sref.set(st); } // sans fusion, sinon les attentes effacées reviendraient
  return recent ? 0 : Object.keys(st.pend).length;
}

async function pass() {
  PRICES = {}; SCORES = {}; UNIV = null; let pend = 0;
  const users = await db.collection('users').get();
  console.log(users.size, 'compte(s)');
  for (const d of users.docs) { try { pend += await runUser(d); } catch (e) { console.log('Erreur compte', d.id, e.message); } }
  return pend;
}

// Si le robot n'a pas tourné depuis plus de 20 minutes, il fait deux passages à 4 minutes d'écart
// pour confirmer les signaux. S'il est lancé régulièrement (toutes les 15 min), un seul passage suffit.
(async () => {
  const pend = await pass();
  console.log(pend, 'signal(aux) à confirmer');
  if (pend) { await new Promise(r => setTimeout(r, +(process.env.ATTENTE_MS || 4 * 6e4))); await pass(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
