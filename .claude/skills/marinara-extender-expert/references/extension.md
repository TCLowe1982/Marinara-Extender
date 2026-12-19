# Marinara Extender: The Client Extension

> ## ⚠️ SUPERSEDED — this surface no longer works on current Marinara Engine
>
> **Engine v2.3.4 removed client extensions entirely**, with no compat mode: the Settings surface, the client hooks, the scoped `marinara` API and the `/api/extensions` routes are all gone, and the first 2.3.4 startup permanently erases retained extension records and `extension-storage:*`. Everything below — the loader, the blob-`<script>` CSP dance, `window.__meSidecar`, the two constant lorebook entries, the auto-installed regex script, the injected panel — describes a **dead bridge**.
>
> **Read `references/architecture.md` first** for what actually replaced this surface: the **capability package** (`registerPromptContext`) injects memory while the Engine assembles the prompt, and the **poller** captures turns. The inference-proxy plan that this file used to point at (epic `hq7`) was **retired 2026-08-30** — do not follow it.
>
> This file is retained for two reasons only: to make the still-present `marinara-extender.js` in the repo intelligible, and as the **port checklist** for the panel rebuild (`ykz`) — the lanes, scope toggle, bookmarks, Import, Story ingest, Pending speakers, Identity, Recently deleted/Retired and Settings sections listed under "The panel UI" all have to reappear in a standalone page served by the sidecar. That second reason is now the important one: `ykz` is no longer gated behind anything, because the extension is already gone and its UI has **no replacement in shipped software**.

*The browser side — how the sidecar's memory block reaches Marinara. Grounded in `setup.ts` (serving) and the extension itself, `marinara-extender.js` (one ~4400-line file at the **repo root**, served at `GET /marinara-extender.js`). It's an ordinary Marinara client extension using the `marinara` API — for that API itself, defer to the **marinara-engine-expert** skill.*

## Two-file model: loader + live extension

- **The loader** (`buildLoaderJs`, `setup.ts`) is pasted/uploaded **once** into Marinara → Settings → Extensions. The user gets it from `GET /loader.js` (or the `/setup` page). It has the sidecar port baked in.
- **The live extension** is fetched **fresh on every Marinara load** by the loader: `fetch(SIDECAR + "/marinara-extender.js?ts=" + Date.now())`. So updating the Extender means updating the server file + reloading Marinara — **never re-uploading**.

The loader runs the fetched code via a **blob `<script>`**, not `eval`/`new Function` — Marinara's CSP allows `blob:` but not eval. It bridges the scoped `marinara` API in through a temporary global (`window.__marinaraExtender`) and sets **`window.__meSidecar`** = the address it fetched from. The extension reads `__meSidecar` instead of hardcoding `127.0.0.1:3001`, so a **remote / Tailscale install is configured in exactly one place** — the loader's `SIDECAR` line. If the fetch fails, the loader shows a platform-honest on-page banner ("memory server not running" on Windows; "not reachable from this device" on mobile — the sidecar runs on a computer).

The served file is **version-stamped**: `setup.ts` replaces a `__ME_VERSION__` placeholder with `buildVersion()` so the panel can detect a **stale tab** running old extension code (an invisible failure that once made a shipped fix look broken).

## The extension ↔ sidecar contract

Three calls carry the whole loop (the extension uses `memFetch` for the sidecar's `/api/*`, and `marinara.apiFetch` for Marinara's own API):

1. **On chat load** → `GET /api/memory-block` (`syncMemoryBlock`) — read-only; populates the lorebook before the first turn.
2. **After each AI response** → `POST /api/process-turn` with the AI + user text; the returned `memoryBlock` is written to the lorebook (`refreshMemory` → `writeMemoryToLorebook`). In group scenes each participant's memory refreshes into **its own** lorebook.
3. **On detected recall** → `POST /api/entries/:id/recite` — when the extension spots a surfaced entry's summary used in the response, it bumps the recitation count (the promotion signal).

## The two constant lorebook entries (the injection mechanism)

This is how memory actually enters generation. Per character, the extension maintains a dedicated lorebook **`Marinara Extender — {name}`** (`ensureLorebook`):

