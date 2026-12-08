#!/usr/bin/env node
// Claude Wrapped: reads your local Claude Code history and builds a
// Wrapped-style story page. Everything stays on this computer.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--chat <claude.ai export .zip or folder>] [--out <dir>] [--no-open]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { scanChatExport } from './chat-export.mjs';
import { categorize, inputMs, promptParts } from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'claude-wrapped'))));
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// ---------- find transcripts ----------
const projectsDir = path.join(CLAUDE_DIR, 'projects');
if (!fs.existsSync(projectsDir) && !CHAT) {
  log(`No Claude Code history found at ${projectsDir}. Run some Claude Code sessions first, or pass --chat <your claude.ai export zip>.`);
  process.exit(2);
}
function walk(dir, out) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl')) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= YEAR) out.push({ p, size: st.size }); } catch {}
    }
  }
  return out;
}
const groups = [];
for (const d of (fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir, { withFileTypes: true }) : [])) {
  if (!d.isDirectory()) continue;
  const files = walk(path.join(projectsDir, d.name), []);
  if (files.length) groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) });
}
// The Claude desktop app keeps its own records: Cowork tasks have their own transcripts, and the
// Code tab keeps a small file per session that outlives the 30-day transcript cleanup.
const APP_DIR = [
  process.env.CLAUDE_APP_DIR,
  process.platform === 'darwin' && path.join(os.homedir(), 'Library', 'Application Support', 'Claude'),
  process.platform === 'win32' && process.env.APPDATA && path.join(process.env.APPDATA, 'Claude'),
  process.platform === 'linux' && path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Claude'),
].find(d => d && fs.existsSync(d)) || null;
if (APP_DIR) {
  const cowork = walk(path.join(APP_DIR, 'local-agent-mode-sessions'), []).filter(f => /[\\/]\.claude[\\/]projects[\\/]/.test(f.p));
  if (cowork.length) groups.push({ files: cowork, size: cowork.reduce((a, f) => a + f.size, 0) });
}
const totalFiles = groups.reduce((a, g) => a + g.files.length, 0);
const totalBytes = groups.reduce((a, g) => a + g.size, 0);
if (totalFiles) log(`Claude Wrapped ${YEAR}: reading ${totalFiles} session files (${(totalBytes / 1e9).toFixed(2)} GB) from ${projectsDir}`);
const noHistory = () => {
  log(`\nNo Claude Code sessions from ${YEAR} were found on this computer, so there's nothing to wrap yet.`);
  log(`Use Claude Code for a few days and run this again. Older years: add --year ${YEAR - 1}. Claude app user? Export your data from claude.ai (Settings > Privacy > Export data) and add --chat <the zip>.`);
  process.exit(2);
};
if (!totalFiles && !CHAT) noHistory();

// ---------- scan in parallel (one project folder never splits across workers) ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, groups.length));
const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
groups.sort((a, b) => b.size - a.size);
for (const g of groups) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files.map(f => f.p)); b.size += g.size; }

// history.jsonl knows how each prompt was made (typed characters, pictures, pastes): index it by session for the scan.
const HIST = [];
try { for (const l of fs.readFileSync(path.join(CLAUDE_DIR, 'history.jsonl'), 'utf8').split('\n')) { if (!l) continue; try { const o = JSON.parse(l); if (o.timestamp && new Date(o.timestamp).getFullYear() === YEAR) HIST.push(o); } catch {} } } catch {}
const histIdx = {};
for (const o of HIST) if (o.sessionId) { const pp = promptParts(o.display); (histIdx[o.sessionId] ||= []).push([o.timestamp, pp.typed, pp.images, pp.pastes]); }

