---
name: claude-wrapped
description: Use when someone says "claude wrapped", "/claude-wrapped", "my Claude Wrapped", "my year with Claude", "my year in Claude Code", or asks for a Spotify Wrapped style recap of how they used Claude. Reads the local Claude Code history on this computer (sessions, prompts, models, skills, tools, projects, hours) and the Claude desktop app's records on this computer, only what was done on this machine, then builds a Wrapped-style story page with music, a guess-the-number quiz, a Claude personality, and a shareable 1080x1920 summary card, in the Digital School look (digitalschool.cz) and presented by Digital School. Nothing is uploaded.
argument-hint: [path to claude.ai export zip] [--year 2026] [--name Alex] [--lang cs|en] [--gender m|f]
---

# Claude Wrapped

One command turns a person's Claude history into a Spotify Wrapped style story: up to 23 full-screen slides with a soundtrack, then a share card they can save and post. Everything runs on their computer. No API key, no install, no upload.

It counts only what was done on the computer it runs on, never the whole Claude account (an account can be shared, or used on other machines):

- **Claude Code session logs** on this computer (`~/.claude/projects`, `history.jsonl`, `stats-cache.json`).
- **The Claude desktop app on this computer**: Cowork task transcripts (`local-agent-mode-sessions`) and one small file per Code-tab session (`claude-code-sessions`), which keeps the date, number of turns, model and folder after Claude Code has deleted the transcript. This fills the months the 30-day cleanup removed.

It also finds the day the person started with Claude on this computer (the earliest trace in any of those records, or when the Claude folders were created) and shows it on the first-prompt slide.


## Run it

1. Check Node is there (18 or newer):

   ```bash
   node --version
   ```

   If it's missing, tell them to install Node LTS from nodejs.org and stop.

2. Don't add claude.ai chats: they live in the account, not on this computer. Don't fetch them from the browser and don't ask for an export. Only if the person hands over an export file themselves and insists can it go in with `--chat`, and then say that it mixes in everything from the account, from any device and anyone signed into it.

3. Build the Wrapped. Pass any other arguments they gave (`--year`, `--name`). The script prints progress to stderr and the finished page path to stdout, then opens the page in their browser.

   ```bash
   node "<this skill folder>/scripts/wrapped.mjs"
   ```

   - Big histories take a minute or two (about 2 minutes for 30 GB). Run it in the background if your harness allows, and tell them it's scanning.
   - `--lang cs` (default) or `--lang en` sets the starting language. The page has a CZ/EN switch on the cover (a segmented pill like digitalschool.cz), and `?lang=en` on the URL works too. Czech copy avoids gendered verbs; the few gendered nouns (personality names) are guessed from the first name, override with `--gender m|f` or `?rod=m|f`.
   - `--rate 800` sets the starting hourly rate on the "what it was worth" slide (the person can change it there, along with how much faster Claude made them: 1.5×, 2× or 3×).
   - `--no-open` skips opening the browser. `--out <dir>` changes where files go (default `~/claude-wrapped/`).
   - `--year 2025` builds an earlier year if their history reaches back that far.
   - If it exits saying there's no history, they've barely used Claude Code on this computer. Chats in claude.ai don't count, since they aren't kept on this computer.
   - If it says it couldn't read the export, it still builds from the Claude Code logs when there are any. Tell them what failed.

4. Read the JSON written next to the page (`claude-wrapped-<year>.json`) and give them a short teaser, without spoiling the reveals: their hours, top model, and that a personality is waiting at the end. Then give the page path and tell them to turn the sound on and tap through.

5. If `coverage.partial` is true in the JSON, tell them in one line: Claude Code deletes sessions older than 30 days by default, so the Claude Code part of their Wrapped starts on `coverage.codeFirstDay`. Adding `"cleanupPeriodDays": 400` to `~/.claude/settings.json` keeps a full year for next time. Don't change their settings for them unless they ask.

## What's in the story

