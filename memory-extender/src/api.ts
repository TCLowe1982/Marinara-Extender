// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Management API — lets the ledger panel (and any other client) create, read,
// update, and delete entries and bookmarks across all three scopes.
//
// All routes are under /api/* and require scope + scopeId to locate data.
// Entries routes:   GET|POST /api/entries, GET|PATCH|DELETE /api/entries/:id
// Bookmarks routes: GET /api/bookmarks, PATCH|DELETE /api/bookmarks/:id
// Scopes route:     GET /api/scopes

import type { FastifyInstance } from "fastify";
import { harvestBodyTerms } from "./relevance.js";
import { readUserIdentity, writeUserIdentity } from "./user-identity.js";
import {
  readIndex,
  readEntry,
  writeEntry,
  softDeleteEntry,
  listDeleted,
  restoreDeletedEntry,
  restoreDiscardedEntry,
  listDiscarded,
  restoreSupersededEntry,
  discardLosingSwipe,
  readColdIndex,
  purgeColdEntry,
  upsertIndexEntry,
  removeEntriesBySourceChat,
  readBookmarks,
  mutateBookmarks,
  listScopeIds,
  estimateTokens,
  nextTurn,
  currentTurn,
  type Scope,
  type Lane,
  type EntryStatus,
  type EntryProvenance,
  type Entry,
  type Bookmark,
} from "./storage.js";
import { nanoid } from "./nanoid.js";
import { allowedCorsOrigin } from "./cors.js";
import { backupDataDir, snapshotScope } from "./backup.js";
import { digestMessages, snapshotSession, type DigestMessage } from "./digest.js";
import { processResponse, extractRememberTags, NEVER_SURFACED } from "./writer.js";
import { loadContext } from "./loader.js";
import { confirmInjection, listReceipts, readReceipt } from "./receipts.js";
import { runPromotion, runPromotionAll, recordRecitation } from "./promotion.js";
import { runCleanup } from "./cleanup.js";
import { handleTurnNotification } from "./poller.js";
import { handleDetectedTurn } from "./turn-bridge.js";
import { listRetired, rollback } from "./rollback.js";
import { updateSoftClock, makeTimeContext, timesenseEnabled } from "./soft-clock.js";
import { runSentimentPipeline, collectPassingClassifications, speakerMatches } from "./sentiment/pipeline.js";
import {
  routeOrphans,
  listPendingSpeakers,
  migratePendingBeats,
  ignoreSpeaker,
  restoreIgnored,
  listIgnoredSpeakers,
  purgeExpiredIgnored,
  orphanCharacterBeats,
  addPending,
} from "./holding-pool.js";
import {
  readAliasTable,
  addAlias,
  removeAlias,
  findExactMatches,
  normalizeLabel,
  USER_IDENTITY_KEY,
} from "./aliases.js";
import { chunkMessages } from "./sentiment/chunker.js";
import {
  listActiveThreads,
  resolveOrMintThread,
  autoCloseStaleThreads,
  readThreadRegistry,
  relabelThread,
  closeThread,
  threadRegistryHealth,
  titleNamesAPerson,
} from "./threads.js";
import { csrfRejection, csrfToken, CSRF_HEADER } from "./csrf.js";
import { runBackfill, backfillProgress } from "./backfill.js";
import { ingestSceneRecap, readArcs, readArcMemberships } from "./arcs.js";
import { runArcPromotion } from "./arc-promotion.js";
import { spawnUpdater } from "./update.js";
import { classifyChunks } from "./sentiment/classifier.js";
import { loadSentimentConfig } from "./sentiment/config.js";
import { analyzeChunks } from "./sentiment/analyzer.js";
import { encodeBeat } from "./sentiment/encoder.js";
import { classifyAmbient } from "./ambient.js";
import { refuseExampleEcho } from "./prompt-examples.js";
import { resolveFactTarget } from "./facts.js";
import { createEntryIfUnique, isDuplicate, readSupersessionCandidates } from "./dedup.js";
import { Progress, progressEnabled } from "./progress.js";
import { reviewDiscardedEntries } from "./discard-review.js";
import { readExamined, readHeld, resolveHeld } from "./reconcile-queue.js";
import { computeJobKey, loadJob, saveJob, deleteJob, clearJobs } from "./story-jobs.js";
import type { Chunk } from "./sentiment/types.js";
import { warmEmbeddingModel } from "./embeddings.js";
import mammoth from "mammoth";
import { parseStoryToMessages } from "./story-parser.js";
// 771t: /api/pre-turn resolves the outgoing user message itself when the caller
// cannot supply one — the shipped Engine contributor is handed no messages.
import { latestUserMessage } from "./engine-client.js";
import { decideInjection } from "./injection-policy.js";
import { readBeatIndex, readAllBeats, clearBeats, companionEntryFromBeat } from "./sentiment/encoder.js";
import {
  resolveIdentity,
  lookupIdentity,
  getIdentityMap,
  relinkIdentity,
  renameIdentityKey,
  updateIdentityName,
  exportIdentity,
  importIdentity,
  buildSubjectRoster,
  resolveNameToKey,
  matchesSessionName,
  type IdentityExportBundle,
} from "./identity.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

// Truncate a summary string at a word boundary ≤ maxLen characters.
function truncateSummary(s: string, maxLen = 120): string {
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
}

// Cap content at ~600 chars (~150 tokens) to prevent oversized entries.
function capContent(s: string, maxChars = 600): string {
  if (s.length <= maxChars) return s;
  const cut = s.slice(0, maxChars);
  const lastSentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
  return lastSentence > 300 ? cut.slice(0, lastSentence + 1) : cut.trimEnd() + "…";
}

const VALID_SCOPES: Scope[] = ["global", "character", "chat"];
const VALID_LANES: Lane[] = ["open_threads", "user_topics", "character_topics"];
const VALID_STATUSES: EntryStatus[] = ["open", "in_progress", "done", "deferred"];
const VALID_PROVENANCE: EntryProvenance[] = ["played", "unplayed"];

// A user message past this many characters is treated as a long-form story and
// routed through windowed granular ingestion (dq9) instead of the live path's
// one-message-one-chunk capture. Env-overridable for tuning.
const LONG_USER_MSG_CHARS = parseInt(process.env.MARINARA_EXTENDER_LONGMSG_CHARS ?? "1500", 10);