const t0 = Date.now();
let doneFiles = 0, lastPct = 0;
const wall = new Uint8Array(367 * 1440);
const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR, hist: Object.fromEntries(b.files.map(f => [path.basename(f, '.jsonl'), histIdx[path.basename(f, '.jsonl')]]).filter(([, v]) => v)) } });
  w.on('message', m => {
    if (m.progress) {
      doneFiles++;
      const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
      if (pct > lastPct) { lastPct = pct; log(`  ${pct}%`); }
    } else if (m.done) { for (let i = 0; i < wall.length; i++) wall[i] |= m.minuteMap[i]; resolve(m.done); }
  });
  w.on('error', reject);
})));
if (totalFiles) log(`  scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- merge ----------
function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b; }
      }
    }
  }
  return acc;
}
const A = parts.reduce(mergeAgg, {});
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};

// ---------- older activity Claude Code keeps outside transcripts ----------
// history.jsonl (typed prompts) and stats-cache.json (/stats daily totals) often reach further back.
const pad = n => (n < 10 ? '0' + n : '' + n);
const knownSessions = new Set(groups.flatMap(g => g.files.map(f => path.basename(f.p, '.jsonl'))));
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
let extraDays = 0, extraPrompts = 0;
// Prompts whose session transcript is gone: time from how the prompt was made plus this person's own
// measured average of Claude's work per prompt.
const transcriptSessions = new Set(knownSessions);
const claudePerPromptMs = A.humanTurns >= 50 ? A.claudeTurnMs / A.humanTurns : 3 * 60000;
const histSessions = {};
for (const o of HIST) {
  if (o.sessionId && transcriptSessions.has(o.sessionId)) continue;
  const t = String(o.display || '').trim();
  if (!t || t.startsWith('/') && !t.includes(' ')) continue; // bare commands like /login
  const d = new Date(o.timestamp), k = dayKey(d);
  if (!o.sessionId && transcriptDays.has(k)) continue;
  if (o.sessionId) knownSessions.add(o.sessionId);
  const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
  dd.prompts++; A.prompts++; extraPrompts++;
  A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
  if (!A.firstPrompt || d.getTime() < A.firstPrompt.ts) A.firstPrompt = { ts: d.getTime(), text: t.replace(/\s+/g, ' ').slice(0, 160), project: o.project ? path.basename(o.project) : null };
  const hsn = (histSessions[o.sessionId || k] ||= { cwd: o.project || null, items: [] });
  hsn.items.push([o.timestamp, inputMs(promptParts(o.display))]);
  if (hsn.items.length <= 3) hsn.text = (hsn.text || '') + ' ' + t.slice(0, 1500);
}
log(`  history-only prompts: ${extraPrompts}, Claude ${(claudePerPromptMs / 60000).toFixed(1)} min per prompt (measured over ${A.humanTurns} prompts), input ${(A.inputMs / Math.max(1, A.humanTurns) / 60000).toFixed(1)} min`);
const Y0m = Math.floor(new Date(YEAR, 0, 1).getTime() / 60000);
for (const h of Object.values(histSessions)) {
  h.items.sort((a, b) => a[0] - b[0]);
  const ranges = []; let mins = 0;
  for (let i = 0; i < h.items.length; i++) {
    const [ts, inMs] = h.items[i], next = h.items[i + 1]?.[0] ?? Infinity;
    // Typing before the prompt, then Claude's usual work, cut short if the next prompt came sooner.
    const a = Math.floor((ts - inMs) / 60000), mid = Math.floor(ts / 60000), z = Math.floor(Math.min(ts + claudePerPromptMs, next) / 60000);
    A.extraClaudeMs += Math.max(0, Math.min(claudePerPromptMs, next - ts));
    for (let m = a; m <= z; m++) { const i = m - Y0m; if (i >= 0 && i < wall.length) wall[i] |= m < mid ? 1 : 2; }
    const r = ranges.at(-1); if (r && a <= r[1] + 1) r[1] = Math.max(r[1], z); else ranges.push([a, z]);
  }
  for (const [a, z] of ranges) { mins += z - a + 1; const dd = A.days[dayKey(new Date(a * 60000))]; if (dd) dd.minutes += z - a + 1; }
  const st = h.items[0][0], sd = new Date(st);
  for (const k of new Set(h.items.map(x => dayKey(new Date(x[0]))))) A.days[k].sessions++;
  A.sessions.push({ project: h.cwd ? path.basename(h.cwd) : 'unknown', cwd: h.cwd, start: st, end: h.items.at(-1)[0], activeMin: mins, prompts: h.items.length, msgs: 0, tokens: 0,
    entry: 'history', cat: categorize(h.text || ''), weekday: sd.getDay(), ranges, dirs: {} });
}
try {
  const sc = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'stats-cache.json'), 'utf8'));
  for (const a of sc.dailyActivity || []) {
    if (!a.date?.startsWith(String(YEAR)) || transcriptDays.has(a.date) || A.days[a.date]?.prompts) continue;
    const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; A.extraSessions = (A.extraSessions || 0) + a.sessionCount; }
    if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
  }
} catch {}
// Desktop app Code-tab sessions whose transcript is gone: dates, turns, model and folder survive.
let appSessions = 0;
const inputShare = A.humanTurnMs > 0 ? Math.max(0, Math.min(1, 1 - A.claudeTurnMs / A.humanTurnMs)) : 0.2;
const perTurnMin = A.humanTurns >= 50 ? Math.max(1, Math.min(10, A.humanTurnMs / A.humanTurns / 60000)) : 3; // measured: input + Claude's work
if (APP_DIR) {
  const metas = [];
  const walkMeta = (dir, depth) => { let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory() && depth < 3) walkMeta(p, depth + 1); else if (e.isFile() && e.name.endsWith('.json')) metas.push(p); } };
  walkMeta(path.join(APP_DIR, 'claude-code-sessions'), 0);
  for (const f of metas) {
    let m; try { m = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const id = m.cliSessionId || String(m.sessionId || '').replace(/^local_/, '');
    if (!id || knownSessions.has(id)) continue;
    knownSessions.add(id);
    const start = Number(m.createdAt), end = Math.max(start, Number(m.lastActivityAt) || start);
    if (!start || new Date(start).getFullYear() !== YEAR) continue;
    const turns = Math.max(1, Number(m.completedTurns) || 1);
    // This person's own average time per prompt, measured on the transcripts, never longer than the session lasted.
    const activeMin = Math.round(Math.min((end - start) / 60000 + 1, turns * perTurnMin));
    const sd = new Date(start), k = dayKey(sd);
    const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
    dd.prompts += turns; dd.msgs += turns; dd.sessions++; dd.minutes += activeMin;
    const ek = dayKey(new Date(end));
    if (ek !== k && new Date(end).getFullYear() === YEAR) { const de = (A.days[ek] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true }); de.msgs ||= 1; }
    A.prompts += turns; A.assistantTurns = (A.assistantTurns || 0) + turns;
    A.hours[sd.getHours()] += turns; A.weekdays[sd.getDay()] += turns;
    if (m.model) (A.models[m.model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }).msgs += turns;
    const i0 = Math.max(0, Math.floor((start - new Date(YEAR, 0, 1).getTime()) / 60000));
    const youMin = Math.round(activeMin * inputShare);
    A.extraClaudeMs += (activeMin - youMin) * 60000;
    for (let i = i0; i < Math.min(wall.length, i0 + activeMin); i++) wall[i] |= i - i0 < youMin ? 1 : 2;
    A.sessions.push({ project: m.cwd ? path.basename(m.cwd) : 'Claude app', cwd: m.cwd || null, start, end, activeMin, prompts: turns, msgs: turns, tokens: 0,
      entry: 'claude-desktop', cat: categorize(String(m.title || '')), weekday: sd.getDay() });
    appSessions++;
  }
  if (appSessions) log(`  desktop app: ${appSessions} more Code sessions from the app's own records (${perTurnMin.toFixed(1)} min per prompt, measured)`);
}
for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;
// Claude Code coverage, before chats fill in the rest of the year.
const codeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();

