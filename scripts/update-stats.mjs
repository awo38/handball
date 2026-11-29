// Liest für alle Ligen aus config.json die Spielberichte von handball4all
// und schreibt data/stats.json (Torschützen, 7m, Strafen, Spielverlauf).
// Aufruf: node scripts/update-stats.mjs
// QUICK=1: nur die aktuelle Spielwoche prüfen und nur fehlende Berichte laden (für die Spieltags-Schleife).
// Legt die Datei .watch an, solange heute ein Spiel läuft oder bald beginnt und sein Bericht noch fehlt.
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('./report-parser.js');
const API = 'https://spo.handball4all.de/service/if_g_json.php';
const REP = 'https://spo.handball4all.de/misc/sboPublicReports.php?sGID=';
const OUT = 'data/stats.json';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (handball-team-app; github actions)', 'Accept': '*/*' };

const inflate = async u => new Uint8Array(zlib.inflateSync(Buffer.from(u)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, type = 'json', tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return type === 'json' ? await r.json() : new Uint8Array(await r.arrayBuffer());
    } catch (e) { if (i === tries - 1) throw e; await sleep(1500 * (i + 1)); }
  }
}
const QUICK = process.env.QUICK === '1';
// Anstoß (Ortszeit Berlin) -> Zeitstempel
function kickoff(d, t){
  const a = /(\d+)\.(\d+)\.(\d+)/.exec(d || ''), b = /(\d+):(\d+)/.exec(t || '');
  if(!a) return null;
  const guess = Date.UTC(2000 + +a[3], a[2] - 1, +a[1], b ? +b[1] : 12, b ? +b[2] : 0);
  const loc = new Date(guess).toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' }).replace(' ', 'T') + 'Z';
  return guess - (Date.parse(loc) - guess);
}
const gamesOf = x => Array.isArray(x) ? x : (x?.games || []);
const parseDate = d => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(d || ''); return m ? new Date(2000 + +m[3], m[2] - 1, +m[1]) : null; };

// Kopie der handball4all-Daten (gleiches Format wie in der App), falls handball4all
// auf einem Gerät nicht erreichbar ist (z. B. mit iCloud Privat-Relay)
const tr = v => (v == null ? '' : String(v)).trim();
const compact = g => [String(g.gID), tr(g.gDate), tr(g.gTime), tr(g.gHomeTeam), tr(g.gGuestTeam), tr(g.gHomeGoals), tr(g.gGuestGoals),
  tr(g.gHomeGoals_1), tr(g.gGuestGoals_1), tr(g.gGymnasiumName), tr(g.gGymnasiumTown), tr(g.sGID), tr(g.gComment), tr(g.gNo),
  !!g.live, tr(g.gHomePoints), tr(g.gGuestPoints), tr(g.gGymnasiumStreet), tr(g.gReferee), tr(g.gToken), tr(g.gAppid)];
const headOf = b => ({name:tr(b.head.name), h1:tr(b.head.headline1), h2:tr(b.head.headline2), upd:tr(b.head.actualized), rep:tr(b.head.repURL), live:+b.head.live || 0});
const scoreOf = b => (b.content.score || []).map(s => [s.tabScore, String(s.tabTeamID), tr(s.tabTeamname), s.numPlayedGames, s.numWonGames, s.numEqualGames, s.numLostGames, s.numGoalsShot, s.numGoalsGot, s.pointsPlus, s.pointsMinus]);
async function writeMirror(key, raw){
  const f = `data/h4a/${key}.json`;
  let old = null; try { old = JSON.parse(await fs.readFile(f, 'utf8')); } catch {}
  const same = old && JSON.stringify({ ...old, fetched: 0 }) === JSON.stringify({ ...raw, fetched: 0 });
  if (same) return;
  await fs.mkdir('data/h4a', { recursive: true });
  await fs.writeFile(f, JSON.stringify(raw));
}
async function readMirror(key){ try { return JSON.parse(await fs.readFile(`data/h4a/${key}.json`, 'utf8')); } catch { return null; } }

const cfg = JSON.parse(await fs.readFile('config.json', 'utf8'));
let prev = { leagues: {} };
try { prev = JSON.parse(await fs.readFile(OUT, 'utf8')); } catch {}

const out = { updated: Date.now(), leagues: {} };
let fetched = 0, reused = 0, failed = 0, pending = [];

for (const lg of cfg.leagues) {
  const key = `${lg.og}-${lg.lId}`;
  const url = ct => `${API}?ca=0&cl=${lg.lId}&cmd=ps&og=${lg.og}${ct ? '&ct=' + ct : ''}`;
  const old = (prev.leagues[key] && prev.leagues[key].reports) || {};
  const reports = {};
  let base;
  try { base = (await get(url()))[0]; } catch (e) { console.error(`Liga ${key}: ${e.message}`); if (prev.leagues[key]) out.leagues[key] = prev.leagues[key]; continue; }
  const games = {};
  for (const g of gamesOf(base.content.actualGames)) {
    const k = kickoff(g.gDate, g.gTime);
    if (g.sGID && String(g.sGID) !== '0') games[g.gID] = { sgid: String(g.sGID), date: parseDate(g.gDate) };
    // Spiel läuft gleich / gerade / ist vorbei, aber der Bericht fehlt noch
    if (k && Date.now() > k - 150 * 60e3 && Date.now() < k + 4 * 3600e3) pending.push({ key, gid: String(g.gID), sgid: String(g.sGID || '0'), name: `${g.gHomeTeam} – ${g.gGuestTeam}`.replace(/\s+/g, ' ') });
  }
  const teams = (base.content.teamsList || []).map(t => [String(t.teamID), tr(t.teamName)]);
  const mirror = QUICK ? await readMirror(key) : null;
  const all = mirror ? Object.fromEntries(mirror.games.map(g => [g[0], g])) : {}, alias = mirror ? mirror.alias : {};
  let teamsOk = !!mirror;
  if (!QUICK) for (const t of base.content.teamsList || []) {
    try {
      const j = (await get(url(t.teamID)))[0];
      const list = Array.isArray(j.content.futureGames) ? j.content.futureGames : (j.content.futureGames?.games || []);
      const cnt = {};
      for (const g of list) {
        if (g.sGID && String(g.sGID) !== '0') games[g.gID] = { sgid: String(g.sGID), date: parseDate(g.gDate) };
        all[g.gID] = compact(g);
        cnt[tr(g.gHomeTeam)] = (cnt[tr(g.gHomeTeam)] || 0) + 1; cnt[tr(g.gGuestTeam)] = (cnt[tr(g.gGuestTeam)] || 0) + 1;
      }
      const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
      if (top) alias[String(t.teamID)] = top[0];
      teamsOk = true;
    } catch (e) { console.error(`Team ${t.teamID}: ${e.message}`); }
  }
  for (const g of [...gamesOf(base.content.actualGames), ...gamesOf(base.content.futureGames)]) all[g.gID] = compact(g);
  if (teamsOk) await writeMirror(key, { key, fetched: Date.now(), head: headOf(base), teams, alias,
    comments: (base.content.scoreComments || []).map(s => tr(s).replace(/<br>.*/, '')), score: scoreOf(base), games: Object.values(all) });
  const recent = Date.now() - 7 * 864e5;
  for (const [gid, g] of Object.entries(games)) {
    const o = old[gid];
    if (o && o.sgid === g.sgid && (QUICK || (g.date && g.date.getTime() < recent))) { reports[gid] = o; reused++; continue; }
    try {
      const bytes = await get(REP + g.sgid, 'bin');
      const r = await P.parseReport(bytes, inflate);
      reports[gid] = { ...P.compactReport(r), sgid: g.sgid };
      fetched++;
      await sleep(300);
    } catch (e) {
      failed++; console.error(`Bericht ${gid}/${g.sgid}: ${e.message}`);
      if (o) reports[gid] = o;
    }
  }
  // im QUICK-Modus nur die aktuelle Woche geprüft: alle übrigen Berichte übernehmen
  if (QUICK) for (const [gid, o] of Object.entries(old)) if (!reports[gid]) reports[gid] = o;
  out.leagues[key] = { name: (base.head.name || '').trim(), reports };
  console.log(`${key} ${out.leagues[key].name}: ${Object.keys(reports).length} Berichte`);
}

// Spieltags-Schleife: weiterlaufen, solange ein Bericht von heute fehlt
const waiting = pending.filter(p => !(out.leagues[p.key]?.reports || {})[p.gid]);
if (waiting.length) { await fs.writeFile('.watch', waiting.map(p => p.name).join('\n')); console.log(`warte auf ${waiting.length} Bericht(e): ${waiting.map(p => p.name).join(', ')}`); }
else await fs.rm('.watch', { force: true });

// nur schreiben, wenn sich inhaltlich etwas geändert hat
const strip = o => JSON.stringify(o.leagues);
if (strip(out) !== strip(prev)) {
  await fs.mkdir('data', { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(out));
  console.log(`geschrieben: ${fetched} neu, ${reused} übernommen, ${failed} Fehler`);
} else console.log(`unverändert (${fetched} geprüft, ${reused} übernommen)`);
