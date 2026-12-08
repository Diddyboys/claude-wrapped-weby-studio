// Claude Wrapped: scans a batch of Claude Code session transcripts (.jsonl)
// and returns mergeable aggregates. Runs in a worker thread. Read-only.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { GAP_CAP_MS, THINK_CAP_MS, inputMs, promptParts, categorize, dayKey, inc, wordCount, newAgg, scorePrompt, scoreReply } from './common.mjs';

const { files, year, hist = {} } = workerData;

const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};

const BUILTIN_SLASH = new Set(['/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status',
  '/exit', '/quit', '/memory', '/permissions', '/doctor', '/init', '/mcp', '/hooks', '/agents', '/context', '/usage', '/rewind',
  '/effort', '/fast', '/vim', '/theme', '/terminal-setup', '/ide', '/add-dir', '/export', '/bug', '/feedback', '/release-notes',
  '/statusline', '/upgrade', '/plugin', '/plugins', '/output-style', '/todos', '/tasks', '/bashes', '/privacy-settings', '/rename',
  '/stats', '/insights', '/goal', '/loop', '/sandbox', '/btw', '/copy', '/skills', '/remote-control', '/install-github-app']);

const A = newAgg();
A.skills ||= {};

// Skill names as people know them: no plugin prefix, the two Chrome skills counted as one.
const SKILL_ALIAS = { 'claude-in-chrome': 'chrome-browser' };
const skillName = n => { const b = String(n).replace(/^\//, '').split(':').pop().trim(); return SKILL_ALIAS[b] || b; };
// A connector whose tools are only used the way its skill teaches counts as that skill.
const MCP_SKILL = { 'claude-in-chrome': 'chrome-browser', 'Claude_Browser': 'built-in-browser', 'computer-use': 'computer-use' };
const SKILL_PATH = /[\\/]skills[\\/](?:synced[\\/][^\\/]+[\\/])?([A-Za-z0-9][\w.-]*)[\\/]/;
const YEAR_START = new Date(year, 0, 1).getTime();
const minuteMap = new Uint8Array(367 * 1440); // wall-clock minutes with any session active
// Bit 1: the person reading and writing; bit 2: Claude working on their prompt.
const markMinutes = (from, to, bit = 2) => {
  let a = Math.max(0, Math.floor((from - YEAR_START) / 60000)), b = Math.min(minuteMap.length - 1, Math.floor((to - YEAR_START) / 60000));
  for (let i = a; i <= b; i++) minuteMap[i] |= bit;
};
const seenMsgIds = new Set();
const seenPrompts = new Set();
const fileSet = new Set();

const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });

function projectName(cwd) {
  if (!cwd) return null;
  // Worktrees live under <repo>/.claude/worktrees/<name>; credit the repo.
  const root = cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
  return path.basename(root).replace(/[-_][0-9a-f]{6,}$/i, '') || null;
}

