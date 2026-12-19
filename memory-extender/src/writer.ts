// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Post-processes a completed LLM response:
//   1. Extracts <remember> tags → persistent ledger entries (returned to caller)
//   2. Extracts <bookmark> tags → decaying bookmark signals
//   3. Runs per-turn weight decay on existing bookmarks

import { nanoid } from "./nanoid.js";
import { mutateBookmarks, type Bookmark, type Lane, type Scope } from "./storage.js";

// ── Bookmark parsing ──────────────────────────────────────────────────────────
// Attribute order is intentionally NOT enforced — models vary.
// Each function uses its own regex instance to avoid shared lastIndex state.

export interface ExtractedBookmark {
  topic: string;
  weight: number;
  why: string;
  summary: string;
}

function extractAttr(attrStr: string, name: string): string | undefined {
  const prefix = `${name}="`;
  const start = attrStr.indexOf(prefix);
  if (start === -1) return undefined;
  const valueStart = start + prefix.length;
  const end = attrStr.indexOf('"', valueStart);
  return end === -1 ? undefined : attrStr.slice(valueStart, end);
}

// ── Bracket commands ──────────────────────────────────────────────────────────

const PARAM_KEYS = "lane|content|scope|topic|weight|why|summary";
/** A quote that really ends a value: the tag closes after it, or another param starts. */
const CLOSING_QUOTE = new RegExp(`"(?=\\s*(?:\\]|,?\\s*(?:${PARAM_KEYS})\\s*=))`, "gi");
/** The start of another real tag, which no tag runs past. Not "[remember:]" named in prose. */
const NEXT_TAG = new RegExp(`\\[(?:remember|bookmark):\\s*(?:${PARAM_KEYS})\\s*=`, "i");
const UNQUOTED = new RegExp(`(?:(?!\\s+(?:${PARAM_KEYS})\\s*=)[^,\\]])*`, "iy");

/**
 * Read `key="value", key=value, …]` from the start of `rest`.
 *
 * The values are prose written by a model, so they contain brackets and quotes of
 * their own: `content="Said [quietly] "yes" to it."`. Stopping at the first `]` or
 * `"` saved the memory cut off mid-sentence (26co). Returns null when the text is
 * not well formed, and the caller falls back to the first `]`.
 */
function readParams(rest: string): { params: Map<string, string>; length: number } | null {
  const params = new Map<string, string>();
  const keyRe = new RegExp(`[\\s,]*(${PARAM_KEYS})\\s*=\\s*`, "iy");
  let pos = 0;
  for (;;) {
    const end = /[\s,]*\]/y;
    end.lastIndex = pos;
    if (end.test(rest)) return params.size > 0 ? { params, length: end.lastIndex } : null;

    keyRe.lastIndex = pos;
    const key = keyRe.exec(rest);
    if (!key) return null;
    pos = keyRe.lastIndex;

    let value: string;
    if (rest[pos] === '"') {
      CLOSING_QUOTE.lastIndex = pos + 1;
      const close = CLOSING_QUOTE.exec(rest);
      if (!close) return null;
      value = rest.slice(pos + 1, close.index);
      pos = close.index + 1;
    } else {
      // The model is told to emit weight unquoted.
      UNQUOTED.lastIndex = pos;
      value = UNQUOTED.exec(rest)![0];
      pos += value.length;
    }
    const name = key[1]!.toLowerCase();
    if (!params.has(name)) params.set(name, value.trim());
  }
}