function idPrefix(lane: Lane): string {
  if (lane === "open_threads") return "thread";
  if (lane === "user_topics") return "utopic";
  return "ctopic";
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Route registration ────────────────────────────────────────────────────────

// qadz: the Engine waits this long for our memory block, then generates without it.
const ENGINE_CONTRIBUTOR_LIMIT_MS = 2_000;
const PRE_TURN_WARN_MS = 1_500;
// A loaded embedding model answers in ~30ms, so this only expires on a cold one.
const PRE_TURN_RECAP_WAIT_MS = 500;

export function registerApiRoutes(app: FastifyInstance): void {

  // ── CSRF guard (cb4) ──────────────────────────────────────────────────────
  // Every mutating /api/* request from a browser must carry the per-process
  // token; see csrf.ts for the full rule. Non-browser clients (no Origin)
  // pass — they cannot be CSRF'd.

  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/")) return;
    const reason = csrfRejection(req.method, req.headers.origin, req.headers[CSRF_HEADER]);
    if (reason) {
      console.warn(`[ME:csrf] blocked ${req.method} ${req.url} — ${reason}`);
      return reply.code(403).send({ error: `CSRF check failed: ${reason}` });
    }
  });

  app.get("/api/csrf-token", { logLevel: "silent" }, async (_req, reply) => {
    // Readable only by allowed origins (CORS gates the response read).
    return reply.send({ token: csrfToken() });
  });

  // ── GET /api/entries ──────────────────────────────────────────────────────
  // Returns index entries (summaries) for a scope. No file I/O beyond the index.
  // Query: scope, scopeId, lane? (filter), status? (filter, default excludes "done")

  app.get<{
    Querystring: { scope: Scope; scopeId: string; lane?: Lane; status?: string };
  }>("/api/entries", async (req, reply) => {
    const { scope, scopeId, lane, status } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    const index = await readIndex(scope, scopeId);
    let entries = index?.entries ?? [];

    if (lane) entries = entries.filter((e) => e.lane === lane);

    // Default: hide done entries; ?status=all overrides
    if (status !== "all") {
      const filter = status ? [status] : ["open", "in_progress", "deferred"];
      entries = entries.filter((e) => filter.includes(e.status ?? "open"));
    }

    return reply.send(entries);
  });

  // ── GET /api/entries/:id ──────────────────────────────────────────────────
  // Returns the full entry including content. Loads the YAML file.
  // Query: scope, scopeId

  app.get<{
    Params: { id: string };
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/entries/:id", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    const index = await readIndex(scope, scopeId);
    const indexEntry = index?.entries.find((e) => e.id === id);
    if (!indexEntry) return reply.code(404).send({ error: "entry not found" });

    const entry = await readEntry(scope, scopeId, indexEntry.path);
    if (!entry) return reply.code(404).send({ error: "entry file missing" });

    return reply.send(entry);
  });

  // ── POST /api/entries ─────────────────────────────────────────────────────
  // Creates a new entry and adds it to the scope index.
  // Body: { scope, scopeId, lane, summary, content, status?, id? }

  app.post<{
    Body: {
      scope: Scope;
      scopeId: string;
      lane: Lane;
      summary: string;
      content: string;
      status?: EntryStatus;
      id?: string;
      provenance?: EntryProvenance;
    };
  }>("/api/entries", async (req, reply) => {
    const { scope, scopeId, lane, summary, content, status = "open", id: reqId, provenance } = req.body;

    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    if (!VALID_LANES.includes(lane)) {
      return reply.code(400).send({ error: `lane must be one of: ${VALID_LANES.join(", ")}` });
    }
    if (!summary?.trim()) return reply.code(400).send({ error: "summary is required" });
    if (!VALID_STATUSES.includes(status)) {
      return reply.code(400).send({ error: `status must be one of: ${VALID_STATUSES.join(", ")}` });
    }
    if (provenance !== undefined && !VALID_PROVENANCE.includes(provenance)) {
      return reply.code(400).send({ error: `provenance must be one of: ${VALID_PROVENANCE.join(", ")}` });
    }

    const id = reqId ?? `${idPrefix(lane)}-${nanoid(8)}`;
    const now = today();

    const entry: Entry = {
      id,
      lane,
      summary: summary.trim(),
      status,
      created: now,
      lastAccessed: now,
      content: (content ?? "").trim(),
      tokens: estimateTokens(`${summary} ${content ?? ""}`),
      ...(provenance && { provenance }),
    };

    const relativePath = await writeEntry(scope, scopeId, entry);

    await upsertIndexEntry(scope, scopeId, {
      id,
      path: relativePath,
      summary: entry.summary,
      tokens: entry.tokens,
      bodyTerms: harvestBodyTerms(entry.content, entry.summary),
      lane,
      status,
      lastAccessed: now,
      // Mirrored onto the index row: the loader filters on the row, never the file.
      ...(provenance && { provenance }),
    });

    return reply.code(201).send({ entry, path: relativePath });
  });

  // ── PATCH /api/entries/:id ────────────────────────────────────────────────
  // Updates an existing entry. Partial — only supplied fields are changed.
  // Body: { scope, scopeId, summary?, content?, status? }

  app.patch<{
    Params: { id: string };
    Body: {
      scope: Scope;
      scopeId: string;
      summary?: string;
      content?: string;
      status?: EntryStatus;
    };
  }>("/api/entries/:id", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId, summary, content, status } = req.body;

    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    if (status && !VALID_STATUSES.includes(status)) {
      return reply.code(400).send({ error: `status must be one of: ${VALID_STATUSES.join(", ")}` });
    }

    const index = await readIndex(scope, scopeId);
    const indexEntry = index?.entries.find((e) => e.id === id);
    if (!indexEntry) return reply.code(404).send({ error: "entry not found" });

    const existing = await readEntry(scope, scopeId, indexEntry.path);
    if (!existing) return reply.code(404).send({ error: "entry file missing" });

    const updated: Entry = {
      ...existing,
      ...(summary !== undefined && { summary: summary.trim() }),
      ...(content !== undefined && { content: content.trim() }),
      ...(status !== undefined && { status }),
      lastAccessed: today(),
    };
    updated.tokens = estimateTokens(`${updated.summary} ${updated.content}`);

    await writeEntry(scope, scopeId, updated);
    await upsertIndexEntry(scope, scopeId, {
      ...indexEntry,
      summary: updated.summary,
      tokens: updated.tokens,
      bodyTerms: harvestBodyTerms(updated.content, updated.summary),
      status: updated.status,
      lastAccessed: updated.lastAccessed,
    });

    return reply.send({ entry: updated });
  });

  // ── DELETE /api/entries/:id ───────────────────────────────────────────────
  // Default: SOFT delete — move the entry to cold so it's recoverable from the
  // "Recently deleted" view (a memory is never destroyed on a single action).
  // ?purge=true: permanently remove an ALREADY-cold entry (file + row) — the
  // deliberate "dig" the UI exposes only from inside the deleted view.
  // Query: scope, scopeId, purge?

  app.delete<{
    Params: { id: string };
    Querystring: { scope: Scope; scopeId: string; purge?: string };
  }>("/api/entries/:id", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId, purge } = req.query;

    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    if (purge === "true" || purge === "1") {
      const purged = await purgeColdEntry(scope, scopeId, id);
      if (!purged) return reply.code(404).send({ error: "entry not found in cold storage" });
      return reply.send({ ok: true, purged: true });
    }

    const deleted = await softDeleteEntry(scope, scopeId, id);
    if (!deleted) return reply.code(404).send({ error: "entry not found" });
    return reply.send({ ok: true, recoverable: true });
  });

  // ── GET /api/deleted ──────────────────────────────────────────────────────
  // User-deleted entries still recoverable from cold. Query: scope, scopeId.

  app.get<{
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/deleted", async (req, reply) => {
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    return reply.send({ deleted: await listDeleted(scope, scopeId) });
  });

  // ── POST /api/entries/:id/restore ─────────────────────────────────────────
  // Bring a user-deleted entry back from cold to active. Query: scope, scopeId.

  app.post<{
    Params: { id: string };
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/entries/:id/restore", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    const restored = await restoreDeletedEntry(scope, scopeId, id);
    if (!restored) return reply.code(404).send({ error: "not a recoverable deleted entry" });
    return reply.send({ ok: true });
  });

  // ── GET /api/discarded ────────────────────────────────────────────────────
  // The SYSTEM-retired rows (ud30) — the third retirement, and the only one that
  // had no surface. Deliberately its own endpoint rather than a flag on
  // /api/deleted: the user did not do this, and folding it under deletes would
  // reassert the conflation discardedAt exists to prevent (the 4z0h note in
  // ui.ts). Query: scope, scopeId.

  app.get<{
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/discarded", async (req, reply) => {
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    return reply.send({ discarded: await listDiscarded(scope, scopeId) });
  });

  // ── POST /api/entries/:id/restore-discarded ───────────────────────────────
  // Put a system-retired memory back into recall. A THIRD restore rather than a
  // flag on the other two, for the reason recorded at restoreDiscardedEntry:
  // each restore is guarded to exactly one retirement cause, so no path can
  // resurrect a row that a different mechanism retired for a different reason.
  // Widening either existing guard would quietly make "restore a delete" capable
  // of undoing a supersession. Query: scope, scopeId.

  app.post<{
    Params: { id: string };
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/entries/:id/restore-discarded", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    const restored = await restoreDiscardedEntry(scope, scopeId, id);
    if (!restored) return reply.code(404).send({ error: "not a recoverable discarded entry" });
    return reply.send({ ok: true });
  });

  // ── GET /api/bookmarks ────────────────────────────────────────────────────
  // Returns all bookmarks for a scope, sorted by weight descending.
  // Query: scope, scopeId

  app.get<{
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/bookmarks", async (req, reply) => {
    const { scope, scopeId } = req.query;
    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    const bookmarks = await readBookmarks(scope, scopeId);
    return reply.send(bookmarks.sort((a, b) => b.weight - a.weight));
  });

  // ── PATCH /api/bookmarks/:id ──────────────────────────────────────────────
  // Updates a bookmark's weight, why, or summary.
  // Body: { scope, scopeId, weight?, why?, summary? }

  app.patch<{
    Params: { id: string };
    Body: {
      scope: Scope;
      scopeId: string;
      weight?: number;
      why?: string;
      summary?: string;
    };
  }>("/api/bookmarks/:id", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId, weight, why, summary } = req.body;

    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    let updated: Bookmark | null = null;
    await mutateBookmarks(scope, scopeId, (bookmarks) => {
      const i = bookmarks.findIndex((b) => b.id === id);
      if (i === -1) return bookmarks;
      updated = {
        ...bookmarks[i]!,
        ...(weight !== undefined && { weight: Math.min(1, Math.max(0, weight)) }),
        ...(why !== undefined && { why }),
        ...(summary !== undefined && { summary }),
      };
      bookmarks[i] = updated;
      return bookmarks;
    });
    if (!updated) return reply.code(404).send({ error: "bookmark not found" });

    return reply.send(updated);
  });

  // ── DELETE /api/bookmarks/:id ─────────────────────────────────────────────
  // Removes a bookmark permanently.
  // Query: scope, scopeId

  app.delete<{
    Params: { id: string };
    Querystring: { scope: Scope; scopeId: string };
  }>("/api/bookmarks/:id", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId } = req.query;

    if (!VALID_SCOPES.includes(scope) || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }

    let removed = false;
    await mutateBookmarks(scope, scopeId, (bookmarks) => {
      const filtered = bookmarks.filter((b) => b.id !== id);
      removed = filtered.length !== bookmarks.length;
      return filtered;
    });
    if (!removed) return reply.code(404).send({ error: "bookmark not found" });
    return reply.send({ ok: true });
  });

  // ── POST /api/digest ──────────────────────────────────────────────────────
  // Digests a batch of chat messages with an LLM and creates memory entries
  // in the character scope. Requires MARINARA_EXTENDER_API_KEY in .env.
  // Body: { characterId, characterName?, model?, messages: [{role, content}] }

  app.post<{
    Body: {
      characterId: string;
      characterName?: string;
      model?: string;
      messages: DigestMessage[];
    };
  }>("/api/digest", async (req, reply) => {
    const { characterId, characterName = "the character", model, messages } = req.body;

    if (!characterId) {
      return reply.code(400).send({ error: "characterId is required" });
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.code(400).send({ error: "messages array is required and must not be empty" });
    }

    const identityKey = await resolveIdentity(characterId, characterName);

    try {
      const result = await digestMessages(messages, identityKey, characterName, model);
      return reply.send(result);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[digest] failed:", detail);
      if (detail.includes("No API key")) {
        return reply.code(503).send({ error: "no_api_key", detail });
      }
      return reply.code(500).send({ error: "digest_failed", detail });
    }
  });

  // ── POST /api/process-turn ────────────────────────────────────────────────
  // Called by the extension after each AI response is received.
  // Persists any <bookmark> tags in the message, decays old bookmarks,
  // then returns the updated memory block for the extension to write to the lorebook.
  // Body: { characterId, chatId, turnNumber, messageText }

  app.post<{
    Body: { characterId: string; characterName?: string; participantIds?: string[]; personaName?: string; sceneTitle?: string; chatId: string; turnNumber?: number; messageText?: string; userMessageText?: string; sourceMessageId?: string; sourceSwipeIndex?: number; userSourceMessageId?: string; regenerated?: boolean };
  }>("/api/process-turn", async (req, reply) => {
    // userSourceMessageId (2pbi): a turn is TWO engine messages and this endpoint
    // only ever knew one of them. sourceMessageId is the ASSISTANT reply; the user
    // half needs its own or the two are indistinguishable. Optional — older
    // clients and the manual capture path send neither.
    // turnNumber is NOT defaulted to 0 any more (7mb6). It used to be, and that
    // made "the caller sent nothing" indistinguishable from "the caller said turn
    // zero" - the same unset-vs-falsy conflation that made every bookmark
    // invisible, one layer up. Absent now means absent, and the sidecar derives
    // its own ordinal below.
    const { characterId, characterName, participantIds, personaName, sceneTitle, chatId, turnNumber: suppliedTurn, messageText = "", userMessageText = "", sourceMessageId, sourceSwipeIndex, userSourceMessageId, regenerated = false } = req.body ?? {};
    if (!characterId || !chatId) {
      return reply.code(400).send({ error: "characterId and chatId are required" });
    }

    // Derive the ordinal when the caller has none to give. The poller never does.
    const turnNumber = suppliedTurn ?? await nextTurn(chatId);
    if (suppliedTurn === undefined) {
      console.info(`[ME:turn] chat:${chatId} ingest ordinal ${turnNumber} (derived - caller supplied none)`);
    }

    const identityKey = await resolveIdentity(characterId, characterName);

    // s2lw — RETIRE THE DISCARDED SWIPE BEFORE INGESTING THE NEW ONE.
    //
    // Order is load-bearing. Retiring first means the incoming beats are ranked
    // against a ledger that no longer contains the thrown-away version, so the
    // dedup matrix cannot skip a new beat as a "duplicate" of a memory that is
    // on its way out. Doing it after would make the outcome depend on which of
    // the two ran first.
    //
    // Awaited, unlike the tiers below: it is a small bounded index edit, and the
    // whole point is that it lands before capture. Failures are logged and never
    // fail the turn — a re-roll that keeps a stale entry is bad, a re-roll that
    // 500s and loses the new one is worse.
    if (regenerated && sourceMessageId) {
      const targets: { scope: "character" | "chat"; scopeId: string }[] = [
        { scope: "character", scopeId: identityKey },
        { scope: "chat", scopeId: chatId },
      ];
      let retired = 0;
      let queued = 0;
      for (const t of targets) {
        const rows = await discardLosingSwipe(t.scope, t.scopeId, sourceMessageId, sourceSwipeIndex).catch((e) => {
          console.warn(`[ME:discard] ${t.scope}:${t.scopeId} failed —`, e);
          return [] as import("./storage.js").IndexEntry[];
        });
        retired += rows.length;
        // a90l: retirement settles a CLEAN discard. Where the fact had already
        // propagated — recited, on a thread, or displacing an older fact —
        // retracting the source does not unwind that, so it goes to the held
        // review lane for a human. Read the cold index once, after the move.
        if (rows.length > 0) {
          const cold = await readColdIndex(t.scope, t.scopeId).catch(() => null);
          queued += await reviewDiscardedEntries(t.scope, t.scopeId, rows, cold?.entries ?? []);
        }
      }
      console.info(
        `[ME:discard] re-roll of ${sourceMessageId} (kept swipe ${sourceSwipeIndex ?? "?"}) — retired ${retired} entr${retired === 1 ? "y" : "ies"}, ${queued} queued for review`,
      );
    }

    // A long user message is a told story (dq9): the live one-message-one-chunk
    // path would flatten a multi-page memory into ~1 beat. When this trips, the
    // windowed pass below owns the user side, so Tier 2 skips its single user chunk.
    const longUserStory = (userMessageText?.trim().length ?? 0) > LONG_USER_MSG_CHARS;

    // Register the player's persona name under the reserved user key so the
    // alias-learner can refuse to ever attach it to a character (50e: "Thomas"
    // had been learned as an alias of Mari, routing the player's facts into her
    // ledger). Best-effort, fire-and-forget; compound names are refused inside.
    if (personaName?.trim()) {
      void addAlias(USER_IDENTITY_KEY, personaName.trim(), personaName.trim()).catch(() => {});
    }

    // Update soft clock — AI text drives time-of-day; the user's message drives
    // explicit presence ("I'm leaving" / "I'm back"). Gated behind the time-sense
    // flag (off for v1.0) so no clock state is maintained and no time context
    // tags entries when the feature is disabled.
    const clockState = timesenseEnabled()
      ? await updateSoftClock(chatId, messageText, turnNumber, userMessageText).catch(() => null)
      : null;
    const timeCtx = timesenseEnabled() ? makeTimeContext(clockState) : undefined;

    // Extract <remember> tags and create permanent entries before bookmark processing.
    const remembers = extractRememberTags(messageText);
    let created = 0;
    // Cache index entries per scope+lane so we only read once per target, even
    // when multiple <remember> tags in one message share the same scope.
    const indexCache = new Map<string, import("./storage.js").IndexEntry[]>();
    for (const rem of remembers) {
      const scopeId = rem.scope === "character" ? identityKey
                    : rem.scope === "global"    ? "global"
                    : chatId;
      const rawSummary = rem.content.replace(/\n+/g, " ").trim();
      if (rawSummary.length < 10) continue; // skip blank / near-blank entries
      const summary = truncateSummary(rawSummary);
      if (refuseExampleEcho(summary, rem.content, "remember")) continue;

      // Dedup: skip if a sufficiently similar entry already exists in this lane.
      const cacheKey = `${rem.scope}/${scopeId}/${rem.lane}`;
      if (!indexCache.has(cacheKey)) {
        const idx = await readIndex(rem.scope, scopeId);
        indexCache.set(
          cacheKey,
          (idx?.entries ?? []).filter((e) => e.lane === rem.lane),
        );
      }
      const existing = indexCache.get(cacheKey)!;
      const isDupe = isDuplicate(summary, rem.content ?? "", existing);
      if (isDupe) {
        console.info(`[ME] skipped duplicate entry: "${summary.slice(0, 60)}"`);
        continue;
      }

      const id  = `${idPrefix(rem.lane)}-${nanoid(8)}`;
      const now = today();
      const entry: Entry = {
        id, lane: rem.lane, summary, status: "open",
        created: now, lastAccessed: now,
        content: rem.content,
        tokens: estimateTokens(`${summary} ${rem.content}`),
        ...(timeCtx ? { timeContext: timeCtx } : {}),
        // citesChatId, NOT sourceChatId (fqnl): a [remember:] entry cites the
        // chat it was spoken in, but a re-import of that chat would purge a
        // sourceChatId-tagged entry and never recreate it — the digest does not
        // process remember tags. The citation field is invisible to the purge.
        citesChatId: chatId,
      };
      const relativePath = await writeEntry(rem.scope, scopeId, entry);
      await upsertIndexEntry(rem.scope, scopeId, {
        id, path: relativePath, summary,
        tokens: entry.tokens, lane: rem.lane,
        bodyTerms: harvestBodyTerms(entry.content, summary),
        status: "open", lastAccessed: now,
        citesChatId: chatId,
      });
      // Add to cache so later tags in the same message don't duplicate each other.
      existing.push({ id, path: relativePath, summary, tokens: entry.tokens, lane: rem.lane, status: "open", lastAccessed: now });
      created++;
    }

    const { bookmarksExtracted } = await processResponse(chatId, turnNumber, messageText);
    const { contextBlock, surfaced } = await loadContext({
      characterId: identityKey, chatId, turnNumber,
      recentText: `${userMessageText}\n${messageText}`.trim(), // drives Current relevance
    });

    const saved = created + bookmarksExtracted;
    if (saved > 0) {
      const parts: string[] = [];
      if (created > 0) parts.push(`${created} ledger entr${created === 1 ? "y" : "ies"}`);
      if (bookmarksExtracted > 0) parts.push(`${bookmarksExtracted} bookmark${bookmarksExtracted === 1 ? "" : "s"}`);
      console.info(`[ME] memory saved — key:${identityKey} chat:${chatId} — ${parts.join(", ")}`);
    }

    // Run promotion pass every 20 turns — fire-and-forget, never blocks response.
    if (turnNumber > 0 && turnNumber % 20 === 0) {
      void Promise.all([
        runPromotion("character", identityKey),
        runPromotion("chat", chatId),
        autoCloseStaleThreads(),
      ]).catch((err) => console.warn("[ME] promotion pass failed:", err));
    }

    // Through-line arc promotion (ceiling) — slower cadence: it spends one
    // renderer LLM call per touched arc. Fire-and-forget, off the hot path.
    if (turnNumber > 0 && turnNumber % 60 === 0) {
      void runArcPromotion(identityKey, characterName)
        .then((r) => {
          if (r.minted || r.extended) console.info(`[ME:arcs] promotion — minted ${r.minted}, extended ${r.extended} (from ${r.clusters} cluster(s), ${r.candidates} candidate beat(s))`);
        })
        .catch((err) => console.warn("[ME:arcs] promotion failed:", err));
    }

    // ── Tier 2: sentiment classification — fire-and-forget ────────────────────
    // Classifies the AI message and user message for emotional peaks.
    // Only fires the LLM analyzer when the fast keyword classifier passes threshold.
    if (messageText || userMessageText) {
      void (async () => {
        try {
          const chunks: Chunk[] = [];
          const charName = characterName ?? identityKey;
          // 2pbi: turnStart is NOT provenance on this path. The poller sends no
          // turnNumber (it reads a 10-message tail, not an absolute position), so
          // it defaults to 0 and every live turn in every chat stamps -1 and 0 —
          // measured, one chat holds 25 distinct beats on turnStart 0. The message
          // id is the only thing here that identifies a moment, and the two halves
          // of the turn are two different messages, so they carry different ids.
          // One chunk per message on this path, so the ordinal is 0 either way.
          // The id is what may be missing, and absent means unknown.
          const userProv = { ordinalStart: 0, ordinalEnd: 0, ...(userSourceMessageId ? { messageId: userSourceMessageId } : {}) };
          const replyProv = {
            ordinalStart: 0, ordinalEnd: 0,
            ...(sourceMessageId ? { messageId: sourceMessageId } : {}),
            ...(typeof sourceSwipeIndex === "number" ? { swipeIndex: sourceSwipeIndex } : {}),
          };
          if (userMessageText && !longUserStory) chunks.push({ speaker: "user", text: userMessageText, turnStart: turnNumber - 1, turnEnd: turnNumber - 1, ...userProv });
          if (messageText)     chunks.push({ speaker: charName,  text: messageText,     turnStart: turnNumber,     turnEnd: turnNumber, ...replyProv });

          const classified = classifyChunks(chunks, "chat");
          const passing = classified.filter(r => r.passesThreshold);
          if (passing.length === 0) return;

          console.info(`[ME:tier2] ${passing.length} chunk(s) passed sentiment threshold`);

          const roster = await buildSubjectRoster(characterName, participantIds);
          const activeThreads = await listActiveThreads(chatId);
          const threadLabels = activeThreads.map((t) => t.label);

          // Analyze with the full classified list as context so each beat sees
          // its true neighbor (e.g. the user line before the character's reply).
          // oknn: the chat's NAME is not a scene name. Marinara defaults a chat to
          // the character's name, so passing it through told the analyzer to label
          // every new thread after a person — measured, that put 721 beats on
          // threads that were really just their chat. A chat the user named after
          // the scene ("Porsche test drive") is exactly what this field is for, so
          // the title is kept unless it names a person.
          const threadTitle = sceneTitle && !titleNamesAPerson(sceneTitle, roster) ? sceneTitle : undefined;
          for (const { result, analysis } of await analyzeChunks(passing, classified, undefined, undefined, { roster, threads: threadLabels, sceneTitle: threadTitle })) {
            // Attribution: chunk.speaker is the SESSION label (the whole AI
            // message is one chunk), so in multi-character RP it names the
            // session character even when the beat belongs to a co-star. The
            // analyzer's `subject` says whose inner state this beat describes —
            // route the beat to that identity's ledger.
            const subject = analysis.subject;
            // The player's persona name counts as "user" — facts and beats
            // about the player belong in the session ledger.
            const isUserSubject = !subject || normalizeLabel(subject) === "user"
              || matchesSessionName(subject, personaName);
            let targetKey = identityKey;
            let beatSpeaker = result.chunk.speaker;
            if (!isUserSubject && !matchesSessionName(subject, characterName ?? identityKey)) {
              const key = await resolveNameToKey(subject);
              if (key) {
                targetKey = key;
                beatSpeaker = subject;
              } else {
                // Unknown subject — never guess an identity. Park in the holding
                // pool for manual routing, same flow as story-import orphans.
                await addPending({
                  speaker: subject,
                  sourceType: "chat",
                  sourceChatId: chatId,
                  classification: { ...result, chunk: { ...result.chunk, speaker: subject } },
                });
                console.info(`[ME:tier2] unknown subject "${subject}" — parked in holding pool`);
                continue;
              }
            }
            const attributed = beatSpeaker === result.chunk.speaker
              ? result
              : { ...result, chunk: { ...result.chunk, speaker: beatSpeaker } };

            // Narrative thread: resolve the analyzer's label against this chat's
            // active threads (fuzzy — labels drift), minting when genuinely new.
            // No label = the beat rides no thread; never guessed.
            let threadId: string | undefined;
            // oknn: REFUSE a person-named label instead of warning about it. The
            // old code minted it and logged a suggestion to a console nobody reads,
            // which is how "Dr Z" ended up holding 79% of a chat's beats. A beat
            // with no thread is honest — absent means unknown — and no thread is
            // better than one that is really just the chat wearing a name.
            if (analysis.thread && titleNamesAPerson(analysis.thread, roster)) {
              console.warn(`[ME:threads] refused thread label "${analysis.thread}" — it names a person, not a scene`);
            } else if (analysis.thread) {
              const resolved = await resolveOrMintThread(chatId, analysis.thread, targetKey).catch(() => null);
              if (resolved) {
                threadId = resolved.id;
                if (resolved.isNew) console.info(`[ME:tier2] new thread "${resolved.label}" (${resolved.id})`);
              }
            }
            console.info(`[ME:tier2] subject="${subject ?? "(none)"}" → ${targetKey}${threadId ? ` | thread=${threadId}` : ""}`);
            // chatId provenance: scene-recap ingestion cites a scene's beats as
            // footnotes by sourceChatId (and threadId) — live beats need it too.
            const beat = await encodeBeat(targetKey, attributed, analysis, "chat", chatId, threadId);

            // Prefer the LLM's nuanced primary emotion for the human-facing tag;
            // fall back to the classifier's keyword lane when the model omits it.
            const primaryEmotion = analysis.emotions?.[0]?.emotion?.trim() || beat.emotion;

            // Companion ledger entry so the character can recall this moment.
            const summary = truncateSummary(
              `[${primaryEmotion}] ${analysis.motivation}`,
            );
            if (!summary.trim()) continue; // skip empty summaries

            const rawContent = [
              `Emotion: ${primaryEmotion}${beat.subpattern ? ` (${beat.subpattern})` : ""}`,
              `Motivation: ${analysis.motivation}`,
              `Relational dynamics: ${analysis.relationalDynamics}`,
              `Outcome: ${analysis.outcome}`,
              ...(analysis.subtext ? [`Subtext: ${analysis.subtext}`] : []),
            ].join("\n");

            // 06pq: the real same-moment key on the live path — turnStart is 0 for
            // every polled turn, so it cannot separate two moments.
            //
            // 2pbi — TAKEN FROM THE CHUNK, not from the request. Both halves of a
            // turn used to be stamped with the ASSISTANT's id, and that had two
            // consequences: the halves counted as one moment for dedup, and a
            // re-roll retired the USER's entry too, though the user retracted
            // nothing. The chunk now knows which message it came from. Only the
            // assistant half has swipes, so an absent swipe index on a chunk that
            // does carry a message id means "user half", not "unknown".
            const momentMessageId = result.chunk.messageId ?? sourceMessageId;
            const momentSwipeIndex = result.chunk.messageId ? result.chunk.swipeIndex : sourceSwipeIndex;

            const entry = await createEntryIfUnique("character", targetKey, {
              lane: "character_topics", summary, content: capContent(rawContent), timeContext: timeCtx, kind: "incident",
              sourceChatId: chatId, turnStart: result.chunk.turnStart,
              ...(momentMessageId ? { sourceMessageId: momentMessageId } : {}),
              ...(typeof momentSwipeIndex === "number" ? { sourceSwipeIndex: momentSwipeIndex } : {}),
              ...(threadId ? { threadId } : {}),
            });
            if (entry) {
              console.info(`[ME:tier2] saved beat ${beat.id} + ledger entry for ${beat.emotion} under ${targetKey} (salience ${beat.salience.toFixed(2)})`);
            }
          }
        } catch (err) {
          console.warn("[ME:tier2] sentiment pass failed:", err);
        }
      })();
    }

    // ── Tier 3: ambient detail classifier — fire-and-forget ───────────────────
    // Extracts stable facts (preferences, history, identity) from throwaway lines.
    if (messageText || userMessageText) {
      void (async () => {
        try {
          const roster = await buildSubjectRoster(characterName, participantIds);
          const facts = await classifyAmbient({ userText: userMessageText, characterText: messageText, roster, characterName });
          let saved = 0;
          for (const fact of facts) {
            // ONE ROUTING RULE, ONE PLACE (oc4w). This block used to be an
            // inline COPY of resolveFactTarget, and resolveFactTarget's own
            // header still says it "mirrors the live tier-3 routing in api.ts".
            // Two copies of a rule is a guarantee of drift, and it drifted
            // inside a day: qlib moved aboutness from a prose "[about: X]"
            // prefix to a real subjects[] field in facts.ts, and the live turn
            // — the only path that runs on every message — kept minting
            // prefixes and recording no subject at all. 1,552 entries carry one.
            const target = await resolveFactTarget(fact, {
              identityKey, fallbackChatId: chatId, personaName, characterName,
            });
            if (!target) continue;
            console.info(
              `[ME:tier3] subject="${fact.subject ?? "(none)"}" → ${target.scope}:${target.scopeId}` +
              (target.subjects ? ` kind=${target.subjects[0].kind ?? "(unresolved)"}` : " (refused)"),
            );
            const entry = await createEntryIfUnique(target.scope, target.scopeId, {
              lane: fact.lane, summary: target.summary, content: capContent(fact.text), timeContext: timeCtx,
              ...(target.subjects ? { subjects: target.subjects } : {}),
              // Ambient facts describe who someone IS — the trait side of the matrix.
              ...(fact.lane === "character_topics" ? { kind: "trait" as const } : {}),
              // 06pq/s2lw provenance. Traits do not use the same-moment test, but
              // they DO need to be retirable when the reply they came from is
              // thrown away — a re-roll invents identity claims as readily as beats.
              sourceChatId: chatId,
              ...(sourceMessageId ? { sourceMessageId } : {}),
              ...(typeof sourceSwipeIndex === "number" ? { sourceSwipeIndex } : {}),
            });
            if (entry) saved++;
          }
          if (saved > 0) {
            console.info(`[ME:tier3] saved ${saved} ambient fact(s)`);
          }
        } catch (err) {
          console.warn("[ME:tier3] ambient pass failed:", err);
        }
      })();
    }

    // ── Long-form story: windowed granular ingestion (dq9) ────────────────────
    // A multi-page memory told in ONE message would be a single chunk → ~1 beat.
    // Route it through the SAME pipeline a chat-import uses (sourceType "chat":
    // windowed, every passing window analyzed, subject-routed, beats persisted) so
    // a story told ONCE lands with import-parity richness — no re-import needed.
    // Fire-and-forget; only long messages trip it, so cost tracks story length.
    if (longUserStory) {
      void (async () => {
        try {
          // 2pbi: this path passed neither a chat nor a message, so every beat
          // it has ever written is unidentifiable by provenance — one synthetic
          // message means turnStart 0 for all of them, forever. The message id
          // is in scope here and was simply never forwarded.
          //
          // sourceChatId is DELIBERATELY still absent. Tagging these would be
          // more truthful but it is not inert: removeEntriesBySourceChat purges
          // by that field on re-import, and the import path chunks one long
          // message differently, so tagging them makes a re-import delete
          // memories it will not reproduce.
          //
          // citesChatId is the resolution of that dilemma (fqnl): it records
          // which chat these entries came from — making them convictable by
          // the provenance guard — while the purge never reads it.
          const storyMessages = [{ role: "user", content: userMessageText, ...(userSourceMessageId ? { messageId: userSourceMessageId } : {}) }];
          // personaName (qhej): this route already received it and used it for
          // tier-3 routing, but never forwarded it to the pipeline — so the
          // fact pass could not tell the player's persona from a stranger.
          const storyOpts = {
            sourceType: "chat" as const,
            ...(chatId ? { citesChatId: chatId } : {}),
            ...(personaName?.trim() ? { personaName: personaName.trim() } : {}),
          };
          const charLabel = characterName ?? identityKey;
          let r = await runSentimentPipeline(storyMessages, identityKey, charLabel, storyOpts);
          console.info(`[ME:longform] user story (${userMessageText.length} chars) → ${r.beats.length} beat(s)`);

          // THE ZERO-BEAT RESCUE (dq9, measured 2026-08-31 over 154 unique told
          // stories in the live log). This branch was skipping Tier 2's user chunk
          // and then, 13% of the time, capturing nothing itself — so the message
          // this feature exists to preserve was landing NOWHERE. Two of those were
          // over 15,000 characters.
          //
          // WHY WINDOWING CAN CAPTURE LESS THAN THE WHOLE, which is the part that
          // is not obvious: salience is match-COUNT based and compound_boost
          // multiplies once a chunk holds >=2 and again at >=3 matches. Splitting a
          // long telling spreads those matches across windows, so a story whose
          // emotional evidence is DIFFUSE rather than spiky can have every window
          // land under the 0.40 chat floor while the un-windowed message would have
          // cleared it. Size is not the variable — 99,400 chars yielded 56 beats
          // while 18,065 yielded none.
          //
          // So retry at the NARRATIVE floor, which exists for exactly this shape of
          // input. Strictly additive: it runs only when the first pass produced
          // nothing, so it can rescue a lost story but can never dilute a captured
          // one. sourceType stays "chat" — these beats DID come from a chat, and
          // lying about that to borrow a threshold would corrupt their provenance.
          if (r.beats.length === 0) {
            const cfg = loadSentimentConfig();
            const floor = cfg.story_salience_threshold ?? 0.25;
            r = await runSentimentPipeline(storyMessages, identityKey, charLabel, { ...storyOpts, salienceThreshold: floor });
            console.info(`[ME:longform] zero beats at the chat floor — retried at the narrative floor (${floor}) → ${r.beats.length} beat(s)`);
          }
        } catch (err) {
          console.warn("[ME:longform] windowed ingestion failed:", err);
        }
      })();
    }

    return reply.send({ memoryBlock: contextBlock, created, bookmarksExtracted, surfaced });
  });

  // ── POST /api/engine/turn-complete ───────────────────────────────────────
  // Receives the Marinara Engine's turn-complete notification (its
  // TURN_NOTIFY_URL points here). Identifiers only — we read the content back
  // through the engine API, so a swipe cannot leave us holding stale text.
  //
  // Always registered, because it is inert unless the operator configured the
  // engine to call it AND enabled ingestion here. Answers immediately and
  // ingests in the background: the engine sends this on the generation path
  // with a 2s timeout, so holding the connection open for a full analysis pass
  // would make our latency the engine's problem.

  app.post<{
    Body: { chatId?: string; assistantMessageId?: string };
  }>("/api/engine/turn-complete", async (req, reply) => {
    const { chatId, assistantMessageId } = req.body ?? {};
    if (!chatId || !assistantMessageId) {
      return reply.code(400).send({ error: "chatId and assistantMessageId are required" });
    }
    if (process.env.MARINARA_EXTENDER_TURN_HOOK !== "1") {
      return reply.send({ accepted: false, reason: "turn hook disabled" });
    }
    void handleTurnNotification({ chatId, assistantMessageId }, {
      onTurn: (turn) => void handleDetectedTurn(turn),
    });
    return reply.send({ accepted: true });
  });

  // ── POST /api/cleanup ────────────────────────────────────────────────────
  // One-time pool cleanup: ghost prune, dedup pass, transient detection.
  // Safe to run multiple times — idempotent.

  app.post("/api/cleanup", async (_req, reply) => {
    try {
      const result = await runCleanup();
      return reply.send(result);
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : "cleanup failed" });
    }
  });

  // ── POST /api/promote-all ────────────────────────────────────────────────
  // Backfills tier fields across every scope. Safe to run multiple times.
  // Returns { scopes, promoted, pruned }.

  app.post("/api/promote-all", async (_req, reply) => {
    try {
      const result = await runPromotionAll();
      return reply.send(result);
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : "backfill failed" });
    }
  });

  // ── POST /api/snapshot ───────────────────────────────────────────────────
  // Tier 1: called by the extension every 30 minutes of active chat.
  // Summarises the last N messages into character-scope memory entries.
  // Body: { characterId, characterName?, messages: DigestMessage[] }

  app.post<{
    Body: { characterId: string; characterName?: string; messages: DigestMessage[] };
  }>("/api/snapshot", async (req, reply) => {
    const { characterId, characterName, messages } = req.body ?? {};
    if (!characterId || !Array.isArray(messages) || messages.length === 0) {
      return reply.code(400).send({ error: "characterId and messages[] are required" });
    }
    const identityKey = await resolveIdentity(characterId, characterName);
    try {
      const result = await snapshotSession(messages.slice(-40), identityKey, characterName ?? identityKey);
      return reply.send({ created: result.created });
    } catch (err) {
      console.error("[ME:snapshot] failed:", err);
      return reply.code(500).send({ error: "snapshot failed" });
    }
  });

  // ── POST /api/entries/:id/recite ──────────────────────────────────────────
  // Called by the extension when it detects a surfaced memory was used in the
  // AI response (Jaccard similarity check). Increments recitationCount and
  // triggers immediate promotion if the new score crosses a threshold.
  // Body: { scope, scopeId }

  app.post<{
    Params: { id: string };
    Body: { scope: string; scopeId: string };
  }>("/api/entries/:id/recite", async (req, reply) => {
    const { id } = req.params;
    const { scope, scopeId } = req.body ?? {};
    if (!scope || !scopeId) {
      return reply.code(400).send({ error: "scope and scopeId are required" });
    }
    const validScopes = ["global", "character", "chat"] as const;
    if (!validScopes.includes(scope as (typeof validScopes)[number])) {
      return reply.code(400).send({ error: "invalid scope" });
    }
    await recordRecitation(scope as "global" | "character" | "chat", scopeId, id);
    return reply.send({ ok: true });
  });

  // ── POST /api/ingest-commands ─────────────────────────────────────────────
  // Called by Marinara Engine after parsing [remember: ...] or [bookmark: ...]
  // native commands from an AI response. Creates ledger entries and bookmarks
  // without running bookmark decay (decay runs in /api/process-turn each turn).
  // Body: { characterId, chatId, turnNumber?, commands[] }

  app.post<{
    Body: {
      characterId: string;
      characterName?: string;
      chatId: string;
      turnNumber?: number;
      commands: Array<
        | { type: "remember"; lane: Lane; content: string; scope?: Scope }
        | { type: "bookmark"; topic: string; weight: number; why: string; summary: string }
      >;
    };
  }>("/api/ingest-commands", async (req, reply) => {
    const { characterId, characterName, chatId, turnNumber = 0, commands } = req.body ?? {};
    if (!characterId || !chatId) {
      return reply.code(400).send({ error: "characterId and chatId are required" });
    }
    if (!Array.isArray(commands) || commands.length === 0) {
      return reply.send({ created: 0, bookmarksAdded: 0 });
    }

    const identityKey = await resolveIdentity(characterId, characterName);

    let created = 0;
    let bookmarksAdded = 0;

    // Process [remember: ...] commands (dedup + create ledger entries)
    const indexCache = new Map<string, import("./storage.js").IndexEntry[]>();
    for (const cmd of commands) {
      if (cmd.type !== "remember") continue;
      const scope = (cmd.scope ?? "chat") as Scope;
      const scopeId =
        scope === "character" ? identityKey : scope === "global" ? "global" : chatId;
      const rawSummary = cmd.content.replace(/\n+/g, " ").trim();
      if (rawSummary.length < 10) continue;
      const summary = truncateSummary(rawSummary);
      if (refuseExampleEcho(summary, cmd.content, "remember")) continue;

      const cacheKey = `${scope}/${scopeId}/${cmd.lane}`;
      if (!indexCache.has(cacheKey)) {
        const idx = await readIndex(scope, scopeId);
        indexCache.set(
          cacheKey,
          (idx?.entries ?? []).filter((e) => e.lane === cmd.lane),
        );
      }
      const existing = indexCache.get(cacheKey)!;
      const isDupe = isDuplicate(summary, cmd.content ?? "", existing);
      if (isDupe) {
        console.info(`[ME] skipped duplicate entry: "${summary.slice(0, 60)}"`);
        continue;
      }

      const id = `${idPrefix(cmd.lane)}-${nanoid(8)}`;
      const now = today();
      const lane = cmd.lane as Lane;
      const entry: Entry = {
        id,
        lane,
        summary,
        status: "open",
        created: now,
        lastAccessed: now,
        content: cmd.content,
        tokens: estimateTokens(`${summary} ${cmd.content}`),
        // Citation, not ownership (fqnl) — see the remember path above.
        citesChatId: chatId,
      };
      const relativePath = await writeEntry(scope, scopeId, entry);
      await upsertIndexEntry(scope, scopeId, {
        id,
        path: relativePath,
        summary,
        tokens: entry.tokens,
        bodyTerms: harvestBodyTerms(entry.content, summary),
        lane,
        status: "open",
        lastAccessed: now,
        citesChatId: chatId,
      });
      existing.push({
        id,
        path: relativePath,
        summary,
        tokens: entry.tokens,
        lane,
        status: "open",
        lastAccessed: now,
      });
      created++;
    }

    // Process [bookmark: ...] commands (add without decay — decay runs in /process-turn)
    const newBookmarks: import("./storage.js").Bookmark[] = [];
    for (const cmd of commands) {
      if (cmd.type !== "bookmark") continue;
      newBookmarks.push({
        id: nanoid(8),
        topic: cmd.topic,
        summary: cmd.summary,
        weight: Math.max(0, Math.min(1, cmd.weight)),
        why: cmd.why,
        createdTurn: turnNumber,
        lastSeenTurn: NEVER_SURFACED,
        decayRate: 0.97,
      });
      bookmarksAdded++;
    }

    if (newBookmarks.length > 0) {
      await mutateBookmarks("chat", chatId, (existing) => [...existing, ...newBookmarks]);
    }

    if (created > 0 || bookmarksAdded > 0) {
      const parts: string[] = [];
      if (created > 0) parts.push(`${created} ledger entr${created === 1 ? "y" : "ies"}`);
      if (bookmarksAdded > 0) parts.push(`${bookmarksAdded} bookmark${bookmarksAdded === 1 ? "" : "s"}`);
      console.info(`[ME] memory saved — key:${identityKey} chat:${chatId} — ${parts.join(", ")}`);
    }

    return reply.send({ created, bookmarksAdded });
  });

  // ── GET /api/memory-block ─────────────────────────────────────────────────
  // Returns the current memory block without modifying any state.
  // Used by the extension on initial session load to populate the lorebook entry.
  // Query: characterId, chatId

  app.get<{
    Querystring: { characterId: string; chatId: string; characterName?: string };
  }>("/api/memory-block", async (req, reply) => {
    const { characterId, chatId } = req.query;
    if (!characterId || !chatId) {
      return reply.code(400).send({ error: "characterId and chatId are required" });
    }
    // A brand-new character still gets chat and global memories. Its identity is
    // created by the first captured turn, never by this read (evs1).
    const identityKey = (await lookupIdentity(characterId)) ?? characterId;
    const { contextBlock } = await loadContext({ characterId: identityKey, chatId, turnNumber: 0 });
    if (contextBlock) {
      console.info(`[ME] memory loaded — key:${identityKey} chat:${chatId}`);
    }
    return reply.send({ memoryBlock: contextBlock });
  });

  // ── GET /api/scopes ───────────────────────────────────────────────────────
  // Lists all scopes that have data, with entry and bookmark counts.

  app.get("/api/scopes", async (_req, reply) => {
    const results: Array<{
      scope: Scope;
      scopeId: string;
      entryCount: number;
      bookmarkCount: number;
    }> = [];

    for (const scope of VALID_SCOPES) {
      const ids = await listScopeIds(scope);
      for (const scopeId of ids) {
        const [index, bookmarks] = await Promise.all([
          readIndex(scope, scopeId),
          readBookmarks(scope, scopeId),
        ]);
        if (!index && bookmarks.length === 0) continue; // empty scope, skip
        results.push({
          scope,
          scopeId,
          entryCount: index?.entries.length ?? 0,
          bookmarkCount: bookmarks.length,
        });
      }
    }

    return reply.send(results);
  });

  // ── POST /api/analyze-beats ───────────────────────────────────────────────
  // Runs the full sentiment pipeline (Stage 0–3) on a list of chat messages
  // and stores the resulting emotional beats under the character scope.
  // Body: { messages, characterId, characterName, sourceType? }

  app.post<{
    Body: {
      messages: DigestMessage[];
      characterId: string;
      characterName: string;
      sourceType?: "chat" | "story";
      title?: string;   // progress label, e.g. the chat name
      chatId?: string;  // source chat — tags entries + enables clean re-import
    };
  }>("/api/analyze-beats", async (req, reply) => {
    const { messages, characterId, characterName, sourceType = "chat", title, chatId } = req.body ?? {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.code(400).send({ error: "messages array is required and must not be empty" });
    }
    if (!characterId || !characterName) {
      return reply.code(400).send({ error: "characterId and characterName are required" });
    }

    const identityKey = await resolveIdentity(characterId, characterName);

    // Cancel mid-chat when the client aborts (long chats can be 100+ calls).
    const ac = new AbortController();
    req.raw.once("close", () => { if (!reply.raw.writableEnded) ac.abort(); });

    // Stream NDJSON: per-chunk {type:"progress"} events, then a final
    // {type:"done"|"cancelled"|"error"}. Hijack so we control the raw response
    // (CORS is added manually since the onSend hook is bypassed).
    reply.hijack();
    const res = reply.raw;
    const allowOrigin = allowedCorsOrigin(req.headers.origin); // onSend hook is bypassed when hijacked
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
      ...(allowOrigin ? { "Access-Control-Allow-Origin": allowOrigin, "Vary": "Origin" } : {}),
    });
    const send = (obj: unknown) => { try { res.write(JSON.stringify(obj) + "\n"); } catch { /* socket closed */ } };

    try {
      // Clean re-import: drop this chat's prior companion entries first so a
      // re-run replaces rather than piles up. (Beats are idempotent by id.)
      // purged > 0 = a DELIBERATE re-import → force full re-analysis so subject
      // routing redistributes the scene; the resume shortcut stays for first
      // imports and crash-resumes (purged 0).
      let forceReanalyze = false;
      if (chatId) {
        await snapshotScope("character", identityKey); // recover point before a destructive index change
        const purged = await removeEntriesBySourceChat("character", identityKey, chatId);
        if (purged > 0) {
          forceReanalyze = true;
          console.info(`[ME] re-import — cleared ${purged} prior entries for chat ${chatId}; full re-analysis for routing`);
        }
      }
      // Keep the primary character's own turns, the user, and narration with this
      // character. Other NAMED speakers (group chat, or a side character voiced
      // inline via a "Name:" prefix) are routed to the right character below
      // rather than filed here.
      const keep = [characterName, "user", "Narrator"];
      const result = await runSentimentPipeline(messages, identityKey, characterName, {
        sourceType,
        characters: keep,
        progressLabel: title?.trim() || `${characterName} (chat history)`,
        sourceChatId: chatId,
        forceReanalyze,
        signal: ac.signal,
        onProgress: (current, total) => send({ type: "progress", current, total }),
      });

      // STORY imports: route the other named speakers via the alias table
      // (auto-route known, hold unknown). CHAT imports skip this — the
      // pipeline now analyzes every passing chunk and routes per-beat by
      // subject, so a post-hoc speaker pass would double-handle the same
      // chunks ("import once, from either side").
      let pending = 0;
      let autoRouted = 0;
      if (sourceType !== "chat") {
        try {
          const { passing } = await collectPassingClassifications(messages, characterName, { sourceType });
          const orphanItems = passing
            .filter((c) => !keep.some((n) => speakerMatches(c.chunk.speaker, n)))
            .map((c) => ({ classification: c, sourceType, sourceChatId: chatId }));
          if (orphanItems.length) {
            const routed = await routeOrphans(orphanItems);
            pending = routed.held;
            autoRouted = routed.autoRouted;
          }
        } catch (err) {
          console.warn(`[ME] chat orphan routing skipped: ${err instanceof Error ? err.message : err}`);
        }
      }

      console.info(
        `[ME] sentiment pipeline — key:${identityKey} — ${result.beats.length} beats from ${result.chunksTotal} chunks` +
        `${autoRouted ? `, ${autoRouted} auto-routed via alias` : ""}${pending ? `, ${pending} held for resolution` : ""}`,
      );
      send({ type: "done", result: { ...result, pending, autoRouted } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (ac.signal.aborted || msg === "cancelled") send({ type: "cancelled" }); // partial beats saved; resumable
      else send({ type: "error", error: msg });
    }
    try { res.end(); } catch { /* already closed */ }
  });

  // ── POST /api/estimate-beats ──────────────────────────────────────────────
  // Pre-flight cost estimate: runs Stage 0–1 (chunk + classify) only — NO
  // analysis LLM calls — and returns how many analysis calls a real import would
  // make (one per passing chunk). Lets the UI confirm before spending.
  // Body: { messages, characterName? }

  app.post<{
    Body: { messages: DigestMessage[]; characterName?: string };
  }>("/api/estimate-beats", async (req, reply) => {
    const { messages, characterName = "the character" } = req.body ?? {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.send({ chunksTotal: 0, analysisCalls: 0, estTokens: 0 });
    }
    const chunks = await chunkMessages(messages, characterName);
    const passing = classifyChunks(chunks, "chat").filter((c) => c.passesThreshold).length;
    // Rough: each analysis call is ~one chunk + context in, a short JSON out.
    const estTokens = passing * 700;
    return reply.send({ chunksTotal: chunks.length, analysisCalls: passing, estTokens });
  });

  // ── GET /api/beats ────────────────────────────────────────────────────────
  // Returns the beat index (summaries) for a character.
  // Query: characterId, full? (if true, returns full beat objects)

  app.get<{
    Querystring: { characterId: string; full?: string };
  }>("/api/beats", async (req, reply) => {
    const { characterId, full } = req.query;
    if (!characterId) {
      return reply.code(400).send({ error: "characterId is required" });
    }

    const identityKey = await lookupIdentity(characterId);
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });

    if (full === "true") {
      const beats = await readAllBeats(identityKey);
      return reply.send({ beats });
    }

    const index = await readBeatIndex(identityKey);
    return reply.send({ entries: index?.entries ?? [] });
  });

  // ── POST /api/extract-text ───────────────────────────────────────────────
  // Converts a .docx file (sent as base64) to plain text via mammoth.
  // .txt files are handled client-side and don't need this endpoint.
  // Body: { filename: string; data: string }  (data = base64-encoded file bytes)

  app.post<{
    Body: { filename: string; data: string };
  }>("/api/extract-text", async (req, reply) => {
    const { filename, data } = req.body ?? {};
    if (!filename || !data) {
      return reply.code(400).send({ error: "filename and data are required" });
    }
    const ext = filename.split(".").pop()?.toLowerCase();
    if (ext !== "docx") {
      return reply.code(400).send({ error: "only .docx is supported; read .txt client-side" });
    }
    try {
      const buffer = Buffer.from(data, "base64");
      const result = await mammoth.extractRawText({ buffer });
      return reply.send({ text: result.value });
    } catch (err) {
      return reply.code(500).send({
        error: err instanceof Error ? err.message : "Failed to extract text from .docx",
      });
    }
  });

  // ── POST /api/ingest-story ────────────────────────────────────────────────
  // Parses a prose story/narrative into emotional beats via the sentiment
  // pipeline. The LLM first adds "Name: " attribution prefixes so the chunker
  // can do per-speaker analysis; paragraph split is used as fallback.
  // Body: { characterId, characterName, text, characters?, povCharacter?, sourceType? }
  // characters: only beats for these speakers are saved; others are dropped.
  // povCharacter: "Narrator" chunks are relabeled to this name (use for first-person prose).

  app.post<{
    Body: {
      characterId: string;
      characterName: string;
      text: string;
      characters?: string[];
      povCharacter?: string;
      sourceType?: "chat" | "story";
      title?: string;       // label for console progress (e.g. the file name)
      progress?: boolean;   // override the MARINARA_EXTENDER_PROGRESS toggle
      useExternal?: boolean; // attribute via external API + larger windows
      // Multi-character: route beats to several characters from one import. Each
      // gets the chunks whose speaker matches its names. Falls back to a single
      // assignment built from characterId/characterName/characters when omitted.
      assignments?: Array<{ characterId: string; characterName?: string; names?: string[] }>;
    };
  }>("/api/ingest-story", async (req, reply) => {
    const {
      characterId,
      characterName,
      text,
      characters = [],
      povCharacter,
      sourceType = "story",
      title,
      progress,
      useExternal = false,
      assignments,
    } = req.body ?? {};

    if (!characterId || !characterName) {
      return reply.code(400).send({ error: "characterId and characterName are required" });
    }
    if (!text?.trim()) {
      return reply.code(400).send({ error: "text is required" });
    }

    // Normalize to a list of assignments. Single-character requests (no
    // assignments) become one assignment from the open character + names.
    const rawAssignments = (assignments && assignments.length)
      ? assignments
      : [{ characterId, characterName, names: characters }];

    // Resolve each to a stable identity key up front.
    const targets = [];
    for (const a of rawAssignments) {
      if (!a.characterId) continue;
      const name = a.characterName ?? characterId;
      const key = await resolveIdentity(a.characterId, a.characterName);
      const names = (a.names ?? []).map((n) => n.trim()).filter(Boolean);
      targets.push({ identityKey: key, characterName: name, names });
    }
    if (targets.length === 0) {
      return reply.code(400).send({ error: "no valid character assignments" });
    }

    // Remember each assignment as an alias so the same speaker labels auto-route
    // on future imports (mirrors how Pending-tab resolution sticks). Best-effort.
    try {
      for (const t of targets) {
        await addAlias(t.identityKey, t.characterName, t.characterName); // ensure canonical record
        for (const n of t.names) await addAlias(t.identityKey, t.characterName, n);
      }
    } catch (err) {
      console.warn(`[ME] alias recording skipped: ${err instanceof Error ? err.message : err}`);
    }

    const label = title?.trim() || characterName;
    const primaryKey = targets[0]!.identityKey;
    // Attribution hint + cache key cover every assigned speaker name.
    const unionNames = [...new Set(targets.flatMap((t) => t.names))];

    // Cancel the import when the client aborts the request (the Cancel button).
    const ac = new AbortController();
    req.raw.once("close", () => { if (!reply.raw.writableEnded) ac.abort(); });

    try {
      const progressReport = new Progress(label, progress ?? progressEnabled());

      // Resumable import job (shared across all target characters): cache
      // attributed windows keyed by text + options. Stored under the primary
      // character so a re-run with the same setup resumes attribution.
      const jobKey = computeJobKey(text, { povCharacter, characters: unionNames, useExternal });
      const job = (await loadJob(primaryKey, jobKey)) ?? {
        jobKey, title: label, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        attributedWindows: [],
      };
      const cachedCount = (job.attributedWindows ?? []).filter(Boolean).length;
      progressReport.stage(
        cachedCount > 0
          ? `resuming "${label}" — ${cachedCount} attributed window(s) cached`
          : `importing "${label}" — attributing text${useExternal ? " (external)" : ""}...`,
      );

      const { messages, method } = await parseStoryToMessages(text, {
        characters: unionNames,
        useExternal,
        signal: ac.signal,
        onWindow: (current, total) => progressReport.tick(current, total, "window"),
        cachedWindows: job.attributedWindows,
        onWindowDone: async (index, msgs) => {
          (job.attributedWindows ??= [])[index] = msgs;
          await saveJob(primaryKey, job);
        },
      });
      job.method = method;
      await saveJob(primaryKey, job);
      progressReport.stage(`attribution complete (${method}) — ${targets.length} character(s)`);

      // Analyze + encode per character. Chunks are disjoint by speaker, so each
      // chunk is analyzed once overall; resume skips done chunks per character.
      const perCharacter = [];
      let speakers: string[] = [];
      let chunksTotal = 0;
      for (const t of targets) {
        const r = await runSentimentPipeline(messages, t.identityKey, t.characterName, {
          sourceType,
          characters: t.names.length ? t.names : undefined,
          povCharacter,
          progressLabel: targets.length > 1 ? `${label} — ${t.characterName}` : label,
          progress,
          signal: ac.signal,
        });
        perCharacter.push({
          characterName: t.characterName,
          identityKey: t.identityKey,
          beats: r.beats.length,
          skipped: r.skipped,
          chunksFiltered: r.chunksFiltered,
          chunksFailed: r.chunksFailed,
        });
        if (!speakers.length) speakers = r.speakers;
        chunksTotal = r.chunksTotal;
      }

      // Route speakers that matched NO assigned character through the alias
      // table instead of dropping them: exact alias → routed now; otherwise held
      // in the pool for resolution. Best-effort — never fail the import on this.
      let pending = 0;
      let autoRouted = 0;
      try {
        const { passing } = await collectPassingClassifications(messages, targets[0]!.characterName, { sourceType, povCharacter });
        const assignedNames = unionNames.length ? unionNames : targets.map((t) => t.characterName);
        const orphanItems = passing
          .filter((c) => !assignedNames.some((n) => speakerMatches(c.chunk.speaker, n)))
          .map((c) => ({ classification: c, sourceType }));
        if (orphanItems.length) {
          const routed = await routeOrphans(orphanItems);
          pending = routed.held;
          autoRouted = routed.autoRouted;
        }
      } catch (err) {
        console.warn(`[ME] orphan routing skipped: ${err instanceof Error ? err.message : err}`);
      }

      // All characters done — drop the cached attribution job.
      await deleteJob(primaryKey, jobKey);
      const totalBeats = perCharacter.reduce((s, c) => s + c.beats, 0) + autoRouted;
      const totalResumed = perCharacter.reduce((s, c) => s + c.skipped, 0);
      console.info(
        `[ME] story ingest — method:${method} — ${targets.length} char(s), ${totalBeats} new beats` +
        `${totalResumed ? `, ${totalResumed} resumed` : ""}` +
        `${autoRouted ? `, ${autoRouted} auto-routed via alias` : ""}` +
        `${pending ? `, ${pending} held for speaker resolution` : ""}`,
      );
      return reply.send({ parseMethod: method, speakers, chunksTotal, beats: totalBeats, perCharacter, pending, autoRouted });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (ac.signal.aborted || msg === "cancelled") {
        console.info(`[ME] story ingest cancelled — primary:${primaryKey}`);
        if (!reply.raw.writableEnded) return reply.code(499).send({ cancelled: true });
        return; // client already gone
      }
      return reply.code(500).send({ error: msg || "Story ingest failed" });
    }
  });

  // ── DELETE /api/beats/:characterId ───────────────────────────────────────
  // Wipes all saved beats for a character (index + individual files).
  // Use before re-ingesting a story with corrected settings (e.g. POV char).

  app.delete<{
    Params: { characterId: string };
  }>("/api/beats/:characterId", async (req, reply) => {
    const { characterId } = req.params;
    if (!characterId) return reply.code(400).send({ error: "characterId is required" });
    const identityKey = await lookupIdentity(characterId);
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });
    await snapshotScope("character", identityKey); // recover point before wiping beats
    const deleted = await clearBeats(identityKey);
    const jobs = await clearJobs(identityKey); // also drop cached import progress
    console.info(`[ME] beats cleared — key:${identityKey} — ${deleted} beats removed, ${jobs} import job(s) cleared`);
    return reply.send({ ok: true, deleted });
  });

  // ── POST /api/beats-to-entries ────────────────────────────────────────────
  // Backfill: create retrievable character_topics ledger entries from a
  // character's stored beats. Needed for beats imported before the pipeline
  // wrote companion entries (the loader reads entries, not beats). Deduped and
  // idempotent — safe to run repeatedly.
  // Body: { characterId, characterName? }

  app.post<{
    Body: { characterId?: string; characterName?: string; identityKey?: string };
  }>("/api/beats-to-entries", async (req, reply) => {
    const { characterId, identityKey: directKey } = req.body ?? {};
    if (!characterId && !directKey) return reply.code(400).send({ error: "characterId or identityKey is required" });
    // identityKey targets an existing store directly (backfill/admin); characterId
    // is the normal path from the extension.
    const identityKey = directKey ?? await lookupIdentity(characterId!);
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });
    const beats = await readAllBeats(identityKey);
    let created = 0;
    for (const beat of beats) {
      const { summary, content } = companionEntryFromBeat(beat);
      if (!summary) continue;
      const entry = await createEntryIfUnique("character", identityKey, {
        lane: "character_topics", summary, content, kind: "incident",
        ...(beat.sourceChatId ? { sourceChatId: beat.sourceChatId } : {}),
        turnStart: beat.turnStart,
      });
      if (entry) created++;
    }
    console.info(`[ME] beats->entries — key:${identityKey} — ${created} entries created from ${beats.length} beats`);
    return reply.send({ ok: true, beats: beats.length, created });
  });

  // ── Narrative threads (MarinaraExtender-rfx) ──────────────────────────────
  // Registry inspection + health metrics, manual relabel (cast-list labels),
  // and manual close (the scene-conclude hook's server half).

  app.get("/api/threads", async (_req, reply) => {
    const [reg, roster] = await Promise.all([readThreadRegistry(), buildSubjectRoster()]);
    const health = await threadRegistryHealth(roster);
    return reply.send({ threads: reg.threads, health });
  });

  app.patch<{ Params: { id: string }; Body: { label?: string } }>("/api/threads/:id", async (req, reply) => {
    const label = req.body?.label?.trim();
    if (!label) return reply.code(400).send({ error: "label is required" });
    const ok = await relabelThread(req.params.id, label);
    if (!ok) return reply.code(404).send({ error: "thread not found" });
    console.info(`[ME:threads] relabeled ${req.params.id} → "${label}"`);
    return reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/api/threads/:id/close", async (req, reply) => {
    const ok = await closeThread(req.params.id);
    if (!ok) return reply.code(404).send({ error: "thread not found or already closed" });
    console.info(`[ME:threads] closed ${req.params.id}`);
    return reply.send({ ok: true });
  });

  // ── Fact supersession audit (FR2 → FR3/FR4 input) ─────────────────────────
  app.get("/api/supersessions", async (_req, reply) => {
    return reply.send({ candidates: await readSupersessionCandidates() });
  });

  // ── Retired facts + rollback (FR4 / 3pl) ──────────────────────────────────
  // The "Retired" section of the ledger UI: list superseded CHARACTER-scope facts
  // (where the curator/sweep operate) and let the user roll one back — undo (both
  // active) or flip (re-supersede the replacement). Character-scoped via the same
  // characterId -> identityKey resolution the other character routes use. Human-
  // initiated only; the system never auto-rolls-back.
  app.get<{ Querystring: { characterId?: string; characterName?: string } }>("/api/retired", async (req, reply) => {
    const { characterId } = req.query;
    if (!characterId) return reply.code(400).send({ error: "characterId is required" });
    const identityKey = await lookupIdentity(characterId);
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });
    return reply.send({ retired: await listRetired("character", identityKey) });
  });

  app.post<{ Body: { characterId?: string; characterName?: string; id?: string; flip?: boolean } }>("/api/rollback", async (req, reply) => {
    const { characterId, id, flip } = req.body ?? {};
    if (!characterId || !id) return reply.code(400).send({ error: "characterId and id are required" });
    const identityKey = await lookupIdentity(characterId);
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });
    const res = await rollback("character", identityKey, id, { flip: !!flip });
    if (!res) return reply.code(404).send({ error: "not a superseded entry" });
    return reply.send({ ok: true, ...res });
  });

  // ── Scene recaps — recap-layer FLOOR (MarinaraExtender-2cu) ───────────────
  // The extension detects engine scene-conclude summaries (narrator return
  // messages in the origin chat) and feeds them here, once per participant.
  // Idempotent per (character, scene).

  app.post<{
    Body: {
      characterId: string;
      characterName?: string;
      summary: string;
      sceneChatId?: string;
      sceneName?: string;
      concludedAt?: string;
    };
  }>("/api/scene-recap", async (req, reply) => {
    const { characterId, characterName, summary, sceneChatId, sceneName, concludedAt } = req.body ?? {};
    if (!characterId || !summary?.trim()) {
      return reply.code(400).send({ error: "characterId and summary are required" });
    }
    const identityKey = await resolveIdentity(characterId, characterName);
    const result = await ingestSceneRecap({ identityKey, summary, sceneChatId, sceneName, concludedAt });
    if (!result) return reply.code(400).send({ error: "summary too short to ingest" });
    return reply.send({ ok: true, ...result });
  });

  app.get<{ Querystring: { characterId?: string; identityKey?: string; characterName?: string } }>(
    "/api/arcs",
    async (req, reply) => {
      const { characterId, identityKey: directKey } = req.query ?? {};
      if (!characterId && !directKey) return reply.code(400).send({ error: "characterId or identityKey is required" });
      const identityKey = directKey ?? await lookupIdentity(characterId!);
      if (!identityKey) return reply.code(404).send({ error: "unknown character" });
      const [file, memberships] = await Promise.all([readArcs(identityKey), readArcMemberships(identityKey)]);
      return reply.send({ arcs: file.arcs, memberships, ingestedScenes: file.ingestedScenes });
    },
  );

  // ── POST /api/pre-turn — kill the one-turn recall lag (1ba) ───────────────
  // Called by the extension BEFORE the engine generates, with the OUTGOING
  // user message as the relevance signal. LLM-free: just loadContext + return
  // the block; the extension writes it to the lorebook and then lets the
  // generation proceed. No capture, no credit stamping (post-turn owns both).
  app.post<{
    Body: {
      characterId: string;
      characterName?: string;
      chatId: string;
      userText?: string;
      /** Chat mode as the Engine reports it. Drives the injection gate. */
      mode?: string;
      /** Whether our agent is in this chat's activeAgentIds. */
      agentActive?: boolean;
    };
  }>("/api/pre-turn", async (req, reply) => {
    const { characterId, chatId, userText = "", mode, agentActive = false } = req.body ?? {};
    if (!characterId || !chatId) {
      return reply.code(400).send({ error: "characterId and chatId are required" });
    }
    // WHERE WE ARE ALLOWED TO INJECT, decided HERE rather than in the package.
    //
    // The Engine calls the contributor for every generation in every chat, so
    // something has to say no. It lives in the sidecar because the rule differs
    // per mode for a reason the package cannot see (the Engine's Chat Settings
    // drawer has no agent picker in conversation mode), and because a setting
    // the sidecar owns is reachable from /setup and cannot be invalidated by an
    // Engine update. See injection-policy.ts.
    //
    // Callers that send no mode (the pre-hdq1 extension shape, and tests) are
    // treated as explicitly permitted: they predate this gate and were already
    // an intentional call.
    if (mode !== undefined) {
      const decision = decideInjection(mode, agentActive);
      if (!decision.allow) {
        console.info(`[ME:pre-turn] chat:${chatId} — no injection (${decision.reason})`);
        return reply.send({ memoryBlock: "", surfaced: 0, skipped: decision.reason });
      }
    }

    const startedAt = performance.now();
    // Started first so a cold model gets the longest head start, and not awaited:
    // it only has to be ready by the recap search, or failing that the next turn.
    void warmEmbeddingModel();

    // Recall only, so an unknown character is not registered here (evs1). The
    // package sends no name, and minting now would fix the raw card id as its key.
    const identityKey = (await lookupIdentity(characterId)) ?? characterId;

    // RESOLVE THE OUTGOING MESSAGE OURSELVES WHEN THE CALLER HAS NONE (771t).
    //
    // The client extension could pass userText because it wrapped the outgoing
    // fetch. The shipped Engine's prompt-context contributor cannot: it is handed
    // chatId and no messages at all, so the capability package calls this with no
    // userText and we look the message up by chatId.
    //
    // An empty relevance signal is NOT a harmless default here — it would rank on
    // nothing and return the same generic rows every turn, which reads as "memory
    // is on but useless" rather than as a fault. So we say which message we scored
    // against, by id and prefix. That log line IS the conclusive nonce check Mari
    // asked for: paste a nonce into a message and it must appear here, or we are
    // ranking on turn N-1 and everything downstream is plausible and wrong.
    let relevanceText = userText;
    let scoredAgainst = "caller-supplied";
    if (!relevanceText.trim()) {
      const latest = await latestUserMessage(chatId);
      if (latest) {
        relevanceText = latest.text;
        scoredAgainst = `msg:${latest.id}`;
      } else {
        scoredAgainst = "NONE — no user message resolved";
      }
    }

    const { contextBlock, surfaced, recapSearchTimedOut } = await loadContext({
      characterId: identityKey,
      chatId,
      maxRecapWaitMs: PRE_TURN_RECAP_WAIT_MS,
      // READ, do not advance (7mb6). This endpoint rebuilds the block before a
      // generation; the ingest that follows owns the increment. Advancing here
      // would count one exchange twice and, worse, hand the bookmark guard a
      // number that differs from the one the mint will use.
      turnNumber: await currentTurn(chatId),
      recentText: relevanceText,
      skipCredit: true,
    });
    const elapsedMs = Math.round(performance.now() - startedAt);
    console.info(
      `[ME:pre-turn] ${identityKey} chat:${chatId} — ${surfaced.length} entries in ${elapsedMs}ms, scored against ${scoredAgainst}: ` +
        `"${relevanceText.slice(0, 80).replace(/\s+/g, " ")}"`,
    );
    if (recapSearchTimedOut) {
      console.warn(
        `[ME:pre-turn] chat:${chatId} — sent without semantic recaps: the embedding model was not ready within ` +
          `${PRE_TURN_RECAP_WAIT_MS}ms. It keeps loading for the next message.`,
      );
    }
    if (elapsedMs >= PRE_TURN_WARN_MS) {
      console.warn(
        `[ME:pre-turn] chat:${chatId} — SLOW: ${elapsedMs}ms. The Engine drops the memory block after ` +
          `${ENGINE_CONTRIBUTOR_LIMIT_MS}ms, so this reply ${elapsedMs >= ENGINE_CONTRIBUTOR_LIMIT_MS ? "went" : "may have gone"} without memories.`,
      );
    }
    return reply.send({ memoryBlock: contextBlock, surfaced: surfaced.length });
  });

  // Close the loop opened by /api/pre-turn: confirm the block we built actually
  // reached the prompt (MarinaraExtender-sph8).
  //
  // Assembling a block and shipping it are different events. On the lorebook
  // path they were indistinguishable — a stale entry, a failed write and a
  // truncating consumer all presented as "the character didn't remember", and
  // all three got misfiled as retrieval bugs. The caller sends back the text it
  // observed in the dispatched prompt (or null if it was absent); we hash it
  // against this turn's receipt and record confirmed / mismatch.
  //
  // `block: null` is a legitimate, meaningful call — "I looked and it was not
  // there" is exactly the signal this endpoint exists to capture, so it must
  // never be treated as a missing parameter.
  app.post<{ Body: { chatId?: string; block?: string | null } }>(
    "/api/prompt-accepted",
    async (req, reply) => {
      const { chatId, block = null } = req.body ?? {};
      if (!chatId) return reply.code(400).send({ error: "chatId is required" });
      const status = await confirmInjection(chatId, block ?? null);
      if (status === "mismatch") {
        console.warn(`[ME:prompt-accepted] chat:${chatId} — injected block did NOT match this turn's receipt`);
      }
      return reply.send({ ok: true, status });
    },
  );

  // ── Receipts (read) ───────────────────────────────────────────────────────
  // The retrieval decision, readable. These back the "why didn't it remember X"
  // view: what was considered, what was chosen and why, what was rejected and
  // why. Read-only and non-mutating, so no CSRF token is needed.

  app.get("/api/receipts", async (_req, reply) => {
    return reply.send({ receipts: await listReceipts() });
  });

  app.get<{ Params: { chatId: string } }>("/api/receipts/:chatId", async (req, reply) => {
    const receipt = await readReceipt(req.params.chatId).catch(() => null);
    if (!receipt) return reply.code(404).send({ error: "no receipt for this chat yet" });
    return reply.send(receipt);
  });

  // ── Held for review (4z0h) ────────────────────────────────────────────────
  // The lane a90l writes to: re-rolls whose retirement did NOT settle the matter,
  // because the memory had already been used before the reply was thrown away.
  // Read-only, so no CSRF token.

  app.get("/api/held", async (_req, reply) => {
    const held = await readHeld().catch(() => []);
    // The population those records were drawn from (385b). Sent alongside rather
    // than as its own route: the numerator and the denominator have to arrive
    // together or the view can render one without the other, which is the exact
    // ambiguity the number exists to remove.
    const examined = await readExamined().catch(() => 0);
    // Only the discarded-swipe records. The same file also carries the curator's
    // withheld verdicts (mjp), which are a different lane with different actions
    // — filter here rather than teaching the view to ignore what it cannot act on.
    return reply.send({ held: held.filter((h) => h.reasons?.includes("discarded-swipe")), examined });
  });

  // Settle one: optionally restore the discarded memory, or the older memory it
  // displaced, then stamp the record so it leaves the lane.
  //
  // "dismiss" mutates NOTHING — the memory is already retired and this only
  // acknowledges it. Kept as an explicit action rather than an implicit read
  // receipt, because a lane that empties itself when you look at it cannot be
  // used as a to-do list.
  app.post<{
    Body: { id?: string; action?: "dismiss" | "restore-entry" | "restore-displaced";
            scope?: string; scopeId?: string; entryId?: string; displacedId?: string };
  }>("/api/held/resolve", async (req, reply) => {
    const { id, action = "dismiss", scope, scopeId, entryId, displacedId } = req.body ?? {};
    if (!id) return reply.code(400).send({ error: "id is required" });

    const validScopes = ["global", "character", "chat"] as const;
    const needsScope = action === "restore-entry" || action === "restore-displaced";
    if (needsScope && (!scope || !scopeId || !validScopes.includes(scope as Scope))) {
      return reply.code(400).send({ error: "scope and scopeId are required to restore" });
    }

    // Confirm the record is outstanding BEFORE acting. Without this a replay —
    // a tab left open on a card someone already settled — attempts the restore
    // first and reports whatever that failure was ("not a superseded entry"),
    // which is true but answers a question nobody asked. The honest answer is
    // that the record is already gone.
    const outstanding = (await readHeld().catch(() => [])).find((h) => h.id === id);
    if (!outstanding) {
      return reply.code(404).send({ error: "that item has already been settled — reload to see the current list" });
    }

    let restored: string | null = null;
    try {
      if (action === "restore-entry") {
        if (!entryId) return reply.code(400).send({ error: "entryId is required" });
        const ok = await restoreDiscardedEntry(scope as Scope, scopeId!, entryId);
        if (!ok) return reply.code(409).send({ error: "that entry is not a discarded one — nothing restored" });
        restored = entryId;
      } else if (action === "restore-displaced") {
        if (!displacedId) return reply.code(400).send({ error: "displacedId is required" });
        const res = await restoreSupersededEntry(scope as Scope, scopeId!, displacedId);
        if (!res) return reply.code(409).send({ error: "that entry is not a superseded one — nothing restored" });
        restored = displacedId;
      }
    } catch (err) {
      console.error("[ME:held] restore failed:", err);
      return reply.code(500).send({ error: "restore failed" });
    }

    // Stamp last: if the restore failed the record stays in the lane, so a
    // half-finished action is visible rather than silently swallowed.
    const stamped = await resolveHeld([id]).catch(() => 0);
    if (stamped === 0) return reply.code(404).send({ error: "no outstanding held record with that id" });
    return reply.send({ ok: true, restored });
  });

  // ── One-click update (uo4) ────────────────────────────────────────────────
  // Spawns the visible updater console; it stops this process, pulls, builds,
  // and relaunches. CSRF guard applies (mutating route).
  app.post("/api/update", async (_req, reply) => {
    const launched = spawnUpdater();
    if (!launched) return reply.code(500).send({ error: "updater script not found or failed to launch" });
    return reply.send({ ok: true, message: "updating — the memory server will restart; reload Marinara when it's back" });
  });

  // Run the through-line arc promotion pass on demand (ceiling tier, ajb).
  // The periodic trigger rides process-turn every ARC_PROMOTION_TURNS; this
  // endpoint exists for manual runs and verification.
  app.post<{ Body: { characterId?: string; identityKey?: string; characterName?: string } }>(
    "/api/arcs/promote",
    async (req, reply) => {
      const { characterId, identityKey: directKey, characterName } = req.body ?? {};
      if (!characterId && !directKey) return reply.code(400).send({ error: "characterId or identityKey is required" });
      const identityKey = directKey ?? await lookupIdentity(characterId!);
      if (!identityKey) return reply.code(404).send({ error: "unknown character" });
      const result = await runArcPromotion(identityKey, characterName);
      return reply.send({ ok: true, ...result });
    },
  );

  // ── Speaker resolution (holding pool + alias table) ───────────────────────
  // GET  /api/pending-speakers   — unresolved speaker labels + counts + suggestion
  // POST /api/resolve-speaker    — map | create | ignore a pending speaker
  // GET  /api/aliases            — the full alias table
  // POST /api/aliases            — add an alias (collision-checked)
  // DELETE /api/aliases          — remove an alias
  // GET  /api/ignored-speakers   — ignored groups (undo affordance)
  // POST /api/restore-speaker    — un-ignore a group back into the pool
  // POST /api/orphan-character   — cascade a deleted character's beats back to pool

  app.get("/api/pending-speakers", async (_req, reply) => {
    // Opportunistically hard-delete ignored groups past the 30-day window.
    await purgeExpiredIgnored().catch(() => {});
    const speakers = await listPendingSpeakers();
    return reply.send({ speakers });
  });

  app.post<{
    Body: { label: string; action: "map" | "create" | "ignore"; characterId?: string; characterName?: string };
  }>("/api/resolve-speaker", async (req, reply) => {
    const { label, action, characterId, characterName } = req.body ?? {};
    if (!label?.trim()) return reply.code(400).send({ error: "label is required" });
    const normalized = normalizeLabel(label);

    if (action === "ignore") {
      const { ignored } = await ignoreSpeaker(normalized);
      console.info(`[ME] speaker "${label}" ignored — ${ignored} beat(s) moved to recoverable bucket`);
      return reply.send({ ok: true, action, ignored });
    }

    // map and create are identical server-side: the extension creates the
    // Marinara card first (for "create") and passes the resulting characterId.
    if (action === "map" || action === "create") {
      if (!characterId || !characterName?.trim()) {
        return reply.code(400).send({ error: "characterId and characterName are required to map/create" });
      }
      const identityKey = await resolveIdentity(characterId, characterName);

      // The user has chosen to route THESE held beats to this character — always
      // migrate them. The alias (future auto-routing) is separate: if the label
      // already belongs to a different character, adding it here would silently
      // create an ambiguous mapping that gets held-for-manual forever. So on a
      // collision we migrate the beats but DON'T touch aliases — we report the
      // conflict and let the UI decide future routing (reassign / leave / both).
      const table = await readAliasTable();
      const conflicts = findExactMatches(table, label).filter((m) => m.identityKey !== identityKey);
      const { migrated } = await migratePendingBeats(normalized, identityKey);

      if (conflicts.length > 0) {
        console.info(`[ME] speaker "${label}" ${action} → ${characterName} — ${migrated} migrated; alias collision with ${conflicts.map((c) => c.canonicalName).join(", ")} (not auto-set)`);
        return reply.send({ ok: true, action, identityKey, migrated, collision: conflicts });
      }

      await addAlias(identityKey, characterName.trim(), label.trim());
      console.info(`[ME] speaker "${label}" ${action} → ${characterName} (${identityKey}) — ${migrated} beat(s) migrated`);
      return reply.send({ ok: true, action, identityKey, migrated });
    }

    return reply.code(400).send({ error: `unknown action "${action}"` });
  });

  // ── POST /api/backup ──────────────────────────────────────────────────────
  // Full copy of the YAML memory store to a timestamped sibling folder. The one
  // irreplaceable thing — run before anything risky, or whenever.
  app.post("/api/backup", async (_req, reply) => {
    try {
      const { dir, files } = await backupDataDir();
      console.info(`[ME] backup — ${files} files → ${dir}`);
      return reply.send({ ok: true, dir, files });
    } catch (err) {
      return reply.code(500).send({ error: "backup failed", detail: String(err) });
    }
  });

  app.get("/api/aliases", async (_req, reply) => {
    return reply.send({ aliases: await readAliasTable() });
  });

  app.post<{
    Body: { label: string; characterId?: string; characterName?: string; identityKey?: string; force?: boolean };
  }>("/api/aliases", async (req, reply) => {
    const { label, characterId, characterName, identityKey: directKey, force } = req.body ?? {};
    if (!label?.trim()) return reply.code(400).send({ error: "label is required" });
    if (!directKey && (!characterId || !characterName?.trim())) {
      return reply.code(400).send({ error: "identityKey, or characterId + characterName, is required" });
    }
    const identityKey = directKey ?? (await resolveIdentity(characterId!, characterName));

    // Collision: label already maps to a DIFFERENT character. Refuse unless forced
    // so the UI can prompt the user to pick an owner (spec §6).
    const table = await readAliasTable();
    const conflicts = findExactMatches(table, label).filter((m) => m.identityKey !== identityKey);
    if (conflicts.length > 0 && !force) {
      return reply.code(409).send({ error: "alias collision", collision: conflicts });
    }
    await addAlias(identityKey, characterName?.trim() || directKey || "", label.trim());
    return reply.send({ ok: true, identityKey, label: label.trim() });
  });

  app.delete<{
    Body: { identityKey: string; label: string };
  }>("/api/aliases", async (req, reply) => {
    const { identityKey, label } = req.body ?? {};
    if (!identityKey?.trim() || !label?.trim()) {
      return reply.code(400).send({ error: "identityKey and label are required" });
    }
    await removeAlias(identityKey.trim(), label.trim());
    return reply.send({ ok: true });
  });

  app.get("/api/ignored-speakers", async (_req, reply) => {
    return reply.send({ ignored: await listIgnoredSpeakers() });
  });

  app.post<{
    Body: { label: string };
  }>("/api/restore-speaker", async (req, reply) => {
    const { label } = req.body ?? {};
    if (!label?.trim()) return reply.code(400).send({ error: "label is required" });
    const { restored } = await restoreIgnored(label.trim());
    return reply.send({ ok: true, restored });
  });

  app.post<{
    Body: { characterId: string; characterName?: string };
  }>("/api/orphan-character", async (req, reply) => {
    const { characterId } = req.body ?? {};
    if (!characterId?.trim()) return reply.code(400).send({ error: "characterId is required" });
    const identityKey = await lookupIdentity(characterId.trim());
    if (!identityKey) return reply.code(404).send({ error: "unknown character" });
    const { orphaned } = await orphanCharacterBeats(identityKey);
    console.info(`[ME] character ${identityKey} orphaned — ${orphaned} beat(s) returned to holding pool`);
    return reply.send({ ok: true, identityKey, orphaned });
  });

  // ── GET /api/identity ─────────────────────────────────────────────────────
  // Lists all known character identities with their card-ID mappings.

  app.get("/api/identity", async (_req, reply) => {
    const entries = await getIdentityMap();
    return reply.send({ entries });
  });

  // ── GET/PUT /api/user-identity ────────────────────────────────────────────
  // The user's DECLARED identity (egj3) — distinct from /api/identity above,
  // which maps character CARD ids to stable keys. This is who the human is.
  // Declared rather than inferred because the corpus cannot supply it: measured
  // on the live store, the character's surname and the user's never once appear
  // in the same entry, so nothing in the text separates them.

  app.get("/api/user-identity", async (_req, reply) => {
    return reply.send({ identity: await readUserIdentity() });
  });

  app.put<{
    Body: { canonical?: string; aliases?: string[]; excludes?: string[] };
  }>("/api/user-identity", async (req, reply) => {
    const { canonical, aliases, excludes } = req.body ?? {};
    if (!canonical?.trim()) {
      return reply.code(400).send({ error: "canonical is required" });
    }
    for (const [field, value] of [["aliases", aliases], ["excludes", excludes]] as const) {
      if (value !== undefined && !Array.isArray(value)) {
        return reply.code(400).send({ error: `${field} must be an array of strings` });
      }
    }
    const identity = await writeUserIdentity({ canonical, aliases, excludes });
    console.info(`[ME:identity] user declared as "${identity.canonical}" — ${identity.aliases.length} form(s), ${identity.excludes.length} exclusion(s)`);
    return reply.send({ identity });
  });

  // ── POST /api/identity/relink ─────────────────────────────────────────────
  // Points a (new) card ID at an existing identity key.
  // Use after recreating a card to preserve its memories.
  // Body: { characterId, identityKey }

  app.post<{
    Body: { characterId: string; identityKey: string };
  }>("/api/identity/relink", async (req, reply) => {
    const { characterId, identityKey } = req.body ?? {};
    if (!characterId || !identityKey) {
      return reply.code(400).send({ error: "characterId and identityKey are required" });
    }
    try {
      await relinkIdentity(characterId, identityKey);
      return reply.send({ ok: true, characterId, identityKey });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── PATCH /api/identity/name ─────────────────────────────────────────────
  // Update the display name stored for an identity key.
  // Body: { identityKey, name }

  app.patch<{
    Body: { identityKey: string; name: string };
  }>("/api/identity/name", async (req, reply) => {
    const { identityKey, name } = req.body ?? {};
    if (!identityKey?.trim() || !name?.trim()) {
      return reply.code(400).send({ error: "identityKey and name are required" });
    }
    try {
      await updateIdentityName(identityKey.trim(), name.trim());
      return reply.send({ ok: true, identityKey, name: name.trim() });
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── PATCH /api/identity/:characterId ─────────────────────────────────────
  // Rename the identity key bound to a character ID.
  // Body: { newKey }

  app.patch<{
    Params: { characterId: string };
    Body: { newKey: string };
  }>("/api/identity/:characterId", async (req, reply) => {
    const { characterId } = req.params;
    const { newKey } = req.body ?? {};
    if (!newKey?.trim()) {
      return reply.code(400).send({ error: "newKey is required" });
    }

    // Find the current key for this characterId.
    const entries = await getIdentityMap();
    const current = entries.find((e) => e.characterId === characterId);
    if (!current) {
      return reply.code(404).send({ error: `No identity mapping found for characterId "${characterId}"` });
    }

    try {
      await renameIdentityKey(current.identityKey, newKey);
      return reply.send({ ok: true, oldKey: current.identityKey, newKey: newKey.trim() });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── GET /api/identity/:key/export ─────────────────────────────────────────
  // Returns a portable JSON bundle of all memories for an identity key.
  // Use for backup or moving a character's memories to another installation.

  app.get<{
    Params: { key: string };
  }>("/api/identity/:key/export", async (req, reply) => {
    const { key } = req.params;
    try {
      const bundle = await exportIdentity(key);
      return reply
        .header("Content-Disposition", `attachment; filename="${key}-memories.json"`)
        .send(bundle);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── POST /api/identity/import ─────────────────────────────────────────────
  // Imports a previously exported memory bundle.
  // Body: the IdentityExportBundle JSON, optionally with targetKey to override the key.

  app.post<{
    Body: IdentityExportBundle & { targetKey?: string };
  }>("/api/identity/import", async (req, reply) => {
    const { targetKey, ...bundle } = req.body ?? {};
    if (!bundle.version || !bundle.identityKey) {
      return reply.code(400).send({ error: "invalid bundle: missing version or identityKey" });
    }
    try {
      const resolvedKey = await importIdentity(bundle as IdentityExportBundle, targetKey);
      return reply.code(201).send({
        ok: true,
        identityKey: resolvedKey,
        entriesImported: bundle.entries?.length ?? 0,
        beatsImported: bundle.beats?.length ?? 0,
      });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Backfill (outage recovery) ────────────────────────────────────────────
  // Replay a window of engine history through the live ingestion path. Runs
  // IN-PROCESS on purpose — a separate script would be a second uncoordinated
  // writer to the store and lorebooks (1akw). See backfill.ts for the design.
  //
  // POST /api/backfill  { from, to?, chatId?, dryRun? }  — starts (or dry-runs)
  //   Dry runs execute inline and return the report. Real runs go async —
  //   274 turns of local-model analysis is an hours-shaped job, not a request —
  //   and return 202 immediately.
  // GET  /api/backfill  — progress + the last report.

  app.post<{
    Body: { from?: string; to?: string; chatId?: string; dryRun?: boolean };
  }>("/api/backfill", async (req, reply) => {
    const { from, to, chatId, dryRun } = req.body ?? {};
    if (!from || Number.isNaN(Date.parse(from))) {
      return reply.code(400).send({ error: "body.from must be an ISO timestamp (the window's inclusive lower bound)" });
    }
    if (to !== undefined && Number.isNaN(Date.parse(to))) {
      return reply.code(400).send({ error: "body.to must be an ISO timestamp when present" });
    }
    if (backfillProgress().running) {
      return reply.code(409).send({ error: "a backfill is already running — poll GET /api/backfill" });
    }
    if (dryRun) {
      const report = await runBackfill({ from, to, chatId, dryRun: true });
      return reply.send(report);
    }
    void runBackfill({ from, to, chatId }).catch((e) => console.error(`[ME:backfill] failed — ${String(e)}`));
    return reply.code(202).send({ started: true, note: "poll GET /api/backfill for progress" });
  });

  app.get("/api/backfill", { logLevel: "silent" }, async (_req, reply) => {
    return reply.send(backfillProgress());
  });
}
