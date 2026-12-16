// Robot Stock Lab : vérifie les prix et envoie les notifications push 24 h/24.
// Il lit robot/alertes.json (écrit par l'appli) et garde sa mémoire dans etat.json (branche robot-etat).
const fs = require('fs');
const webpush = require('web-push');

const cfg = JSON.parse(fs.readFileSync('robot/alertes.json', 'utf8'));
let st = {};
try { st = JSON.parse(fs.readFileSync('robot/etat.json', 'utf8')); } catch (e) {}
st.sides = st.sides || {}; st.fired = st.fired || {}; st.welcomed = st.welcomed || {}; st.gone = st.gone || {};
const before = JSON.stringify({ s: st.sides, f: st.fired, w: st.welcomed, g: st.gone });

const priv = process.env.VAPID_PRIVATE;
if (!priv || !cfg.vapidPublic) { console.log('Clé VAPID manquante : ajoute le secret VAPID_PRIVATE.'); st.err = 'secret VAPID_PRIVATE manquant'; }
else webpush.setVapidDetails(cfg.site || 'https://github.com', cfg.vapidPublic, priv.trim());

const fmt = p => p >= 1000 ? p.toLocaleString('fr-FR', { maximumFractionDigits: 2 }) : p >= 1 ? p.toLocaleString('fr-FR', { maximumFractionDigits: 4 }) : p.toLocaleString('fr-FR', { maximumSignificantDigits: 5 });

async function getJSON(u) { const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 10000);
  try { const r = await fetch(u, { signal: ac.signal }); if (!r.ok) throw new Error(r.status); return await r.json(); } finally { clearTimeout(t); } }

async function prices(list) {
  const out = {};
  for (const base of ['https://data-api.binance.vision/api/v3', 'https://api.binance.com/api/v3']) {
    for (const s of list) { if (out[s]) continue; try { const d = await getJSON(`${base}/ticker/price?symbol=${s}USDT`); out[s] = +d.price; } catch (e) {} }
    if (list.every(s => out[s])) return out;
  }
  const miss = list.filter(s => !out[s]);
  if (miss.length) { try { const d = await getJSON('https://min-api.cryptocompare.com/data/pricemulti?fsyms=' + miss.join(',') + '&tsyms=USDT'); for (const [k, v] of Object.entries(d)) if (v && v.USDT) out[k] = +v.USDT; } catch (e) {} }
  return out;
}

async function notify(title, body) {
  if (!priv) return;
  for (const sub of (cfg.subs || [])) {
    if (st.gone[sub.endpoint]) continue;
    try { await webpush.sendNotification(sub, JSON.stringify({ title, body, url: cfg.app || './' }), { TTL: 3600 }); console.log('Notification envoyée :', title); }
    catch (e) { console.log('Échec notification', e.statusCode || e.message); if (e.statusCode === 404 || e.statusCode === 410) st.gone[sub.endpoint] = Date.now(); }
  }
}

const lineVal = (l, t) => l.k === 'hline' || l.t2 === l.t1 ? l.p1 : l.p1 + (l.p2 - l.p1) * (t - l.t1) / (l.t2 - l.t1);

(async () => {
  const alerts = cfg.alerts || [], lines = cfg.lines || [];
  for (const sub of (cfg.subs || [])) if (!st.welcomed[sub.endpoint] && priv) {
    st.welcomed[sub.endpoint] = Date.now();
    await notify('Robot Stock Lab connecté ✅', `Je surveille ${alerts.length} alerte(s) et ${lines.length} ligne(s), 24 h/24.`);
  }
  const coins = [...new Set([...alerts.map(a => a.s), ...lines.map(l => l.s)])];
  const P = coins.length ? await prices(coins) : {};
  const now = Date.now() / 1000;
  for (const a of alerts) {
    const p = P[a.s]; if (!p || st.fired[a.id]) continue;
    if (a.d === '>' ? p >= a.px : p <= a.px) {
      await notify(`${a.s} ${a.d === '>' ? 'au-dessus de' : 'en dessous de'} ${fmt(a.px)} $`, `Prix actuel : ${fmt(p)} $. Ton seuil est atteint.`);
      st.fired[a.id] = Date.now();
    }
  }
  for (const l of lines) {
    const p = P[l.s]; if (!p) continue;
    const v = lineVal(l, now), side = p >= v ? 1 : -1, prev = st.sides[l.id];
    if (prev && prev !== side) await notify(`${l.s} a ${side > 0 ? 'franchi à la hausse' : 'cassé à la baisse'} ta ligne`, `${l.k === 'hline' ? 'Ligne horizontale' : 'Ligne de tendance'} à ${fmt(v)} $ · prix ${fmt(p)} $`);
    st.sides[l.id] = side;
  }
  // nettoyage : oublier ce qui n'existe plus
  const ids = new Set([...alerts.map(a => a.id), ...lines.map(l => l.id)]);
  for (const k of Object.keys(st.fired)) if (!ids.has(k)) delete st.fired[k];
  for (const k of Object.keys(st.sides)) if (!ids.has(k)) delete st.sides[k];
  const after = JSON.stringify({ s: st.sides, f: st.fired, w: st.welcomed, g: st.gone });
  const changed = before !== after || !st.lastWrite || Date.now() - st.lastWrite > 30 * 60e3;
  st.last = Date.now(); st.prices = P; if (priv && cfg.vapidPublic) delete st.err;
  if (changed) { st.lastWrite = Date.now(); fs.writeFileSync('robot/etat.json', JSON.stringify(st, null, 1)); fs.writeFileSync('robot/.changed', '1'); }
  console.log('Prix :', P);
})();