// Where a touched file lives, as up to two folder levels under the session's folder (or under home,
// with iCloud Drive's long prefix removed). Lets a session started in a parent folder be credited to the real project.
const HOME = os.homedir();
const ICLOUD = path.join(HOME, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
function dirKey(fp, cwd) {
  if (typeof fp !== 'string' || !path.isAbsolute(fp)) return null;
  // One canonical root per file (iCloud Drive, else home, else the session folder), so the same folder
  // always gets the same key whichever folder the session was started in.
  const base = fp.startsWith(ICLOUD + path.sep) ? ICLOUD : fp.startsWith(HOME + path.sep) ? HOME : cwd && (fp + path.sep).startsWith(cwd + path.sep) ? cwd : null;
  if (!base) return null;
  const segs = path.relative(base, path.dirname(fp)).split(path.sep).filter(Boolean);
  if (segs[0] && segs[0].startsWith('.')) return null; // tool folders like .claude
  return [base, ...segs.slice(0, 3)].join('\u0000');
}

function humanText(content) {
  // Returns the human-typed text of a user message, or null for tool results / system noise.
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  if (!parts.length) return null;
  // Desktop app appends <system-reminder> blocks; keep the first block that is not system noise.
  const human = parts.filter(t => !t.trimStart().startsWith('<system-reminder>'));
  return human.length ? human.join('\n') : null;
}

function processFile(file) {
  const isSub = /[\\/]subagents[\\/]/.test(file);
  const sessionId = path.basename(file, '.jsonl');
  const project = file.split(/[\\/]projects[\\/]/)[1]?.split(/[\\/]/)[0] || 'unknown';
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  A.files++; A.bytes += stat.size;
  if (isSub) A.subagentFiles++;

  const S = {
    id: sessionId, project, cwd: null, start: 0, end: 0, activeMs: 0, prompts: 0, msgs: 0, tokens: 0,
    entry: null, text: '', textPrompts: 0, last: 0, days: new Set(), firstDay: null,
    skillsUsed: new Set(), skillsIndirect: new Set(),
    ranges: [], dirs: {},
  };

  let typingMs = 60000;
  const touch = (ts, kind, typing) => {
    if (typing) typingMs = typing;
    if (!ts) return;
    const d = new Date(ts);
    if (d.getFullYear() !== year) return false;
    if (!S.start || ts < S.start) S.start = ts;
    if (ts > S.end) S.end = ts;
    // Time counts only while answering the person: from a prompt they typed until Claude is done,
    // at most TURN_CAP_MS per prompt, plus a minute to type it. Work Claude started on its own
    // (task notifications, scheduled wake-ups, watchers) and idle stretches don't count.
    let add = 0;
    if (kind === 'human') {
      // Reading the last answer and writing this prompt: the whole gap if it was short, else only typing time.
      const gap = S.last && ts > S.last ? ts - S.last : Infinity;
      // A long prompt with pictures can take longer than the usual pause; then the pause counts up to that.
      add = S.turn !== undefined && gap <= Math.max(THINK_CAP_MS, typingMs) ? gap : Math.min(gap, typingMs);
      S.turn = ts; A.humanTurns++;
    }
    else if (kind === 'auto') S.turn = 0;
    else if (S.turn && S.last && ts > S.last) { add = Math.min(ts - S.last, GAP_CAP_MS); if (!isSub) A.claudeTurnMs += add; }
    // Subagents are Claude working too, side by side with the main session.
    else if (isSub && S.last && ts > S.last) A.subagentMs += Math.min(ts - S.last, GAP_CAP_MS);
    if (add > 0) {
      S.activeMs += add; if (!isSub && S.turn) A.humanTurnMs += add;
      if (!isSub) {
        day(dayKey(d)).minutes += add / 60000; markMinutes(ts - add, ts, kind === 'human' ? 1 : 2);
        // Wall-clock stretches of this session, so a project's time can be counted without double-counting parallel sessions.
        const a = Math.floor((ts - add) / 60000), b = Math.floor(ts / 60000), r = S.ranges.at(-1);
        if (r && a <= r[1] + 1) r[1] = Math.max(r[1], b); else S.ranges.push([a, b]);
      }
    }
    if (ts > S.last) S.last = ts;
    if (!isSub && (kind === 'human' || kind === 'msg')) S.days.add(dayKey(d));
    return true;
  };

  const fd = fs.openSync(file, 'r');
  const CHUNK = 1 << 22;
  const buf = Buffer.allocUnsafe(CHUNK);
  let carry = null;
  let pos = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = buf.subarray(0, n);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
        if (nl > start) handleLine(data.subarray(start, nl), S, isSub, touch);
        start = nl + 1;
      }
    }
    if (carry && carry.length) handleLine(carry, S, isSub, touch);
  } finally { fs.closeSync(fd); }

  // Indirect skill use (its connector, its files or scripts) counts once per session,
  // unless the skill was already invoked by name in that session.
  for (const k of S.skillsIndirect) if (!S.skillsUsed.has(k)) inc(A.skills, k);
  if (isSub || !S.start) return;
  // Session summary
  const sd = new Date(S.start);
  for (const k of S.days) day(k).sessions++;
  const cat = categorize(S.text);
  A.sessions.push({
    project: projectName(S.cwd) || S.project, cwd: S.cwd, start: S.start, end: S.end,
    activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs, tokens: S.tokens,
    entry: S.entry, cat, weekday: sd.getDay(), ranges: S.ranges, dirs: S.dirs,
  });
}

