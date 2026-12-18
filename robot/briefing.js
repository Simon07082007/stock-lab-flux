// Robot Stock Lab : briefing d'avant-match.
// Pour chaque match suivi, ~50 min avant le coup d'envoi : cotes Winamax (The Odds API)
// + compo officielle, absents, forme et avis (Gemini avec recherche web), puis notification.
const admin = require('firebase-admin');
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const ODDS = process.env.ODDS_API_KEY || '', GEM = process.env.GEMINI_API_KEY || '', MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const APP = 'https://simon07082007.github.io/stock-lab-flux/briefing/';
const MIN = 60e3;

async function getJSON(url, opt = {}, ms = 20000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: ac.signal }); const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error((j.error && j.error.message) || j.message || ('HTTP ' + r.status)); e.status = r.status; throw e; } return j; }
  finally { clearTimeout(t); }
}

// Cotes Winamax + consensus des autres sites français (marges retirées)
async function odds(it) {
  if (!ODDS) return null;
  try {
    const j = await getJSON(`https://api.the-odds-api.com/v4/sports/${encodeURIComponent(it.sport_key)}/events/${encodeURIComponent(it.id)}/odds?apiKey=${ODDS}&regions=fr&markets=h2h,totals&oddsFormat=decimal`);
    const books = j.bookmakers || [], wb = books.find(b => b.key === 'winamax_fr');
    if (!wb) return { winamax: false };
    const fair = outs => { const s = outs.reduce((a, o) => a + 1 / o.price, 0); return outs.map(o => (1 / o.price) / s); };
    const out = [];
    for (const m of wb.markets || []) {
      const groups = m.key === 'h2h' ? [m.outcomes] : [...new Set(m.outcomes.map(o => o.point))].filter(p => p === 2.5 || m.outcomes.length === 2).slice(0, 1).map(p => m.outcomes.filter(o => o.point === p));
      for (const g of groups) {
        const others = books.filter(b => b !== wb).map(b => (b.markets || []).find(x => x.key === m.key)).filter(Boolean)
          .map(x => m.key === 'h2h' ? x.outcomes : x.outcomes.filter(o => o.point === g[0].point)).filter(x => x.length === g.length);
        const cons = g.map(o => { const ps = others.map(os => { const f = fair(os), i = os.findIndex(x => x.name === o.name); return i < 0 ? null : f[i]; }).filter(x => x != null); return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null; });
        const wf = fair(g);
        g.forEach((o, i) => {
          const p = cons[i] ?? wf[i];
          const label = m.key === 'totals' ? `${o.name === 'Over' ? 'Plus' : 'Moins'} de ${o.point} buts` : /^draw$/i.test(o.name) ? 'Match nul' : `${o.name} gagne`;
          out.push({ label, cote: o.price, chance: Math.round(p * 100), valeur: Math.round((p * o.price - 1) * 1000) / 10 });
        });
      }
    }
    return { winamax: true, cotes: out };
  } catch (e) { console.log('Cotes impossibles', it.id, e.message); return { erreur: e.message }; }
}

async function gemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
  const call = tools => getJSON(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEM }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], ...(tools ? { tools: [{ google_search: {} }] } : {}), generationConfig: { temperature: 0.2 } }) }, tools ? 90000 : 45000);
  let j, web = true;
  try { j = await call(true); } catch (e) { if (e.status === 400 && /key/i.test(e.message) || e.status === 401 || e.status === 403) throw e; console.log('Recherche web indisponible :', e.message); web = false; j = await call(false); }
  const c = j.candidates && j.candidates[0], text = ((c && c.content && c.content.parts) || []).map(p => p.text || '').join('');
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('réponse illisible');
  const data = JSON.parse(text.slice(a, b + 1));
  const src = ((c && c.groundingMetadata && c.groundingMetadata.groundingChunks) || []).map(g => g.web).filter(w => w && /^https:\/\//.test(w.uri)).slice(0, 5).map(w => ({ titre: w.title || '', url: w.uri }));
  return { data, web, src };
}

const heure = t => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
const clean = (x, n = 300) => String(x == null ? '' : x).slice(0, n);
const list = (x, n = 20, l = 120) => (Array.isArray(x) ? x : []).slice(0, n).map(v => clean(v, l));

