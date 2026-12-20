# Changelog

All notable changes to Marinara Extender are documented here.

## Unreleased

### Added

- **Test external API** button on the setup page. It says whether the key was refused, the server couldn't be reached,
  or the address or model name looks wrong. Thanks to KodYazicam for the detailed report
  ([#7](https://github.com/TCLowe1982/Marinara-Extender/issues/7)).

### Fixed

- **A wrong or expired API key no longer fails silently.** The sidecar log now says which step was skipped and why.
- **Importing past chats with no model available** now returns the intended `no_api_key` error, not a general failure.

## v1.3.0 — 2026-12-19

The sidecar now does everything the old browser extension did, with nothing to install inside Marinara. Needs Marinara
2.3.4 or later. See the [release notes](./memory-extender/docs/RELEASE-v1.3.md).

### Added

- **Memory browser** at `http://127.0.0.1:3001/memory`, or press `M` in the launcher. Read, edit, delete and restore
  memories, and see why each one was recalled.
- **The running version is shown** on the setup page, in the launcher and in the memory browser, with a note when an
  update is available or the server needs a restart.
- **Reading past chats.** `POST /api/backfill` goes back through your chat history from a date you choose.
- **`[Q]` in the launcher stops the server too;** `[D]` closes the window and leaves it running.

- **OpenAI-compatible inference proxy** — `POST /v1/chat/completions` (alias `/chat/completions`) routes generation
  through this sidecar's existing model connection: local model first (with a per-request `model` override),
  external API as fallback. Lets a tool like the Rewrite Assistant run rewrites *and* memory analysis from one
  model instance on lighter installs — point its Direct API at `http://127.0.0.1:3001/v1`. The endpoint is outside
  `/api/` (CSRF-exempt for generic OpenAI clients); CORS still limits response reads to loopback origins.
- **Model &amp; connection config in the setup page** — the local URL/model, external upstream/model, and API key
  can now be set from a form on `/setup` instead of hand-editing `.env`. Backed by new `GET/POST /api/config`
  (CSRF-protected); changes are written to `.env` and applied immediately, no restart.
- **`GET /rewrite-assistant.js`** — serves a local Rewrite Assistant build (path via `MARINARA_RWA_PATH`) so the
  Rewrite Assistant's auto-update loader can pull your working build from this sidecar before falling back to
  GitHub. Returns 404 when unset, so the loader falls back cleanly.

### Changed

- **Nothing needs installing inside Marinara any more.** The README, setup page and launcher described a browser extension
  that Marinara removed in 2.3.4. They now cover the sidecar on its own, and the setup page shows whether it is connected
  to Marinara and whether the local model is ready.

### Removed

- **The `≡` panel inside Marinara**, along with its import screen. Marinara 2.3.4 removed browser extensions.
- **New scene recaps**, for now. The old extension sent them when a scene ended. Existing ones are still used.

### Fixed

- **Characters recall a memory by the names inside it.** Only words in its one-line summary used to count. This applies
  to memories saved from now on.
- **Re-rolled replies no longer leave memories behind.** What a discarded reply taught is set aside when you swipe.
- **Fewer invented people and events.** Very short messages are no longer turned into moments, timestamps and headings
  are no longer mistaken for speakers, and the analyzer no longer names people who were never there.
- **Updating can no longer leave the old version running.** If an update took more than about ten seconds, an open
  launcher window restarted the old version, which then kept running and remembered nothing. The launcher now notices
  and restarts the server. If you are updating from v1.2.0, closing the launcher window first avoids the extra restart.
- **Updates work if you have edited `sentiment-config.yaml`.** That file is back to its v1.2.0 contents, so your changes
  no longer block the update.
- **Copying a new ZIP over an old install now updates the libraries too.** Before, the old ones stayed, without their
  security fixes.
- **Memories are saved whole.** When a character saved something containing a square bracket or quotation marks, the
  memory was cut off at that point. This also applied to bookmarks.
- **Characters keep their names on Marinara 2.5.3.** That version changed how it lists characters, and the sidecar read
  the new format as an empty library. New characters were filed under an id, and memories about them were set aside as
  belonging to someone unknown. The built-in Professor Mari now gets her name too.
- **The first exchange in a new chat is remembered.** If the first reply finished within about five seconds, the new
  chat was taken for old history and that exchange was skipped.
- **New installs remember things without extra setup.** Watching Marinara for new messages was off unless you set
  `MARINARA_EXTENDER_POLLER=1`, which no instructions mentioned. It is now on by default, and starts by itself if
  Marinara is launched later. It stays off on Marinara versions before 2.3.4, where the old extension still captures.
- **Memory tags are hidden in chat again.** `[remember: …]` and `[bookmark: …]` were showing up in replies. Marinara had
  been silently ignoring the script that hides them since v2.0.9, and new installs never got one. The sidecar now
  installs or repairs it at startup, and the log and `/api/health` say so if Marinara refuses it. Your own edits to the
  script, or switching it off, are left alone.
- **Characters no longer "remember" things from our own instructions.** The examples in several prompts described real
  people and events, and the model sometimes saved one as a memory. They are now impossible on purpose, and a new memory
  that repeats one is refused.
- **Summaries no longer call every user "TC" and "he".** The example in the digest and snapshot prompts named the
  author, so other people's memories could pick that up. It now says "the user" and "they".
- **Looking up a character's memories can no longer move them.** Opening a read-only address such as `/api/retired` with
  an unrecognized id registered a new character and could move an existing one's memory folder onto it. Lookups and
  recall now never create or move anything, and unknown ids get a "not found" answer.
- **New characters keep separate memories when they arrive together.** Two characters with the same name, first seen at
  the same moment, could end up sharing one memory store. An unreadable character list is now reported instead of being
  treated as empty, which could have overwritten it.
- **Memories no longer go missing after a pause in the chat.** Reloading the idle embedding model could take longer than
  the 2 seconds Marinara allows, and the whole memory block was dropped without notice. Recall now goes ahead without
  semantic recaps when the model is not ready, keeps the model loaded for 30 minutes after each message, and logs a
  warning when it runs close to the limit.
- **The capability package no longer switches itself off.** Starting Marinara while the sidecar was down disabled the
  package permanently, so characters silently stopped getting memories. It now logs a warning and picks the sidecar up
  on the next message (package 1.1.1).

### Security

- **Dependency updates.** Cleared every known `npm audit` advisory (23 on a clean install, 15 of them in shipped
  packages), including updates to `fastify` and `zod`. Removed `undici`, which nothing used.

## v1.2.0 — 2026-06-20

Story-layer completion, recoverable memory management, and a guided install.

### Highlights

- **Recap layer, end to end.** Recaps are now the canonical retrieval unit: the loader injects a "Story so far" — scene-arc and through-line recaps — *above* the raw beats, surfaced by relevance **and** embedding similarity, so the right arc appears even without keyword overlap. Beats stay underneath for detail.
- **Recoverable delete.** Deleting a memory tiers it to cold, not oblivion — a **Recently deleted** view restores it; permanent erase is a separate, deliberate step. Curator-superseded facts are restorable from **Retired**.
- **Memory tab, scoped & sortable.** A **Chat | Character** toggle exposes durable character memory (not just the active chat), with collapsible groups and newest / most-used / oldest sorting.
- **Guest characters keep their voice.** In multi-character scenes, every participant's own ledger/recaps are refreshed each turn (dual-retrieval), so a guest answers from their own canon, not just the visible scene.
- **Long stories land in one telling.** A long user message is routed through windowed granular ingestion, so a multi-page memory becomes rich beats instead of one — no re-import.
- **Guided, quieter install.** First-run onboarding (chat + embed model pull, the extension-install bridge, Ollama-not-installed guidance) with quiet repeat launches, plus **bring-your-own-backend** support — point `MARINARA_EXTENDER_LOCAL_URL` at KoboldCpp / LM Studio / llama.cpp and the launcher adapts.
- **Build code in the version string** so a stale tab is identifiable at a glance.

### Notes

- Launcher renamed to **`Marinara_Extender_Start.bat`** (matches `Marinara_Extender_Update.bat`).
- Facts stated about a character route to that character's ledger; scope isolation otherwise holds (a character doesn't bleed another's traits).

## v1.1.x — 2026-06

Rolled up from the per-release notes in [`memory-extender/docs/`](./memory-extender/docs/):

- **v1.1 — "The story, not just the facts."** Recap-layer generation (scene recaps + through-line arcs), narrative threads, multi-character subject attribution, incident-accumulate / fact-supersede reconciliation, atomic fsync'd writes, CSRF on mutating routes, embeddings on by default, one-click updates. See `docs/RELEASE-v1.1.md`.
- **v1.1.3 — "The sidecar heals itself."** Crash watchdog (auto-relaunch in ~10–15s), a crash breadcrumb in the log, consolidated launcher. See `docs/RELEASE-v1.1.3.md`.

## v1.0.0 — 2026-06-05

First public release. Persistent, scoped, local-first memory for [Marinara Engine](https://github.com/Pasta-Devs/Marinara-Engine) characters.

### Highlights

- **Three-scope, three-lane memory** (chat → character → global) loaded surgically each turn within a token budget, so the context window doesn't bloat.
- **Local-first & private** — analysis runs on your own model (Ollama by default); the sidecar binds `127.0.0.1`, CORS is locked to loopback, and nothing leaves your machine. An external OpenAI-compatible API is an optional fallback.
- **Emotional-beat imports** — turn past chats (or pasted prose) into retrievable memory at conversation granularity, with motivations and relational dynamics — resumable, with an up-front cost estimate.
- **Speaker resolution** — imports never drop unrecognized speakers; they wait in a Pending tab to be routed to a character (alias table + holding pool), and mappings stick across future imports.
- **Tiered cold storage** — stale memories are archived (not summarized, not deleted) out of the hot index and brought back on a topical recall miss. Bounds growth without losing anything.
- **Bookmarks** that decay and resurface naturally as soft callbacks.
- **Paste-once self-updating extension loader** — install once; future updates need only a Marinara reload.
- **Data protection** — one-click full backup, plus automatic index snapshots before destructive operations.

### Install

See the [README](./README.md). In short: run `start.ps1` (Windows) or `npm start` in `memory-extender/`, open `http://127.0.0.1:3001/setup`, and upload the loader into Marinara → Settings → Extensions. A local [Ollama](https://ollama.com) with the default model works with no configuration.

### Notes & known limitations

- **The default local model is uncensored** (`dolphin3:8b`, ~5 GB pull). This is deliberate — an alignment-tuned model refuses to classify adult roleplay content, which breaks the analysis pipeline. Swap it via `MARINARA_EXTENDER_LOCAL_MODEL` if you prefer.
- **First run is a multi-step local install** (Node 20+, Ollama, model pull, extension upload). `start.ps1` smooths this on Windows; macOS/Linux users run the npm commands manually.
- **Fact corrections aren't yet reconciled** — if you correct a previously-saved fact ("actually her name is Lin"), dedup may keep the older value. Lane-aware supersession is planned for a follow-up release.
- **Cold storage is forward-looking** — entries archive only after ~90 days without retrieval, so there's no day-one change to existing data.

### License

[AGPL-3.0-only](./LICENSE) — the same license as Marinara Engine.