/** The older, blunter reading: everything up to the first `]`. */
function readParamsToFirstBracket(rest: string): { params: Map<string, string>; length: number } | null {
  const close = rest.indexOf("]");
  if (close === -1) return null;
  const body = rest.slice(0, close);
  const params = new Map<string, string>();
  for (const key of PARAM_KEYS.split("|")) {
    const m = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|([^,\\]]+))`, "i").exec(body);
    if (m) params.set(key, (m[1] ?? m[2] ?? "").trim());
  }
  return { params, length: close + 1 };
}

/** Every `[name: …]` command in the text, as its parameters. */
function bracketCommands(text: string, name: "remember" | "bookmark"): Map<string, string>[] {
  const found: Map<string, string>[] = [];
  const open = new RegExp(`\\[${name}:\\s*`, "gi");
  while (open.exec(text) !== null) {
    let rest = text.slice(open.lastIndex);
    const next = NEXT_TAG.exec(rest);
    if (next) rest = rest.slice(0, next.index);
    // A blank line inside a tag usually means it was never closed, so the careful
    // reading stops there. The blunt one may cross it, as it always has.
    const tag = readParams(rest.split(/\n\s*\n/, 1)[0]!) ?? readParamsToFirstBracket(rest);
    if (!tag) continue; // never closed
    found.push(tag.params);
    open.lastIndex += tag.length;
  }
  return found;
}

export function extractBookmarks(text: string): ExtractedBookmark[] {
  const found: ExtractedBookmark[] = [];

  // XML format: <bookmark topic="..." weight="0.8" why="...">summary</bookmark>
  const xmlRe = /<bookmark\b([^>]*)>([\s\S]*?)<\/bookmark>/gi;
  let match: RegExpExecArray | null;
  while ((match = xmlRe.exec(text)) !== null) {
    const attrStr = match[1]!;
    const topic = extractAttr(attrStr, "topic");
    if (!topic) continue;
    const weightRaw = extractAttr(attrStr, "weight");
    found.push({
      topic,
      weight: Math.min(1, Math.max(0, parseFloat(weightRaw ?? "0.5"))),
      why: extractAttr(attrStr, "why") ?? "unspecified",
      summary: match[2]!.trim(),
    });
  }

  // Bracket format: [bookmark: topic="...", weight=0.8, why="...", summary="..."]
  for (const params of bracketCommands(text, "bookmark")) {
    const topic = params.get("topic");
    if (!topic) continue;
    found.push({
      topic,
      weight: Math.min(1, Math.max(0, parseFloat(params.get("weight") ?? "0.5"))),
      why: params.get("why") ?? "unspecified",
      summary: params.get("summary") ?? "",
    });
  }

  return found;
}

// ── Remember tag / command parsing ───────────────────────────────────────────
// Supports both:
//   XML format (legacy):    <remember lane="user_topics" scope="chat">content</remember>
//   Bracket format (Phase 0): [remember: lane="user_topics", content="...", scope="chat"]

const VALID_LANES_SET = new Set<string>(["open_threads", "user_topics", "character_topics"]);
const VALID_SCOPES_SET = new Set<string>(["chat", "character", "global"]);

/** The scope a tag gets when it names none — and, now, when it names one we don't know. */
const DEFAULT_SCOPE: Scope = "character";

export interface ExtractedRemember {
  lane: Lane;
  scope: Scope;
  content: string;
}

// Bad scope values are logged once each, not once per turn. A persistently
// typo-ing emitter should be visible without drowning the log in a duplicate
// line every message.
const warnedScopes = new Set<string>();

/**
 * Resolve the scope named by a tag.
 *
 * The value comes from a MODEL, so it arrives with model-shaped defects: stray
 * casing, surrounding whitespace, a near-miss synonym. Case and whitespace are
 * unambiguous in intent and are simply normalised away.
 *
 * A value we still don't recognise falls back to the SAME default as an omitted
 * one. It used to fall to "chat", which made invalid and omitted disagree — and
 * disagree in the damaging direction, because "chat" is the narrowest scope
 * there is. A typo'd `scope="charcter"` therefore didn't degrade to the default,
 * it quietly buried the memory in the conversation that produced it, where it
 * died with that chat. That presents much later as "she forgot something I told
 * her to remember forever", and triages as a capture gap or a retrieval miss
 * when it is neither: the memory was captured correctly and filed one scope too
 * narrow. Widening the failure to the default is the safe direction — the
 * default is what the author of the tag would have got by saying nothing.
 */
function resolveScope(raw: string | undefined): Scope {
  if (raw === undefined) return DEFAULT_SCOPE;
  const normalized = raw.trim().toLowerCase();
  if (VALID_SCOPES_SET.has(normalized)) return normalized as Scope;
  if (!warnedScopes.has(normalized)) {
    warnedScopes.add(normalized);
    console.warn(
      `[ME] unknown scope ${JSON.stringify(raw)} on a remember tag — filed as "${DEFAULT_SCOPE}". ` +
        `Valid: ${[...VALID_SCOPES_SET].join(" | ")}.`,
    );
  }
  return DEFAULT_SCOPE;
}

export function extractRememberTags(text: string): ExtractedRemember[] {
  const found: ExtractedRemember[] = [];

  // XML format: <remember lane="..." scope="...">content</remember>
  const xmlRe = /<remember\b([^>]*)>([\s\S]*?)<\/remember>/gi;
  let match: RegExpExecArray | null;
  while ((match = xmlRe.exec(text)) !== null) {
    const attrStr = match[1]!;
    const content = match[2]!.trim();
    if (!content) continue;
    const laneRaw = extractAttr(attrStr, "lane") ?? "user_topics";
    found.push({
      lane: (VALID_LANES_SET.has(laneRaw) ? laneRaw : "user_topics") as Lane,
      scope: resolveScope(extractAttr(attrStr, "scope")),
      content,
    });
  }

  // Bracket format: [remember: lane="...", content="...", scope="..."]
  for (const params of bracketCommands(text, "remember")) {
    const content = params.get("content");
    if (!content) continue;
    const laneRaw = params.get("lane") ?? "user_topics";
    found.push({
      lane: (VALID_LANES_SET.has(laneRaw) ? laneRaw : "user_topics") as Lane,
      scope: resolveScope(params.get("scope")),
      content,
    });
  }

  return found;
}

// ── Decay ─────────────────────────────────────────────────────────────────────

export const PRUNE_THRESHOLD = 0.1;

/**
 * "This bookmark has never been surfaced." Deliberately not 0: turnNumber is 0
 * whenever the engine cannot supply one (poller mode, always), so 0 cannot mean
 * both "turn zero" and "never" (7mb6).
 */
export const NEVER_SURFACED = -1;

export function decayBookmarks(bookmarks: Bookmark[]): Bookmark[] {
  return bookmarks
    .map((b) => ({ ...b, weight: b.weight * b.decayRate }))
    .filter((b) => b.weight >= PRUNE_THRESHOLD);
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface ProcessResult {
  bookmarksExtracted: number;
}

export async function processResponse(
  chatId: string,
  turnNumber: number,
  rawText: string,
): Promise<ProcessResult> {
  const extracted = extractBookmarks(rawText);

  // Decay runs every turn regardless of whether new bookmarks were found.
  // Serialized so the read-decay-write can't race with panel edits or ingest.
  await mutateBookmarks("chat", chatId, (current) => {
    const bookmarks = decayBookmarks(current);
    for (const b of extracted) {
      bookmarks.push({
        id: nanoid(),
        topic: b.topic,
        summary: b.summary,
        weight: b.weight,
        why: b.why,
        createdTurn: turnNumber,
        lastSeenTurn: NEVER_SURFACED,
        decayRate: 0.97,
      });
    }
    return bookmarks;
  });
  return { bookmarksExtracted: extracted.length };
}
