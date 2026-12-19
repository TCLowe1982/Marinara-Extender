// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Prompt examples must be invented, and must be refused if they come back as
// memories (MarinaraExtender-uwyf). bait-warrant.test.ts does this for the beat
// analyzer; this covers every other prompt whose output is stored.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { registerApiRoutes } from "../api.js";
import { SCENE_FACTS_SYSTEM_PROMPT, SYSTEM_PROMPT } from "../ambient.js";
import { createEntryIfUnique } from "../dedup.js";
import { buildSnapshotSystemPrompt, buildSystemPrompt } from "../digest.js";
import { saveFact } from "../facts.js";
import { memorySystemInstructions } from "../loader.js";
import { collectPrompts } from "../prompt-catalog.js";
import { echoesPromptExample } from "../prompt-examples.js";

const STORED = {
  ambient: SYSTEM_PROMPT,
  scene: SCENE_FACTS_SYSTEM_PROMPT,
  digest: buildSystemPrompt("Aurora"),
  snapshot: buildSnapshotSystemPrompt("Aurora"),
  memory: memorySystemInstructions(),
};

/**
 * Quoted text of 3+ words: an example, or a phrase on the list below. Quotes are
 * paired over the whole prompt because some wrap across lines.
 */
const quoted = (prompt: string) =>
  [...new Set([...prompt.replace(/\s+/g, " ").matchAll(/"([^"]*)"/g)].map((m) => m[1]!.trim()))]
    .filter((s) => s.length >= 10 && s.split(" ").length >= 3 && !s.startsWith("<")); // "<...>" is a schema slot

/**
 * Not guarded on purpose. Each is an instruction, a placeholder, something taught
 * as "do not save", or too ordinary to refuse without losing real memories.
 * An invented fact does not belong here: give it markers in prompt-examples.ts.
 */
const NOT_GUARDED = new Set([
  // ordinary, and filed as short-lived
  "I have a meeting until 5 PM",
  "Mid-way through editing the cover letter.",
  "I want to ask how the party went next time.",
  "User is a paramedic in Leeds.",
  // taught as SKIP
  "She adds an item to the list",
  "He presses his mouth to her shoulder",
  "Her shoulders shake against his palm",
  "Ottoline is being kissed",
  // second halves, saved only with a guarded summary
  "The user hasn't mentioned when the opera opens. Worth asking next session.",
  "The user and Aurora stepped away from the finish line. The conversation shifted from racing to personal matters, and the user admitted being nervous about the prize supper.",
  // phrasing and placeholders
  "according to my notes",
  "I remember from my memory block.",
  "make a note…",
  "keep in mind…",
  "Got it — I'll remember that.",
  "only if it genuinely matters",
  "remember my sister's name is Mei",
  "remember when we went to Rome?",
  "One sentence summary.",
  "would this still be true next week, in a completely different scene?",
]);

describe("prompt examples", () => {
  for (const [name, prompt] of Object.entries(STORED)) {
    it(`${name}: every example is refused if it comes back`, () => {
      const open = quoted(prompt).filter((q) => !echoesPromptExample(q) && !NOT_GUARDED.has(q));
      expect(open.join("\n"), "add markers to prompt-examples.ts, or list it in NOT_GUARDED with a reason").toBe("");
    });
    it(`${name}: the check above is not passing on nothing`, () => {
      expect(quoted(prompt).filter(echoesPromptExample).length).toBeGreaterThan(0);
    });
  }

  it("no prompt teaches with the people and events of a real store", async () => {
    const real = /\b(Mari|Priya|Hargrove|Thomas|TC|Krak[oó]w|Texas|Austin|sapper|MGS3|Elden Ring)\b|attachment theory|chaos goblin|Pact of the Tome/;
    for (const p of await collectPrompts()) expect(p.text.match(real)?.[0], p.id).toBeUndefined();
  });

  it("does not refuse ordinary sentences that share one word with an example", () => {
    for (const s of [
      "The user grew up near a lighthouse in Maine",
      "The user's favourite planet is Neptune",
      "Ottoline is the user's sister",
      "The user sings opera on weekends",
      "The user saw a comet last night",
      "The user explored caves in Kentucky",
      "The user turned 40 and had a birthday party",
    ]) expect(echoesPromptExample(s), s).toBe(false);
  });
});

describe("the guard sits on every path that stores an extracted memory", () => {
  let app: FastifyInstance;
  let dir: string;
  const saved = { ...process.env };
  const entries = async (scope: string, scopeId: string) =>
    (await app.inject({ url: `/api/entries?scope=${scope}&scopeId=${scopeId}&status=all` })).json();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "me-examples-"));
    process.env.MARINARA_EXTENDER_DATA = dir;
    process.env.MARINARA_EXTENDER_EMBED_MODEL = "off";
    app = Fastify();
    registerApiRoutes(app);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    process.env = { ...saved };
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("digests and facts", async () => {
    expect(await createEntryIfUnique("character", "c1", { lane: "user_topics", summary: "The user is writing an opera about a walrus", content: "x" })).toBeNull();
    const echo = { text: "I grew up in a lighthouse on Neptune", fact: "The user grew up in a lighthouse on Neptune", lane: "user_topics" as const, scope: "character" as const, subject: "user" };
    const ctx = { identityKey: "c1", fallbackChatId: "chat-1" };
    expect(await saveFact(echo, ctx)).toBeNull();
    expect(await saveFact(echo, ctx, undefined, { force: true })).toBeNull();
    const real = { ...echo, text: "I grew up in Ohio", fact: "The user grew up in Ohio" };
    expect((await saveFact(real, ctx))?.summary).toBe("The user grew up in Ohio");
    expect(await entries("character", "c1")).toHaveLength(1);
  });

  it("[remember:] commands sent by the client", async () => {
    const cmd = (content: string) => ({ type: "remember", lane: "user_topics", scope: "chat", content });
    const r = await app.inject({
      method: "POST",
      url: "/api/ingest-commands",
      payload: { characterId: "card-1", chatId: "chat-1", commands: [cmd("User's parrot Quillon just turned 8."), cmd("User's parrot Oscar just turned 8.")] },
    });
    expect(r.json().created).toBe(1);
  });

  it("[remember:] tags in a captured reply", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await app.inject({
      method: "POST",
      url: "/api/process-turn",
      payload: {
        characterId: "card-1", characterName: "Aurora", chatId: "chat-1", turnNumber: 1,
        messageText: 'Noted. [remember: lane="user_topics", scope="chat", content="User\'s parrot Quillon just turned 8."] [remember: lane="user_topics", scope="chat", content="User keeps bees on the roof."]',
      },
    });
    const summaries = (await entries("chat", "chat-1")).map((e: { summary: string }) => e.summary);
    expect(summaries).toContain("User keeps bees on the roof.");
    expect(summaries.join()).not.toContain("Quillon");
  });
});