// ---------- claude.ai chat export (optional) ----------
let chat = null;
if (CHAT) {
  try {
    const t1 = Date.now();
    const r = scanChatExport(CHAT, YEAR);
    if (!r.chat.conversations) {
      // The file was read but nothing in it was usable: say why instead of building an empty chat slide.
      const sn = r.seen, yrs = Object.keys(sn.years).sort().reverse();
      if (!sn.conversations) log(`\nThe chat export has no conversations in it.`);
      else if (!sn.inYear && yrs.length) log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats, but none from ${YEAR}. It has chats from ${yrs.join(', ')}. Try --year ${yrs[0]}.`);
      else {
        log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats and ${sn.messages.toLocaleString()} messages, but none could be read as your prompts. The export format may have changed.`);
        log(`  chat fields: ${(sn.convKeys || []).join(', ') || 'none'}`);
        log(`  message fields: ${(sn.msgKeys || []).join(', ') || 'none'}`);
      }
      throw new Error('nothing to add from it');
    }
    mergeAgg(A, r.agg);
    for (let i = 0; i < wall.length; i++) wall[i] |= r.minuteMap[i];
    chat = r.chat;
    log(`  chat export: ${chat.conversations.toLocaleString()} chats from ${YEAR} read in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  } catch (e) {
    log(`\nCouldn't read the chat export: ${e.message}`);
    if (!totalFiles) process.exit(2);
    log('Continuing with your Claude Code history only.');
  }
}
if (!A.prompts) noHistory();