async function makeBriefing(it, od) {
  const cotes = od && od.cotes ? od.cotes.map(c => `${c.label} : ${c.cote} (chance selon le marché ${c.chance} %)`).join('\n') : 'non disponibles';
  const prompt = `Tu es un analyste football rigoureux et honnête. Nous sommes le ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })} (heure de Paris).
Match : ${it.home} – ${it.away} (${it.sport_title || ''}), coup d'envoi à ${heure(it.t)}.
1. Cherche sur le web la COMPOSITION OFFICIELLE de chaque équipe (publiée en général 1 h avant le match). Si elle n'est pas encore publiée ou introuvable, mets "compo_confirmee": false et donne la compo probable la plus citée. N'invente jamais un nom.
Donne les 11 titulaires de chaque équipe DANS L'ORDRE : gardien, puis défenseurs de droite à gauche, puis milieux de droite à gauche, puis attaquants de droite à gauche, avec la formation correspondante (formation + 1 gardien = 11).
2. Les absents (blessés, suspendus) et les surprises de la compo.
3. La forme : résultats des 5 derniers matchs de chaque équipe (V, N, D), du plus ancien au plus récent.
4. Cotes Winamax actuelles :
${cotes}
5. Un avis court et honnête : ce que la compo et la forme changent, et si une de ces cotes paraît trop haute ou trop basse. Ne promets rien.
Réponds UNIQUEMENT avec un objet JSON valide, en français :
{"compo_confirmee":true,"domicile":{"formation":"4-3-3","titulaires":["11 noms"],"entraineur":""},"exterieur":{"formation":"","titulaires":[],"entraineur":""},"surprises":["phrases courtes"],"absents":["Nom (équipe) : raison"],"forme":{"domicile":"VNDVV","exterieur":"DDVNV"},"points_cles":["3 à 5 faits courts"],"avis":"3 phrases maximum"}`;
  const { data: d, web, src } = await gemini(prompt);
  const side = s => ({ formation: clean(s && s.formation, 12), titulaires: list(s && s.titulaires, 11, 40), entraineur: clean(s && s.entraineur, 60) });
  return {
    id: it.id, sport_key: it.sport_key, competition: clean(it.sport_title, 80), home: clean(it.home, 60), away: clean(it.away, 60), t: it.t,
    compo_confirmee: d.compo_confirmee === true && web, web,
    domicile: side(d.domicile), exterieur: side(d.exterieur),
    surprises: list(d.surprises, 6, 160), absents: list(d.absents, 12, 120),
    forme: { domicile: clean(d.forme && d.forme.domicile, 5).toUpperCase(), exterieur: clean(d.forme && d.forme.exterieur, 5).toUpperCase() },
    points_cles: list(d.points_cles, 5, 180), avis: clean(d.avis, 600),
    cotes: od && od.cotes || [], winamax: !!(od && od.winamax), sources: src, cree: Date.now(),
  };
}

async function notify(udoc, title, body, url, tag) {
  let tokens = [...new Set(udoc.data().tokens || [])];
  if (!tokens.length) { console.log('Pas d\'appareil pour les notifications'); return; }
  const res = await admin.messaging().sendEachForMulticast({ tokens, data: { title, body, tag, url }, webpush: { headers: { Urgency: 'high', TTL: '3600' } } });
  const bad = [];
  res.responses.forEach((r, i) => { if (!r.success) { const c = r.error && r.error.code; console.log('Échec', c); if (/not-registered|invalid-registration|invalid-argument/.test(c || '')) bad.push(tokens[i]); } });
  if (bad.length) await udoc.ref.update({ tokens: FV.arrayRemove(...bad) });
}

async function runUser(udoc) {
  const fref = udoc.ref.collection('brief').doc('follow'), fs = await fref.get();
  if (!fs.exists) return;
  let items = (fs.data().items || []).filter(x => x && x.id && x.t);
  const now = Date.now(), keep = items.filter(x => now - x.t < 4 * 3600e3);
  if (keep.length !== items.length) { await fref.set({ items: keep }, { merge: true }); items = keep; }
  for (const it of items) {
    const left = it.t - now;
    if (left > 55 * MIN || left < -15 * MIN) continue;
    const bref = udoc.ref.collection('briefings').doc(String(it.id)), bs = await bref.get(), b = bs.exists ? bs.data() : null;
    if (b && (b.compo_confirmee || b.final)) continue;
    if (b && now - (b.essai || 0) < 9 * MIN) continue;
    const last = left < 25 * MIN;
    if (!GEM) { await bref.set({ id: it.id, home: it.home, away: it.away, t: it.t, erreur: 'Clé Gemini manquante dans les secrets GitHub (GEMINI_API_KEY).', final: true, cree: now }, { merge: true }); continue; }
    try {
      const od = b && b.cotes && b.cotes.length ? { winamax: b.winamax, cotes: b.cotes } : await odds(it);
      const br = await makeBriefing(it, od);
      br.essai = now;
      if (!br.compo_confirmee && !last) { await bref.set({ essai: now, cotes: br.cotes, winamax: br.winamax, attente: true }, { merge: true }); console.log('Compo pas encore confirmée, nouvel essai plus tard :', it.home, '–', it.away); continue; }
      br.final = true; br.attente = false;
      await bref.set(br);
      const c1 = br.cotes.slice(0, 3).map(c => `${c.label.replace(' gagne', '')} ${String(c.cote).replace('.', ',')}`).join(' · ');
      await notify(udoc, `⚽ ${br.home} – ${br.away} · ${heure(it.t)}`, `${br.compo_confirmee ? 'Compo officielle ✓' : 'Compo probable (non confirmée)'}${br.absents.length ? ' · ' + br.absents.length + ' absent(s)' : ''}${c1 ? ' · ' + c1 : ''}\n${br.avis.slice(0, 140)}`, APP + '#' + encodeURIComponent(it.id), 'brief-' + it.id);
      console.log('Briefing envoyé :', it.home, '–', it.away);
    } catch (e) {
      console.log('Briefing impossible', it.id, e.message);
      await bref.set({ id: it.id, home: it.home, away: it.away, t: it.t, essai: now, erreur: clean(e.message, 200), final: last, cree: now }, { merge: true });
    }
  }
}

(async () => {
  const users = await db.collection('users').get();
  for (const d of users.docs) { try { await runUser(d); } catch (e) { console.log('Erreur compte', d.id, e.message); } }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
