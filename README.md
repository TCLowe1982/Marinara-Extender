# Marinara Extender

Persistent scoped memory for [Marinara Engine](https://github.com/Pasta-Devs/Marinara-Engine) characters.

Characters forget. Marinara Extender gives them a filing cabinet — YAML files on disk, organized by scope, loaded surgically every turn so the context window doesn't bloat. The character can bookmark things mid-reply, and those bookmarks decay and resurface naturally over time.

---

## How it works

Marinara Extender is one program: a local Node.js server (the **sidecar**) that runs beside Marinara and stores memory as plain YAML files. Nothing is installed inside Marinara.

After each reply, the sidecar:

1. notices the new reply by checking Marinara every few seconds,
2. saves anything the character chose to keep (`[remember:]` / `[bookmark:]` commands) and analyzes the exchange for facts and emotional moments, using a local model,
3. promotes, demotes or archives older memories,
4. writes the result into a lorebook for that character, named *Marinara Extender — (character)*. It holds two always-on entries: *Memory System — Instructions* (how to use memory) and *Memory System — Active Context* (what's relevant right now).

Marinara adds that lorebook to every prompt, so the character has its memories from the next message on.

```text
 Marinara ──── new reply ───▶ Memory Extender sidecar (localhost:3001)
    ▲                           save commands · analyze · tier · assemble
    │                                          │
    └── lorebook: 2 always-on entries ◀────────┘
        (added to every prompt for that character)
```

Analysis runs on your **local model** (Ollama by default) — no key, nothing leaves your machine; an external OpenAI-compatible API is an optional fallback. Your normal chat LLM calls still go straight from Marinara to your provider; the sidecar never proxies them.

---

## Prerequisites

- [Marinara Engine](https://github.com/Pasta-Devs/Marinara-Engine) **2.3.4 or later**, on the same computer
- Node.js 20+
- A local model server for analysis. [Ollama](https://ollama.com) is the default — the launcher offers to pull the chat model (`dolphin3:8b`) and the embedder (`nomic-embed-text`) for you. **Any OpenAI-compatible server also works** (KoboldCpp, LM Studio, llama.cpp): point `MARINARA_EXTENDER_LOCAL_URL` at it (e.g. `http://127.0.0.1:5001/v1`) and the launcher skips the Ollama steps. An external OpenAI-compatible API key is an optional fallback.

---

## Installation

First, get the code. **Cloning is recommended** — it keeps the one-click updater working:

```bash
git clone https://github.com/TCLowe1982/Marinara-Extender
```

No git? Download the ZIP from GitHub and unzip it anywhere — everything still runs; to update, download the new ZIP and copy it over your install. Your `.env` and `memory-extender/data` are not in the ZIP, so they are kept.

**Updating:** close the launcher window, double-click **`Marinara_Extender_Update.bat`** (or copy the new ZIP over the old files), then run **`Marinara_Extender_Start.bat`** if it isn't already open. Your memories and settings are kept.

### 1. Start the Memory Extender server

**Windows** — double-click **`Marinara_Extender_Start.bat`** (or run `start.ps1`): it installs dependencies on first run, starts Ollama, pulls the models, launches the server, and shows a live status bar with a crash watchdog.

**macOS / Linux** — there's no launcher script yet, so start the server manually (Node.js 20+):

```bash
cd memory-extender
npm install
npm run dev          # easiest — tsx watch
# or: npm run build && npm start   (compiled)
```

Then make sure a local model is available. Install [Ollama](https://ollama.com) and pull the models once:

```bash
ollama pull dolphin3:8b
ollama pull nomic-embed-text
```

…or set `MARINARA_EXTENDER_LOCAL_URL` to any OpenAI-compatible backend (LM Studio, KoboldCpp, llama.cpp) instead — see [Environment variables](#environment-variables).

### 2. Start Marinara

Start Marinara as usual. Either can be started first; the sidecar waits for Marinara. There is nothing to install or switch on inside it.

Open **[http://127.0.0.1:3001/setup](http://127.0.0.1:3001/setup)** to check. It shows which version is running, whether the sidecar is connected to Marinara, and whether the local model is ready. If Marinara isn't at its default address (`http://127.0.0.1:7860`), set `MARINARA_EXTENDER_ENGINE_URL` in `memory-extender/.env` and restart the sidecar.

### 3. Chat with any character

Every chat is remembered from then on. New memories usually reach the character a reply or two later, because they are analyzed after each reply. To see what has been saved, open the memory browser at **[http://127.0.0.1:3001/memory](http://127.0.0.1:3001/memory)**.

Chats from before you installed the Extender are not read automatically. See [Remembering past chats](#remembering-past-chats).

### Coming from the old browser extension?

Marinara 2.3.4 removed browser extensions, and the sidecar now does that job by itself. Your memories are kept, and there is nothing to reinstall: update the sidecar and Marinara, then start both. The old `≡` panel is gone; use the memory browser instead.

### If nothing is being remembered

- **Check the setup page.** It names the problem if the sidecar can't reach Marinara, or if remembering is switched off.
- **Look at the top of the memory browser.** It shows when a reply was last captured.
- **Make sure the local model is running.** Without one, or an external API key, only what a character saves with a `[remember:]` command is kept.
- **If you use an external API, test it.** Press **Test external API** on the setup page. It says if the key was refused or the server couldn't be reached.
- **Check the character's lorebook in Marinara.** It should be enabled, with its two entries switched on.

---

## Environment variables

**All optional** — a local Ollama running the default model works with **no `.env` at all**. Set values in `memory-extender/.env` or as system environment variables. Paths (`.env`, data dir) resolve relative to the install, so it doesn't matter where you launch from.

**Local inference (the primary path):**

| Variable | Default | Description |
| --- | --- | --- |
| `MARINARA_EXTENDER_LOCAL_URL` | `http://127.0.0.1:11434/v1` | OpenAI-compatible local endpoint (Ollama by default; any compatible server works). Set it **empty** to disable local and use the external API only. |
| `MARINARA_EXTENDER_LOCAL_MODEL` | `dolphin3:8b` | Local model for analysis/imports. Uncensored on purpose — an alignment-tuned model refuses to classify adult roleplay content, which breaks the pipeline. |
| `MARINARA_EXTENDER_EMBED_MODEL` | `nomic-embed-text` | Ollama embedding model, used to find recaps by meaning and to group imported messages. Without it, recall falls back to matching words. |

**External API (optional fallback — only used when local is unavailable):**

| Variable | Default | Description |
| --- | --- | --- |
| `MARINARA_EXTENDER_API_KEY` | — | API key for the external fallback. |
| `MARINARA_EXTENDER_DIGEST_UPSTREAM` | `https://api.openai.com` | OpenAI-compatible base URL for the fallback. |
| `MARINARA_EXTENDER_DIGEST_MODEL` | `gpt-4o-mini` | Fallback model. |

**Server & behavior:**

| Variable | Default | Description |
| --- | --- | --- |
| `MARINARA_EXTENDER_ENGINE_URL` | `http://127.0.0.1:7860` | Where Marinara is running. |
| `MARINARA_EXTENDER_ENGINE_BASIC_AUTH` | — | `user:pass`, if your Marinara asks for a login. |
| `MARINARA_EXTENDER_PORT` | `3001` | Port the server listens on (binds `127.0.0.1` only). |
| `MARINARA_EXTENDER_DATA` | `<install>/data` | Where YAML files are stored (resolved relative to the install). |
| `MARINARA_EXTENDER_POLLER` | on | Watches Marinara for finished turns. This is what captures memories, so `0` stops new chats being remembered. Left unset, it stays off on Marinara versions before 2.3.4, where the old browser extension does this job. If you run a second copy of the server, set `0` there. |
| `MARINARA_EXTENDER_HIDE_TAGS` | on | Installs the Marinara script that hides `[remember:]` / `[bookmark:]` commands in the chat view. `0` skips it. |
| `MARINARA_EXTENDER_ALLOWED_ORIGIN` | — | Extra CORS origin to allow, if you run Marinara on a non-loopback URL. |
| `MARINARA_RWA_PATH` | — | Path to a local Rewrite Assistant `extension.js`. When set, `GET /rewrite-assistant.js` serves it, so the Rewrite Assistant's auto-update loader picks up your local build before falling back to GitHub. |
| `MARINARA_EXTENDER_TIMESENSE` | `0` | Conversational time-sense (narrative time + presence). Off for v1.0. |
| `MARINARA_EXTENDER_PROGRESS` | `1` | Console progress bar during imports. |
| `MARINARA_EXTENDER_BUDGET_CHAT` / `_CHARACTER` / `_GLOBAL` | `4000` / `2000` / `1000` | Per-scope token budgets for the memory loaded each turn. See [Tuning how much memory is injected](#tuning-how-much-memory-is-injected-token-budget). |
| `MARINARA_EXTENDER_EIDETIC` | `0` | Inject every entry regardless of budget (testing only). |

### Tuning how much memory is injected (token budget)

The extender deliberately keeps its footprint small. Each turn it injects up to a per-scope token budget — chat **4000**, character **2000**, global **1000** (≈7k tokens total by default). To change it, set the three budget variables in `memory-extender/.env`:

```ini
MARINARA_EXTENDER_BUDGET_CHAT=4000
MARINARA_EXTENDER_BUDGET_CHARACTER=2000
MARINARA_EXTENDER_BUDGET_GLOBAL=1000
```

- **Read live — no restart needed.** The budgets are re-read on every turn, so a change takes effect on your next message. The launcher's **`[L] View log`** command shows the effective usage per turn (e.g. `char:45/2000 tokens`), so you can see what your setting actually costs.
- **Lower** them to shrink token cost and latency; **raise** them to let characters carry more context per turn.
- **Keep the total under the engine's lorebook injection budget.** The Marinara Engine silently drops lorebook entries that exceed a lorebook's `tokenBudget` (the extender sets this to **16384**). Your three budgets plus the instruction header must fit under that ceiling, or memory quietly stops being injected. The defaults (~7k) sit well below it; if you raise the total past ~15k, raise the engine lorebook's token budget to match.

---

## The memory model

### Three scopes

Data is organized into three nested scopes, each with its own directory:

```text
data/
├── global/                  # conventions and rules that apply to all characters
├── characters/<id>/         # a specific character's persistent arc and lore
└── chats/<id>/              # the active scratchpad for one conversation
```

The loader walks chat → character → global with configurable token budgets (chat: 4k, character: 2k, global: 1k). Only entries within budget are loaded. Oldest-accessed entries are dropped first when the budget is tight.

### Three lanes

Within each scope, entries are divided into three lanes:

| Lane | Purpose |
| --- | --- |
| `open_threads` | Tasks and issues being tracked. The only lane with a "done" lifecycle. |
| `user_topics` | Things the user keeps coming back to — kids, work, running jokes. |
| `character_topics` | The character's own agenda. Things she wants to bring up. |

The loader prioritizes `open_threads` first, then `user_topics`, then `character_topics` within each scope's token budget.

### Bookmarks

The character can bookmark mid-reply by writing a bracket command anywhere in its response:

```text
[bookmark: topic="sister-situation", weight=0.8, why="unresolved", summary="User's sister going through a rough patch — they cut the topic short."]
```

| Field | Required | Notes |
| --- | --- | --- |
| `topic` | Yes | kebab-case identifier |
| `weight` | No | 0.1–0.9, defaults to 0.5 |
| `why` | No | `unresolved`, `important`, `emotional`, `promised`, `curious`, `follow-up` |
| `summary` | No | one-line description shown when it resurfaces |

The character also saves durable facts the same way: `[remember: lane="user_topics", content="..."]` (lanes: `user_topics`, `open_threads`, `character_topics`; add `scope="chat"` to keep it to one conversation).

Each turn, all bookmark weights decay by ×0.97. On turns where a bookmark's weight passes a random roll, it surfaces as a soft callback in the memory block — the character may weave it in naturally. Bookmarks below weight 0.1 are pruned automatically.

These bracket commands (and any legacy `<bookmark>`/`<remember>` XML) are hidden from the chat view by a regex script named *Marinara Extender: Strip memory tags*, which the sidecar installs in Marinara when the poller is on. They stay in the stored message, so you will still see them if you edit a message, and may see one briefly while a reply is streaming in. To show them, switch the script off in Marinara or set `MARINARA_EXTENDER_HIDE_TAGS=0` before first launch.

### Recaps & narrative arcs

Raw beats are moments; a story is how they connect. The **recap layer** consolidates beats into **arcs** — a named through-line — and surfaces a recap as the canonical narrative unit the loader injects, *above* the individual beats:

- **Scene recaps** — one recap per concluded scene, with its strongest moments kept as footnotes. Scenes recapped before 1.3.0 are still used, but new ones aren't created at the moment: the old browser extension did that, and the sidecar doesn't do it yet.
- **Through-line arcs** — a background pass clusters related beats across scenes into a cross-scene arc the engine can't produce on its own.
- **Surfaced by meaning** — recaps are matched to the moment by relevance *and* embedding similarity, so the right "Story so far" appears even when the conversation doesn't share keywords with its label.

Superseded or hand-deleted memories tier down to **cold** (recoverable), never destroyed — restore them from **Recently deleted** or **Discarded by the system** in the memory browser.

---

## Memory browser

Open **[http://127.0.0.1:3001/memory](http://127.0.0.1:3001/memory)**, or press `M` in the launcher window. Pick a character, or **Global** for memories every character shares, and you can:

- **Read, edit and delete** memories. Deleting is recoverable: the memory moves to **Recently deleted**, where you can restore it. Erasing it for good is a separate step.
- **Ask why** a memory was or wasn't used.
- **Restore** memories the system retired, under **Discarded by the system**, and review the ones it wasn't sure about.

---

## Remembering past chats

There is no button for this yet, but the sidecar can read back through your chat history from a date you choose. It analyzes every reply with your model, so a long history can take hours. Try a dry run first: it counts the replies and changes nothing.

**Windows (PowerShell):**

```powershell
$body = @{ from = "2026-01-01"; dryRun = $true } | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:3001/api/backfill -Method Post -ContentType application/json -Body $body
```

**macOS / Linux:**

```bash
curl -X POST http://127.0.0.1:3001/api/backfill -H 'content-type: application/json' \
  -d '{"from":"2026-01-01","dryRun":true}'
```

To run it for real, remove `dryRun`. Add `to` for an end date, or `chatId` for a single chat. Follow progress at [http://127.0.0.1:3001/api/backfill](http://127.0.0.1:3001/api/backfill). Avoid running the same dates twice: facts that get worded differently the second time are saved again.

By default this uses your **local model**, with no API key needed. If that isn't available it uses the external API, which needs `MARINARA_EXTENDER_API_KEY` and may cost money. See [Environment variables](#environment-variables).

---

## Management API

The Memory Extender server exposes a REST API on `http://127.0.0.1:3001/api/*`.

### Entries

```http
GET    /api/entries?scope=&scopeId=&lane=&status=
GET    /api/entries/:id?scope=&scopeId=
POST   /api/entries          { scope, scopeId, lane, summary, content, status? }
PATCH  /api/entries/:id      { scope, scopeId, summary?, content?, status? }
DELETE /api/entries/:id?scope=&scopeId=
```

`GET /api/entries` hides `done` entries by default. Pass `?status=all` to include them.

### Bookmarks

```http
GET    /api/bookmarks?scope=&scopeId=
PATCH  /api/bookmarks/:id    { scope, scopeId, weight?, why?, summary? }
DELETE /api/bookmarks/:id?scope=&scopeId=
```

### Scopes and health

```http
GET    /api/scopes            # lists all scopes that have data, with counts
GET    /api/health            # { ok: true, ollama: "ok" | "unavailable" | "not_configured" }
GET    /api/memory-block?characterId=&chatId=   # current memory block (read-only)
POST   /api/process-turn      { characterId, chatId, turnNumber, messageText }
```

### Beats & imports

```http
POST   /api/backfill          { from, to?, chatId?, dryRun? } — read past chats into memory; GET for progress
POST   /api/estimate-beats    # pre-flight cost estimate (chunk + classify, no LLM)
POST   /api/analyze-beats     # analyze a chat into emotional beats (NDJSON progress stream)
POST   /api/ingest-story      # analyze pasted prose, with per-speaker assignment
GET    /api/beats?characterId=&full=
DELETE /api/beats/:characterId
POST   /api/beats-to-entries  # backfill retrievable entries from stored beats
```

### Speaker resolution (holding pool + alias table)

```http
GET    /api/pending-speakers          # unresolved speaker labels + counts + suggestion
POST   /api/resolve-speaker           { label, action: "map"|"create"|"ignore", characterId?, characterName? }
GET|POST|DELETE /api/aliases          # alias table read / add (409 on collision) / remove
GET    /api/ignored-speakers          # + POST /api/restore-speaker { label }
POST   /api/orphan-character          { characterId } — return a deleted character's beats to the pool
```

### Maintenance

```http
POST   /api/cleanup           # prune ghosts, dedupe, mark transients done
POST   /api/backup            # full copy of the data dir to a timestamped folder
GET    /api/identity          # + POST /api/identity/relink, PATCH /api/identity/name
```

### Setup (browser-facing)

```http
GET    /setup                 # setup page: connection status and model settings
GET    /rewrite-assistant.js  # serves a local Rewrite Assistant build for its auto-update loader (needs MARINARA_RWA_PATH)
POST   /api/save-key          { apiKey } — store the optional external API key in .env
GET    /api/config            # current model/connection config (powers the setup-page form)
POST   /api/config            { localUrl?, localModel?, externalUpstream?, externalModel?, apiKey? } — save to .env, applied live (CSRF-protected)
POST   /api/test-connection   # tries the saved external API settings with one tiny request; returns { ok, reason?, status?, message }
```

The setup page (`http://127.0.0.1:3001/setup`) includes a **Model &amp; connection** form for these
values, so the local URL/model, external upstream/model, and API key can be set from the browser instead of
editing `.env` by hand — saved to `.env` and applied immediately, no restart.

### Inference proxy (one-sidecar mode)

```http
POST   /v1/chat/completions   # OpenAI-compatible; routes generation through this sidecar
POST   /chat/completions      # alias, when a client's base URL omits the /v1 suffix
```

Lets any OpenAI-compatible client reuse this sidecar's existing model connection instead of running a second
model server — **local model first** (honouring a per-request `model`, else `MARINARA_EXTENDER_LOCAL_MODEL`),
**external API as fallback** (the same path memory analysis uses). It lives outside `/api/`, so it's exempt from
the CSRF token requirement; CORS still restricts *reading* responses to loopback origins, and the server binds
`127.0.0.1`. Point a tool such as the Rewrite Assistant's **Direct API** at `http://127.0.0.1:3001/v1` to run
rewrites and memory analysis from one model instance — handy on lighter installs that can't keep two models
resident.

---

## Data files

All data lives under the configured `data/` directory as plain YAML — diffable, inspectable with any text editor, and easy to back up.

```text
data/
├── chats/<chatId>/              # one conversation's scratchpad
│   ├── index.yaml               # hot lookup table: id → path, summary, tokens, lane, tier, status
│   ├── index.cold.yaml          # cold archive: stale entries, retained but out of the hot scan
│   ├── threads/ user-topics/ char-topics/   # the entry files (thread-/utopic-/ctopic-<id>.yaml)
│   ├── bookmarks.yaml           # decaying bookmark list
│   └── soft-clock.yaml          # conversational time-of-day state (when time-sense is on)
├── characters/<id>/             # a character's persistent memory (same layout) plus:
│   └── beats/                   # emotional beats from imports/live chat (index.yaml + beat-<id>.yaml)
├── global/                      # conventions that apply to every character
├── aliases.yaml                 # speaker-label → character map
├── holding-pool.yaml            # orphan beats awaiting speaker resolution
├── identity-map.yaml            # characterId → stable identity key
└── .snapshots/                  # automatic index snapshots taken before destructive ops
```

Indexes update automatically on every create/patch/delete; don't hand-edit them — edit the entry YAML files directly if needed. Full backups land in a sibling `marinara-extender-backups/` folder (via `POST /api/backup`).

---

## Roadmap and reporting problems

See the [roadmap](./ROADMAP.md) for what's planned. To report a bug or suggest something, [open an issue](https://github.com/TCLowe1982/Marinara-Extender/issues). Issues are public, so leave out anything private from your chats. For a bug, include the version line from your [setup page](http://127.0.0.1:3001/setup).

---

## License

[AGPL-3.0-only](./LICENSE) — the same license as Marinara Engine. If you run a modified version (including as a network service), you must make your changes available under the same terms.