// ---------- models & value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const s = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
  m = s.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
  if (m) return { family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  return { family: 'other', ver: 0, name: id };
}
// USD per million tokens: [input, output, cache read]. Cache writes are billed at 1.25x input.
function price(family, v) {
  switch (family) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : v >= 5.1 ? [10, 50, 0.25] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    default: return [3, 15, 0.3];
  }
}
const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm.family, pm.ver);
  const cost = (m.input * pi + m.output * po + m.cacheRead * pr + m.cacheWrite * pi * 1.25) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + m.cacheWrite; r.output += m.output; r.usd += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- days, streaks, time ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0); // Claude-time, parallel sessions add up
let wallMinutes = 0; const wallByDay = {};
const Y0 = new Date(YEAR, 0, 1).getTime();
// Your part: minutes when only you were at it (reading, writing). Claude's part: the rest, so the two add up to the total.
let youMinutes = 0;
for (let i = 0; i < wall.length; i++) if (wall[i] === 1) youMinutes++;
for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
// Longest sitting: one stretch at the computer, split wherever the session went quiet for over 30 minutes
// (a session left open for days is several sittings, not one).
let longestSession = null;
for (const s of sessionsMain) {
  if (!s.ranges || !s.ranges.length) continue; // app-only records have no timeline to find a sitting in
  const rs = s.ranges;
  let cur = null;
  const close = () => { if (cur && (!longestSession || cur.activeMin > longestSession.activeMin)) longestSession = cur; };
  for (const [a, z] of rs) {
    if (!cur || a - cur.endMin > 30) { close(); cur = { session: s, start: a * 60000, endMin: z, activeMin: 0, prompts: 0 }; }
    cur.activeMin += z - a + 1; cur.endMin = z;
  }
  close();
}
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- projects, use cases, tools ----------
// A project is the folder the work happened in. Sessions started in a parent folder (home, iCloud Drive,
// a folder that only holds other projects) are credited to the subfolder whose files they touched most.
const SEP = '\u0000';
const kids = {}, direct = {};
for (const s of sessionsMain) for (const [k, n] of Object.entries(s.dirs || {})) {
  const parts = k.split(SEP);
  for (let i = 1; i <= parts.length; i++) {
    const parent = parts.slice(0, i).join(SEP);
    if (i < parts.length) (kids[parent] ||= new Set()).add(parts[i]);
    else direct[parent] = (direct[parent] || 0) + n;
  }
}
const homeDir = os.homedir(), iCloudDir = path.join(homeDir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
const GENERIC = /^(desktop|documents|downloads|projects|projekty|developer|dev|code|repos|sites|work|src|github|outputs)$/i;
// Per folder: how many of its subfolders each session touched. A folder that only holds projects is one
// where each session works in a single subfolder; a project's own subfolders get touched together.
const spread = {};
for (const s of sessionsMain) { const seen = {};
  for (const k of Object.keys(s.dirs || {})) { const parts = k.split(SEP); for (let i = 1; i < parts.length; i++) (seen[parts.slice(0, i).join(SEP)] ||= new Set()).add(parts[i]); }
  for (const [k, set] of Object.entries(seen)) { const x = (spread[k] ||= { sessions: 0, kids: 0 }); x.sessions++; x.kids += set.size; } }
const fixedContainer = full => full === homeDir || full === iCloudDir || GENERIC.test(path.basename(full));
const learnedContainer = key => { const ch = kids[key]?.size || 0, sp = spread[key];
  const tot = Object.entries(direct).filter(([k]) => k === key || k.startsWith(key + SEP)).reduce((a, [, n]) => a + n, 0);
  return ch >= 6 && (direct[key] || 0) <= tot * 0.05 && sp && sp.sessions >= 4 && sp.kids / sp.sessions <= 1.5; };
// Only one learned level, right under home or iCloud Drive (a workspace like "~/clients"); below that a folder is a project.
const isContainer = key => { const parts = key.split(SEP); const full = path.join(...parts);
  if (fixedContainer(full)) return true;
  return parts.length === 2 && fixedContainer(parts[0]) && learnedContainer(key); };
const MISC = '__misc__'; // work in a folder that only holds other projects, touching none of them
const keyOf = full => { full = path.resolve(full); const base = (full + path.sep).startsWith(iCloudDir + path.sep) ? iCloudDir : (full + path.sep).startsWith(homeDir + path.sep) ? homeDir : null;
  return base ? [base, ...path.relative(base, full).split(path.sep).filter(Boolean)].join(SEP) : full; };
// Work started in a folder that only holds other projects, and that touched no project folder.
const fallback = s => !s.cwd || s.project === 'Claude app' || isContainer(keyOf(s.cwd)) ? MISC : (s.project || MISC);
function resolveProject(s) {
  const dirs = Object.entries(s.dirs || {});
  if (!dirs.length) return fallback(s);
  // Walk down from the most-touched base while the current folder only holds other projects.
  const total = dirs.reduce((a, [, n]) => a + n, 0);
  let key = null;
  for (let depth = 1; depth <= 4; depth++) {
    const tally = {};
    for (const [k, n] of dirs) { const parts = k.split(SEP); if (parts.length < depth) continue; const kk = parts.slice(0, depth).join(SEP); tally[kk] = (tally[kk] || 0) + n; }
    const best = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
    if (!best || best[1] < total * 0.4) break;
    key = best[0];
    if (!isContainer(key)) break;
  }
  if (!key || isContainer(key)) return fallback(s);
  return path.basename(path.join(...key.split(SEP))).trim() || s.project || 'unknown';
}
const COWORK = /[\\/]local-agent-mode-sessions[\\/]/;
const projMap = {};
for (const s of sessionsMain) {
  let name = resolveProject(s);
  if (s.cwd && COWORK.test(s.cwd) && (name === 'outputs' || name === s.project)) name = 'Cowork';
  s.project = name;
  const p = (projMap[name] ||= { name, minutes: 0, claudeMinutes: 0, sessions: 0, prompts: 0, ranges: [] });
  p.claudeMinutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
  if (s.ranges) p.ranges.push(...s.ranges); else p.ranges.push([Math.floor(s.start / 60000), Math.floor(s.start / 60000) + s.activeMin]);
}
// Real time per project: overlapping sessions in the same project count once.
for (const p of Object.values(projMap)) {
  p.ranges.sort((a, b) => a[0] - b[0]); let m = 0, cur = null;
  for (const r of p.ranges) { if (cur && r[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], r[1]); else { if (cur) m += cur[1] - cur[0] + 1; cur = [...r]; } }
  if (cur) m += cur[1] - cur[0] + 1;
  p.minutes = m; delete p.ranges;
}
const projects = Object.values(projMap).filter(p => p.name !== 'unknown')
  .sort((a, b) => (a.name === MISC) - (b.name === MISC) || b.minutes - a.minutes || b.prompts - a.prompts);
const caseMap = {};
for (const s of sessionsMain) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
// Shares are of the work that could be put in a genre, so they add up to 100%.
const caseTotal = Object.values(caseMap).filter(c => c.name !== 'Everything else').reduce((a, c) => a + c.prompts, 0) || 1;
const useCases = Object.values(caseMap).filter(c => c.name !== 'Everything else').sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- percentile (estimate) ----------
// Benchmark: Anthropic's Claude Code cost docs say the average is about $13 per developer per
// active day, under $30 for 90% of users. Modeled as a log-normal with median $8.33, sigma 1.0.
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / tokenDays;
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const BUCKETS = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const topPct = BUCKETS.find(b => topRaw <= b) ?? null;

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;
const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 3),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 25),
  speed: clamp(sessionsN / activeDaysN / 8),
};
const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'You came to build, and you built a lot.', desc: 'Most of your Claude time went into making things: new files, big edits, whole systems. You think in blueprints and let Claude lay the bricks.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and Claude were shipping.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Coffee, then Claude.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Why do it alone when you can run a team?', desc: 'You spun up subagents like a manager with an unlimited hiring budget. You run Claude like a team, not a chat.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'If it is not committed, it did not happen.', desc: 'Your sessions end in commits. You treat Claude as a teammate who has to get things out the door.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'You built the tools that build the things.', desc: 'Skills, slash commands, and connectors run your workflow. You have turned Claude into your own custom machine.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Your keyboard has a voice.', desc: 'Scripts, posts, emails, and outlines. Claude was your writing partner more than your coding partner.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'A new project every time you blink.', desc: 'You bounced across more projects than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];
const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Builder', 'You write more than you read.'], R: ['Reader', 'You explore before you touch anything.'],
  D: ['Delegator', 'You hand work to subagents.'], S: ['Solo', 'You and Claude, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'],
  M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'],
};

// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  // A real first name: the computer account's full name first, then git, skipping handles like "user-team" or "dev42".
  const firstOk = s => { const w = String(s || '').trim().split(/\s+/)[0]; return /^[\p{L}][\p{L}'.]{1,20}$/u.test(w) ? w : null; };
  const sh = c => { try { return execSync(c, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };
  name = firstOk(process.platform === 'darwin' ? sh('id -F') : process.platform === 'win32' ? '' : (sh('getent passwd "$(id -un)"').split(':')[4] || '').split(','
)[0]) || firstOk(sh('git config --global user.name'));
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const firstDay = activeDayKeys[0] || null;
const yearStart = `${YEAR}-01-01`;
const codeFirstDay = codeDayKeys[0] || null;
// When this person started with Claude on this computer: the earliest trace any local record keeps
// (typed prompts, desktop app sessions, transcripts, or the day the Claude folders were created).
let deviceStart = Infinity;
const seeTs = t => { t = Number(t); if (t > 1e12 && t < Date.now() + 864e5 && t < deviceStart) deviceStart = t; };
try { for (const l of fs.readFileSync(path.join(CLAUDE_DIR, 'history.jsonl'), 'utf8').split('\n')) { const m = l.match(/"timestamp":(\d{13})/); if (m) { seeTs(m[1]); break; } } } catch {}
for (const d of [CLAUDE_DIR, APP_DIR, projectsDir]) { try { if (d) seeTs(fs.statSync(d).birthtimeMs); } catch {} }
if (APP_DIR) { try { for (const org of fs.readdirSync(path.join(APP_DIR, 'claude-code-sessions'))) for (const ws of fs.readdirSync(path.join(APP_DIR, 'claude-code-sessions', org))) for (const f of fs.readdirSync(path.join(APP_DIR, 'claude-code-sessions', org, ws))) { try { seeTs(JSON.parse(fs.readFileSync(path.join(APP_DIR, 'claude-code-sessions', org, ws, f), 'utf8')).createdAt); } catch {} } } catch {} }
for (const g of groups) for (const f of g.files) { try { seeTs(fs.statSync(f.p).birthtimeMs); } catch {} }
if (A.firstPrompt) seeTs(A.firstPrompt.ts);
const deviceSince = Number.isFinite(deviceStart) ? dayKey(new Date(deviceStart)) : null;
const coverageGap = codeFirstDay ? Math.round((new Date(codeFirstDay) - new Date(yearStart)) / 864e5) : 0;

const data = {
  version: 1, year: YEAR, name, generatedAt: new Date().toISOString(),
  coverage: { deviceSince, firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay, partial: coverageGap > 20, fromHistoryDays: extraDays, files: totalFiles, chat: !!chat },
  totals: {
    sessions: sessionsMain.length + (A.extraSessions || 0), prompts: A.prompts || 0, replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60),
    // Claude's own working time: every session and subagent counted, so side-by-side work adds up.
    claudeWorkHours: Math.round((A.claudeTurnMs + A.extraClaudeMs + A.subagentMs) / 3600000), subagentHours: Math.round(A.subagentMs / 3600000), minutes: Math.round(wallMinutes), claudeHours: Math.round(activeMinutes / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
    versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession,
    chats: chat?.conversations || 0, codeSessions: sessionsMain.filter(s => s.entry !== 'claude.ai').length,
  },
  chat,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6),
  projects: projects.slice(0, 5).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts })),
  skills: top(A.skills, 5), slash: top(A.slash, 5), skillsTotal: Object.values(A.skills || {}).reduce((a, b) => a + b, 0), tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5), agentTypes: top(A.agentTypes, 5),
  langs, useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: longestSession ? { project: longestSession.session.project, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
    sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
    questions: A.questions || 0, wow: A.wow || 0,
  },
  firstPrompt: A.firstPrompt ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project } : null,
  entrypoints: A.entrypoints || {},
  lang: (v => (v === 'en' ? 'en' : 'cs'))(arg('lang', 'cs')),
  rate: (v => (Number(v) > 0 ? Number(v) : null))(arg('rate', null)), // hourly rate for the "what it was worth" slide

  gender: (v => (v === 'f' || v === 'm' ? v : null))(arg('gender', null)),
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp.name,
    code, legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Builder', value: traits.build }, { label: 'Night owl', value: traits.night },
      { label: 'Delegator', value: traits.delegate }, { label: 'Marathoner', value: traits.marathon },
    ] },
};

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const b64 = f => fs.readFileSync(path.join(SKILL, 'assets', f)).toString('base64');
const html = tpl
  .replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
  .replaceAll('__DS_ICON__', 'data:image/png;base64,' + b64('ds-ikona.png'));
const htmlPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${t.prompts.toLocaleString()} prompts, ${t.activeHours.toLocaleString()} hours, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
if (chat) log(`Claude app: ${chat.conversations.toLocaleString()} chats, ${chat.messages.toLocaleString()} messages, ${chat.artifacts} artifacts.`);
if (data.coverage.partial) log(`Note: your Claude Code history starts ${codeFirstDay}. Claude Code deletes transcripts after 30 days unless cleanupPeriodDays is raised.`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