Skills count every use, not only the ones started by name: a `Skill` call or a typed `/skill` command counts each time, and a session that used a skill indirectly counts once (its connector, for example Chrome tools for `chrome-browser`, or Claude reading or running the skill's files). Plugin prefixes are dropped and the two Chrome skills count as one.

Projects are the folders the work happened in. A session started in home, iCloud Drive or a folder that only holds other projects is credited to the project folder whose files it touched; a project's hours are real time, with overlapping sessions counted once.

Cover, first prompt of the year (typed out), days active as twelve little calendars with the longest streak, a guess-the-hours quiz, hours with Claude, prompts and words (as a shelf of novels), top model reveal, top projects, the Claude app (chats, messages, artifacts, projects, files, longest chat; only with an export), most-played skills, Claude's toolbox, use-case "genres", languages, the Claude clock (peak hour and a time-of-day label), the biggest day, the receipts (please, thank you, "You're absolutely right", Esc presses), the API-price value of the year, a top-percent estimate, the Claude personality (12 types plus a four-letter code), and the share card.

Slides without data are skipped. A chat-only Wrapped has no model, skills, tools, languages, value, or top-percent slides, because the export doesn't carry that data.

Controls: tap the right side to go forward, the left side to go back, press and hold to pause. Arrow keys, space, `p` (pause), and `m` (mute) work on desktop. `?mute=1` on the URL starts muted. `?demo=1` shows sample data.

## Privacy

- The scan reads `~/.claude/projects/**.jsonl`, `~/.claude/history.jsonl`, and `~/.claude/stats-cache.json` (or `CLAUDE_CONFIG_DIR` if set), the Claude desktop app folder (`~/Library/Application Support/Claude`, `%APPDATA%\Claude` or `~/.config/Claude`, or `CLAUDE_APP_DIR`), plus the chat file they point it at. Nothing leaves the machine.
- Layout check: `<page>?lang=cs#7` opens slide 7 directly and holds it.
- The page shows the first prompt of the year, project folder names, and the title of their longest chat. The share card never shows prompt text, project names, or chat titles, so it's safe to post.
- Say so if they ask whether it's safe to share.

## Files

- `scripts/wrapped.mjs`: walks the history, runs the scan on worker threads, merges the chat export, computes the stats, writes the JSON and the page.
- `scripts/scan-worker.mjs`: parses Claude Code transcripts (models, tools, skills, slash commands, MCP, languages, use cases, receipts, active time).
- `scripts/chat-export.mjs`: reads the claude.ai export (zip, folder, or `conversations.json`), only used with `--chat`.
- `scripts/common.mjs`: the scoring rules both readers share (genres, receipts, word counts).
- `assets/template.html`: the story player, music engine, and share card, styled like digitalschool.cz (Inter Tight light headings with a grey second part and an orange-to-pink gradient word, Azeret Mono eyebrows with a pulsing orange dot, 5×7 dot digits for big numbers, glass widgets with outline circle icons and a black ↗ button, course gradients for colour slides, studio grey background, black pill buttons). The data and the Digital School icon are inlined into it, so the output is one self-contained HTML file.
- `assets/ds-ikona.png`: the Digital School app icon (orange folder), shown next to the "digital school" wordmark set in Inter Tight 400. Taken from the live site (`navrh-glass-koncept/img/ds-ikona.png`). Don't recolor it.

## Estimates

- Hours measure time the person actually spent with Claude, prompt by prompt: each prompt they typed opens a turn that lasts until Claude finishes (event to event, pauses over 10 minutes cut). Before each prompt, a pause under 5 minutes counts as reading and writing; after a longer pause only the typing time counts (about 35 words a minute, 15 seconds to 3 minutes). Turns Claude started on its own (task notifications, scheduled wake-ups, watching a deploy) don't count. Parallel sessions count once in your hours. Claude's hours (the "Ty X h, Claude Y h" slide) are its own working time on your prompts, every session and subagent added up, so side-by-side work counts in full. Checked against Claude Code's own per-turn `turn_duration` records: within about 4%.
- Prompts whose transcript is gone (Claude Code keeps transcripts 30 days, but `history.jsonl` keeps every typed prompt) still count: the time to make the prompt from what it holds (typed characters at about 200 a minute, about 20 s per attached picture, a few seconds per paste; pasted text isn't typing), plus this person's own measured average of Claude's work per prompt, cut short when the next prompt came sooner. Transcript prompts use the same input estimate when the pause before them was long. Desktop app sessions with no transcript left get the measured average time per prompt. The longest session is the longest single sitting (split at 30 quiet minutes), not a session left open for days.
- Value uses Anthropic list prices per model on Claude Code token counts. Chats add nothing to it, since the export has no token counts. It isn't what a subscriber paid, and the slide says so.
- The top percent comes from a log-normal fit to Anthropic's published Claude Code figure (about $13 per active day on average, under $30 for 90% of users). It's an estimate, and the slide footnote says that too.
- The claude.ai export format isn't published. The reader accepts both message shapes seen so far (a `text` field and `content` blocks). If a real export reads as zero chats, check its `conversations.json` against `chat-export.mjs`.
