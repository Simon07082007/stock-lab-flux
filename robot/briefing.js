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
      const groups = m.key === 'h2h' ? [m.outcomes] : [...new Set(m.outcomes.map(o => o.point))].sort((x, y) => (x === 2.5 ? -1 : y === 2.5 ? 1 : 0)).slice(0, 1).map(p => m.outcomes.filter(o => o.point === p));
      for (const g of groups) {
        const others = books.filter(b => b !== wb).map(b => (b.markets || []).find(x => x.key === m.key)).filter(Boolean)
          .map(x => m.key === 'h2h' ? x.outcomes : x.outcomes.filter(o => o.point === g[0].point)).filter(x => x.length === g.length);
        const cons = g.map(o => { const ps = others.map(os => { const f = fair(os), i = os.findIndex(x => x.name === o.name); return i < 0 ? null : f[i]; }).filter(x => x != null); return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null; });
        const wf = fair(g);
        g.forEach((o, i) => {
          const p = cons[i] ?? wf[i];
          const label = m.key === 'totals' ? `${o.name === 'Over' ? 'Plus' : 'Moins'} de ${String(o.point).replace('.', ',')} ${/^(soccer|icehockey)/.test(it.sport_key) ? 'buts' : 'points'}` : /^draw$/i.test(o.name) ? 'Match nul' : `${o.name} gagne`;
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

const sportOf = k => /^basketball/.test(k || '') ? 'basket' : /^rugby/.test(k || '') ? 'rugby' : /^icehockey/.test(k || '') ? 'hockey' : 'foot';
const TIT = { foot: '11 titulaires', basket: '5 de départ', rugby: '15 titulaires', hockey: 'titulaires (gardien + 5)' };
const ORDRE = { foot: "DANS L'ORDRE : gardien, puis défenseurs de droite à gauche, puis milieux de droite à gauche, puis attaquants de droite à gauche, avec la formation correspondante (formation + 1 gardien = 11)", basket: 'meneur, arrière, ailier, ailier fort, pivot (formation vide)', rugby: 'du n°1 au n°15 (formation vide)', hockey: 'gardien puis joueurs (formation vide)' };

async function makeBriefing(it, od) {
  const sp = sportOf(it.sport_key);
  const cotes = od && od.cotes ? od.cotes.map(c => `${c.label} : ${c.cote} (chance selon le marché ${c.chance} %)`).join('\n') : 'non disponibles';
  const prompt = `Tu es un analyste sportif rigoureux et honnête. Nous sommes le ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })} (heure de Paris).
Match de ${sp} : ${it.home} – ${it.away} (${it.sport_title || ''}), début à ${heure(it.t)}.
1. Cherche sur le web la COMPOSITION OFFICIELLE de chaque équipe (publiée en général 1 h avant). Si elle n'est pas encore publiée ou introuvable, mets "compo_confirmee": false et donne la compo probable la plus citée. N'invente jamais un nom.
Donne les ${TIT[sp]} de chaque équipe ${ORDRE[sp]}.
2. Les absents (blessés, suspendus) et les surprises de la compo.
3. La forme : 5 derniers matchs de chaque équipe (V, N, D), du plus ancien au plus récent.
4. Le classement actuel de chaque équipe dans la compétition (ex. "3e, 34 pts"), et les 5 dernières confrontations directes (date, score).
5. Cotes Winamax actuelles :
${cotes}
6. Un avis court et honnête : ce que la compo et la forme changent, et si une cote paraît trop haute ou trop basse. Ne promets rien.
7. Ton pronostic du résultat : "1" (victoire ${it.home}), "N" (nul) ou "2" (victoire ${it.away}), avec ta confiance en %.
Réponds UNIQUEMENT avec un objet JSON valide, en français :
{"compo_confirmee":true,"domicile":{"formation":"4-3-3","titulaires":[],"entraineur":""},"exterieur":{"formation":"","titulaires":[],"entraineur":""},"surprises":[],"absents":["Nom (équipe) : raison"],"forme":{"domicile":"VNDVV","exterieur":"DDVNV"},"classement":{"domicile":"","exterieur":""},"confrontations":["12/10/2025 : A 2-1 B"],"points_cles":["3 à 5 faits courts"],"avis":"3 phrases maximum","prono":{"resultat":"1","confiance":55}}`;
  const { data: d, web, src } = await gemini(prompt);
  const side = s => ({ formation: clean(s && s.formation, 12), titulaires: list(s && s.titulaires, 15, 40), entraineur: clean(s && s.entraineur, 60) });
  const pr = d.prono || {}, res = /^[1N2]$/.test(String(pr.resultat || '').toUpperCase()) ? String(pr.resultat).toUpperCase() : '';
  return {
    id: it.id, sport_key: it.sport_key, competition: clean(it.sport_title, 80), home: clean(it.home, 60), away: clean(it.away, 60), t: it.t,
    compo_confirmee: d.compo_confirmee === true && web, web,
    domicile: side(d.domicile), exterieur: side(d.exterieur),
    surprises: list(d.surprises, 6, 160), absents: list(d.absents, 12, 120),
    forme: { domicile: clean(d.forme && d.forme.domicile, 5).toUpperCase(), exterieur: clean(d.forme && d.forme.exterieur, 5).toUpperCase() },
    classement: { domicile: clean(d.classement && d.classement.domicile, 40), exterieur: clean(d.classement && d.classement.exterieur, 40) },
    confrontations: list(d.confrontations, 5, 80),
    points_cles: list(d.points_cles, 5, 180), avis: clean(d.avis, 600),
    prono: res ? { resultat: res, confiance: Math.max(0, Math.min(100, Math.round(+pr.confiance || 0))) } : null,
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

// Équipes favorites : leurs matchs des 7 prochains jours sont suivis tout seuls (liste des matchs gratuite)
const EVCACHE = {};
async function eventsOf(sk) {
  if (EVCACHE[sk]) return EVCACHE[sk];
  try { EVCACHE[sk] = await getJSON(`https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sk)}/events?apiKey=${ODDS}&dateFormat=iso`); }
  catch (e) { console.log('Liste des matchs impossible', sk, e.message); EVCACHE[sk] = []; }
  return EVCACHE[sk];
}
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
async function syncTeams(fref, data) {
  const teams = data.teams || [];
  if (!teams.length || !ODDS || Date.now() - (data.teamsSync || 0) < 3 * 3600e3) return null;
  const items = [...(data.items || [])], have = new Set(items.map(x => x.id)), lim = Date.now() + 7 * 864e5;
  const keys = [...new Set(teams.flatMap(t => t.sports || []))];
  let added = 0;
  for (const sk of keys) {
    for (const e of await eventsOf(sk)) {
      const t = new Date(e.commence_time).getTime();
      if (t < Date.now() || t > lim || have.has(e.id)) continue;
      if (!teams.some(tm => [e.home_team, e.away_team].some(n => norm(n) === norm(tm.name)))) continue;
      items.push({ id: e.id, sport_key: e.sport_key, sport_title: e.sport_title || '', home: e.home_team, away: e.away_team, t, auto: true }); have.add(e.id); added++;
    }
  }
  await fref.set({ items, teamsSync: Date.now() }, { merge: true });
  if (added) console.log(added, 'match(s) ajouté(s) par les équipes favorites');
  return items;
}

// Score final et vérification du pronostic de l'IA
const SCORES = {};
async function scoresOf(sk) {
  if (SCORES[sk]) return SCORES[sk];
  try { SCORES[sk] = await getJSON(`https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sk)}/scores?apiKey=${ODDS}&daysFrom=3&dateFormat=iso`); }
  catch (e) { console.log('Scores impossibles', sk, e.message); SCORES[sk] = []; }
  return SCORES[sk];
}
async function checkScores(udoc) {
  if (!ODDS) return;
  const now = Date.now(), q = await udoc.ref.collection('briefings').where('t', '>', now - 3 * 864e5).get();
  for (const d of q.docs) {
    const b = d.data();
    if (!b.final || b.score || !b.sport_key || now - b.t < 2.5 * 3600e3) continue;
    if (now - (b.scoreTry || 0) < 60 * MIN) continue;
    const ev = (await scoresOf(b.sport_key)).find(x => x.id === String(b.id));
    if (!ev || !ev.completed || !ev.scores) { await d.ref.set({ scoreTry: now }, { merge: true }); continue; }
    const sc = n => +((ev.scores.find(s => s.name === n) || {}).score);
    const h = sc(ev.home_team), a = sc(ev.away_team);
    if (!isFinite(h) || !isFinite(a)) continue;
    const res = h > a ? '1' : h < a ? '2' : 'N';
    await d.ref.set({ score: { h, a, res }, prono_ok: b.prono ? b.prono.resultat === res : null }, { merge: true });
    console.log('Score enregistré', b.home, h, '-', a, b.away);
  }
}

// Résumé du matin (une fois par jour, entre 9 h et 11 h, heure de Paris)
async function morning(udoc, fref, data, items) {
  const p = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Paris' })), day = p.toISOString().slice(0, 10);
  if (p.getHours() < 9 || p.getHours() > 10 || data.daily === day) return;
  const end = new Date(p); end.setHours(23, 59, 59, 999);
  const offset = p.getTime() - Date.now(), today = items.filter(x => x.t > Date.now() && x.t + offset <= end.getTime()).sort((a, b) => a.t - b.t);
  await fref.set({ daily: day }, { merge: true });
  if (!today.length) return;
  await notify(udoc, `📅 ${today.length} match${today.length > 1 ? 's' : ''} suivi${today.length > 1 ? 's' : ''} aujourd'hui`, today.slice(0, 6).map(x => `${heure(x.t)} ${x.home} – ${x.away}`).join('\n'), APP + '#brief', 'daily-' + day);
}

async function runUser(udoc) {
  const fref = udoc.ref.collection('brief').doc('follow'), fs = await fref.get();
  if (!fs.exists) return;
  const data = fs.data();
  let items = (await syncTeams(fref, data)) || (data.items || []);
  items = items.filter(x => x && x.id && x.t);
  const now = Date.now(), keep = items.filter(x => now - x.t < 4 * 3600e3);
  if (keep.length !== items.length) { await fref.set({ items: keep }, { merge: true }); items = keep; }
  try { await morning(udoc, fref, data, items); } catch (e) { console.log('Résumé du matin impossible', e.message); }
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
      if (!br.compo_confirmee && !last) { await bref.set({ id: it.id, home: it.home, away: it.away, t: it.t, sport_key: it.sport_key, competition: it.sport_title || '', essai: now, cotes: br.cotes, winamax: br.winamax, attente: true }, { merge: true }); console.log('Compo pas encore confirmée, nouvel essai plus tard :', it.home, '–', it.away); continue; }
      br.final = true; br.attente = false;
      await bref.set(br);
      const c1 = br.cotes.slice(0, 3).map(c => `${c.label.replace(' gagne', '')} ${String(c.cote).replace('.', ',')}`).join(' · ');
      const ico = { foot: '⚽', basket: '🏀', rugby: '🏉', hockey: '🏒' }[sportOf(it.sport_key)];
      await notify(udoc, `${ico} ${br.home} – ${br.away} · ${heure(it.t)}`, `${br.compo_confirmee ? 'Compo officielle ✓' : 'Compo probable (non confirmée)'}${br.absents.length ? ' · ' + br.absents.length + ' absent(s)' : ''}${c1 ? ' · ' + c1 : ''}\n${br.avis.slice(0, 140)}`, APP + '#' + encodeURIComponent(it.id), 'brief-' + it.id);
      console.log('Briefing envoyé :', it.home, '–', it.away);
    } catch (e) {
      console.log('Briefing impossible', it.id, e.message);
      await bref.set({ id: it.id, home: it.home, away: it.away, t: it.t, sport_key: it.sport_key, competition: it.sport_title || '', essai: now, erreur: clean(e.message, 200), final: last, cree: now }, { merge: true });
    }
  }
  try { await checkScores(udoc); } catch (e) { console.log('Vérification des scores impossible', e.message); }
}

(async () => {
  const users = await db.collection('users').get();
  for (const d of users.docs) { try { await runUser(d); } catch (e) { console.log('Erreur compte', d.id, e.message); } }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