const PREFIX = Buffer.from('{"type":"');

function handleLine(line, S, isSub, touch) {
  // Fast skip: metadata lines start with {"type":"<kind>" and are not messages.
  if (line.length > 12 && line.compare(PREFIX, 0, PREFIX.length, 0, PREFIX.length) === 0) {
    const head = line.subarray(9, 24).toString('latin1');
    if (!head.startsWith('user"') && !head.startsWith('assistant"')) return;
  }
  const s = line.toString('utf8');
  // User lines that carry tool results can be huge; only their timestamp matters.
  if (s.includes('"tool_result"') && !s.includes('"type":"assistant"')) {
    const i = s.lastIndexOf('"timestamp":"');
    if (i !== -1) touch(Date.parse(s.slice(i + 13, i + 37)), null);
    if (s.includes('[Request interrupted by user')) A.interrupts++;
    return;
  }
  let o;
  try { o = JSON.parse(s); } catch { return; }
  if (o.type !== 'user' && o.type !== 'assistant') return;
  const ts = Date.parse(o.timestamp);
  if (!ts) return;
  if (!S.cwd && o.cwd) S.cwd = o.cwd;
  if (!S.entry && o.entrypoint) { S.entry = o.entrypoint; }
  if (new Date(ts).getFullYear() !== year) return;
  if (o.type === 'assistant') touch(ts, 'msg');
  // A user line is timed once it is known whether the person typed it (below).
  let timed = false;
  const time = kind => { if (!timed) { timed = true; touch(ts, kind); } };
  const d = new Date(ts);
  const dk = dayKey(d);
  if (o.version && !isSub) A.versions[o.version] = 1;

  if (o.type === 'assistant') {
    const m = o.message || {};
    const model = m.model;
    if (!model || model === '<synthetic>') return;
    const id = m.id || o.uuid;
    const first = !seenMsgIds.has(id);
    if (first) {
      seenMsgIds.add(id);
      const u = m.usage || {};
      const mm = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      mm.msgs++;
      mm.input += u.input_tokens || 0;
      mm.output += u.output_tokens || 0;
      mm.cacheRead += u.cache_read_input_tokens || 0;
      mm.cacheWrite += u.cache_creation_input_tokens || 0;
      const tok = (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      S.tokens += tok;
      day(dk).tokens += tok;
      A.webSearches += u.server_tool_use?.web_search_requests || 0;
      if (!isSub) { A.assistantTurns++; S.msgs++; day(dk).msgs++; }
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text' && typeof b.text === 'string') {
        if (!first && b.text.length < 5) continue;
        scoreReply(A, b.text);
      } else if (b.type === 'tool_use') {
        const name = b.name || 'unknown';
        const inp = b.input || {};
        if (name.startsWith('mcp__')) {
          const server = name.split('__')[1] || 'mcp';
          const viaSkill = MCP_SKILL[server] || (/^remote-devices$/.test(server) && /computer/.test(name) ? 'computer-use' : null);
          if (viaSkill) S.skillsIndirect.add(viaSkill);
          inc(A.mcp, server);
          inc(A.tools, 'MCP');
        } else inc(A.tools, name);
        if (name === 'Skill' && inp.skill) { const k = skillName(inp.skill); inc(A.skills, k); S.skillsUsed.add(k); }
        else for (const v of [inp.file_path, inp.path, inp.command, inp.pattern]) {
          const m = typeof v === 'string' && v.match(SKILL_PATH);
          if (m && m[1] !== 'synced') S.skillsIndirect.add(skillName(m[1]));
        }
        if ((name === 'Task' || name === 'Agent')) { A.subagentsSpawned++; inc(A.agentTypes, inp.subagent_type || 'general-purpose'); }
        if (name === 'WebFetch') A.webFetches++;
        if (name === 'WebSearch') A.webSearches++;
        if (name === 'TodoWrite') A.todoUpdates++;
        if (name === 'Bash' && typeof inp.command === 'string') {
          if (/\bgit\b[^\n]*\bcommit\b/.test(inp.command)) A.gitCommits++;
          if (/\bgit\b[^\n]*\bpush\b/.test(inp.command)) A.gitPushes++;
        }
        const fp = inp.file_path || inp.notebook_path || inp.path;
        if (typeof fp === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) {
          const base = path.basename(fp).toLowerCase();
          const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
          const lang = LANGS[ext];
          if (lang) inc(A.langs, lang, name === 'Read' ? 1 : 3);
          if (name !== 'Read' && fileSet.size < 200000) fileSet.add(fp);
          if (!isSub) { const dk2 = dirKey(fp, S.cwd); if (dk2) S.dirs[dk2] = (S.dirs[dk2] || 0) + (name === 'Read' ? 1 : 3); }
        }
        if (name === 'Write' && typeof inp.content === 'string') A.linesWritten += inp.content.split('\n').length;
        if (name === 'Edit' && typeof inp.new_string === 'string') A.linesWritten += inp.new_string.split('\n').length;
      }
    }
    return;
  }

  // user
  if (isSub || o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return time(null);
  const text = humanText(o.message?.content);
  if (text == null) return time(null);
  const t = text.trim();
  if (!t) return time(null);
  if (t.startsWith('[Request interrupted by user')) { A.interrupts++; return time(null); }
  if (t.startsWith('<task-notification') || t.startsWith('<<autonomous') || t.startsWith('This session is being continued')) return time('auto');
  if (t.startsWith('<local-command') || t.startsWith('Caveat:') || t.startsWith('<bash-') || t.startsWith('<user-memory')) return time(null);
  const pid = o.promptId || o.uuid;
  if (pid && seenPrompts.has(pid + ':' + t.length)) return time(null);
  if (pid) seenPrompts.add(pid + ':' + t.length);

  let prompt = t;
  const cmd = t.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    const name = cmd[1].startsWith('/') ? cmd[1] : '/' + cmd[1];
    A.slashPrompts++;
    if (!BUILTIN_SLASH.has(name)) { inc(A.slash, name.slice(1)); const k = skillName(name); inc(A.skills, k); S.skillsUsed.add(k); }
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    prompt = args ? args[1].trim() : '';
    if (!prompt) prompt = name;
  } else if (t.startsWith('<')) return time('auto'); // other system wrappers
  // How the prompt was made: from history.jsonl when it has the line (it marks pictures and pastes),
  // else from the message itself.
  const hs = hist[S.id]; let parts = null;
  if (hs) { let best = null; for (const h of hs) { const dt = Math.abs(h[0] - ts); if (dt < 15000 && (!best || dt < best.dt)) best = { dt, h }; } if (best) parts = { typed: best.h[1], images: best.h[2], pastes: best.h[3] }; }
  if (!parts) parts = { typed: prompt.length, images: (Array.isArray(o.message?.content) ? o.message.content : []).filter(b => b && b.type === 'image').length, pastes: 0 };
  const inMs = inputMs(parts); A.inputMs += inMs;
  if (!timed) { timed = true; touch(ts, 'human', inMs); }

  A.prompts++; S.prompts++;
  day(dk).prompts++;
  A.hours[d.getHours()]++;
  A.weekdays[d.getDay()]++;
  if (o.entrypoint) inc(A.entrypoints, o.entrypoint);
  const words = scorePrompt(A, prompt);
  
  if (S.textPrompts < 3) { S.text += ' ' + prompt.slice(0, 1500); S.textPrompts++; }
  const snippet = prompt.replace(/\s+/g, ' ').slice(0, 160);
  if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: snippet, project: projectName(S.cwd) };
  if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
}

for (const f of files) {
  try { processFile(f); } catch (e) { /* skip unreadable file */ }
  parentPort.postMessage({ progress: 1 });
}
A.filesTouched = fileSet.size; // only the count leaves the worker, never the paths
parentPort.postMessage({ done: A, minuteMap });