- **Token budget forced to `16384`** (`ME_LOREBOOK_TOKEN_BUDGET`). The engine's default per-lorebook budget is **2048 and it silently drops entries over it** — a memory block that grew past ~2300 tokens simply stopped injecting with every upstream check green. The budget is set on create and **healed on every lookup**.
- Each turn, `writeMemoryToLorebook` (serialized through a `_lorebookWriteChain` **mutex** so concurrent refreshes don't each see an empty lorebook) **deletes every entry, then creates exactly two** — "absolute correctness every cycle, no caching/dedup":
  - **`Memory System — Instructions`** (order 0) — the static how-to-use-memory text. `splitMemoryBlock` takes everything before the `\n\n<memory>` marker.
  - **`Memory System — Active Context`** (order 1) — the live memory (everything after the marker); enabled only when non-empty.
- Both entries use `ENTRY_BASE`: **`constant: true`** (always injected, not keyword-gated — `keys: []`), `role: "system"`, `noVector: true`, unlocked. Marinara injects them on every generation.

## Hiding memory tags (`display-script.ts`, zex4, 2026-12-19)

**The Engine does NOT strip `[remember:]`/`[bookmark:]` before saving.** This page used to say it did. Replies are stored exactly as written (1,025 tagged replies on the live store), and the sidecar has no message-edit path. Hiding is **display only**, through one Marinara regex script, `Marinara Extender: Strip memory tags`.

- The extension used to install it. Since it died, `startDisplayScriptSync()` does: at startup, inside the poller branch (a `POLLER=0` second instance never writes to the Engine), retrying every 60s until the Engine answers.
- **An enabled script can be doing nothing.** Engine v2.0.9 added `isPatternSafe` (`packages/shared/src/utils/regex-safety.ts`); a pattern that fails is **skipped silently at draw time** while still showing as enabled. The old pattern failed it, so tags were visible for months. `POST`/`PATCH /api/regex-scripts` run the same check and return **400**, so the module re-PATCHes its own pattern every startup: that is the only way to hear about a refusal.
- **Do not "tidy" the pattern** into the quote-aware `(?:"[^"]*"|[^"\]])*`. It is correct and the Engine refuses it. Test any change against the Engine's own compiled `isPatternSafe`.
- Left alone: a pattern the user edited, a script switched off, a script deleted (`display-script.yaml` in the data folder records that it was once installed). Opt out: `MARINARA_EXTENDER_HIDE_TAGS=0`.
- Status: the `Tag hiding:` startup line and `tagHiding` on `/api/health`. `rejected` means tags are **visible**.
- Not covered: the edit box, an unfinished tag while it is still streaming, and anything that reads the raw message, such as text-to-speech autoplay.

## The panel UI (brief)

A `≡` toggle button injected into the chat header (via `marinara.observe`, so it survives React re-renders); its color reflects health (`checkSidecar` every 15s — red = sidecar down, orange = Ollama down). The panel (`#me-panel`) has tabs and sections for: the three **lanes** (UI labels *Open Threads* / *User Topics* / *Character Agenda* → `open_threads`/`user_topics`/`character_topics`), a **scope toggle** (Chat | Character), **bookmarks**, **Import** (digest past chats), **Story ingest**, **Pending speakers** (the holding-pool resolution UI — map / create card / ignore), **Identity** (view/relink the stable key), **Recently deleted** / **Retired** (restore), and **Settings** (strip-tags toggle, cleanup, backup, backfill tiers).

## Security & contributor notes

- **CSRF** — `memFetch` fetches `/api/csrf-token`, sends `x-me-csrf` on mutations, and **retries once on a 403** (a sidecar restart mints a new token; 403 means "refresh and retry", not "fail"). GET needs no token.
- **It's one big file at the repo root** (`marinara-extender.js`), not under `memory-extender/src/`. Edit it there; the sidecar serves it version-stamped. Restart isn't needed — reload Marinara (the loader re-fetches).
- **The engine's per-lorebook token budget is a recurring silent-failure source** — if memory stops injecting with everything else green, check the lorebook's `tokenBudget`.
- **Keep lorebook writes serialized.** The nuke-and-recreate cycle racing against itself leaves the lorebook empty/partial exactly when generation runs — that's what `_lorebookWriteChain` prevents.
- For anything about the `marinara` extension API, lorebook entry fields, or engine behavior, that's the **marinara-engine-expert** skill's domain.
