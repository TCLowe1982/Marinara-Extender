// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Reading memory must never create or move a character (MarinaraExtender-evs1).
//
// GET /api/retired?characterId=professor_mari passed an identity KEY where a card
// id belongs. The resolver treated it as a new character, minted professor_mari_2
// and moved 8,842 entries onto it, then answered 200 with an empty list.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { registerApiRoutes } from "../api.js";
import { getIdentityMap, resolveIdentity } from "../identity.js";

const CARD = "Z4MZQbJLgLF";
const KEY = "professor_mari";
const NEW_CARD = "Nw_0newCharacterCard1";

let app: FastifyInstance;
let dir: string;
let getRoutes: string[];
const saved = { ...process.env };

/** Everything evs1 damaged: the id map, and which character directories exist. */
const identityState = async () => ({
  map: await readFile(join(dir, "identity-map.yaml"), "utf8"),
  characters: (await readdir(join(dir, "characters"))).sort(),
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "me-identity-"));
  process.env.MARINARA_EXTENDER_DATA = dir;
  process.env.MARINARA_EXTENDER_EMBED_MODEL = "off";
  getRoutes = [];
  app = Fastify();
  app.addHook("onRoute", (r) => {
    if ([r.method].flat().includes("GET")) getRoutes.push(r.url);
  });
  registerApiRoutes(app);
  await app.ready();

  await resolveIdentity(CARD, "Professor Mari");
  const r = await app.inject({
    method: "POST",
    url: "/api/entries",
    payload: { scope: "character", scopeId: KEY, lane: "character_topics", summary: "Keeps a brass telescope.", content: "Bought in Gdansk." },
  });
  expect(r.statusCode).toBe(201);
});
afterEach(async () => {
  await app.close();
  process.env = { ...saved };
  await rm(dir, { recursive: true, force: true });
});

describe("reads never create or move a character", () => {
  it("refuses the exact call that moved the live store", async () => {
    const before = await identityState();
    const r = await app.inject({ url: `/api/retired?characterId=${KEY}` });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain("identity key");
    expect(await identityState()).toEqual(before);
  });

  // Walks the registered routes, so a GET added later is covered too.
  it.each([["an identity key", KEY], ["the key in another case", "Professor_Mari"], ["an unknown card", NEW_CARD]])(
    "no GET route changes anything when given %s",
    async (_label, id) => {
      const before = await identityState();
      const urls = getRoutes.filter((u) => !u.includes("*"));
      expect(urls).toEqual(expect.arrayContaining(["/api/retired", "/api/arcs", "/api/beats", "/api/memory-block"]));
      for (const url of urls) {
        const q = `characterId=${id}&characterName=Someone&chatId=chat-1&scope=character&scopeId=${id}`;
        await app.inject({ url: `${url.replace(/:\w+/g, id)}?${q}` });
        expect(await identityState(), url).toEqual(before);
      }
    },
  );

  it("still reads a known card", async () => {
    const r = await app.inject({ url: `/api/retired?characterId=${CARD}` });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ retired: [] });
  });

  it("answers 404 for a card it has never seen", async () => {
    for (const path of ["retired", "arcs", "beats"]) {
      expect((await app.inject({ url: `/api/${path}?characterId=${NEW_CARD}` })).statusCode, path).toBe(404);
    }
  });

  it("finds data still stored under a raw card id, without migrating it", async () => {
    await mkdir(join(dir, "characters", "legacyCard01"));
    const before = await identityState();
    expect((await app.inject({ url: "/api/beats?characterId=legacyCard01" })).statusCode).toBe(200);
    expect(await identityState()).toEqual(before);
  });
});

describe("routes that act on existing data", () => {
  it.each([
    ["POST", "/api/rollback", { id: "x" }],
    ["POST", "/api/beats-to-entries", {}],
    ["POST", "/api/arcs/promote", {}],
    ["POST", "/api/orphan-character", {}],
    ["DELETE", "/api/beats/:id", undefined],
  ] as const)("%s %s refuses a key and does not register a stranger", async (method, url, body) => {
    const before = await identityState();
    for (const [id, status] of [[KEY, 400], [NEW_CARD, 404]] as const) {
      const r = await app.inject({
        method,
        url: url.replace(":id", id),
        ...(body ? { payload: { ...body, characterId: id, characterName: "Someone" } } : {}),
      });
      expect(r.statusCode).toBe(status);
    }
    expect(await identityState()).toEqual(before);
  });
});

describe("recall for a brand-new character", () => {
  it("pre-turn returns chat memories and leaves registration to the first capture", async () => {
    await app.inject({
      method: "POST",
      url: "/api/entries",
      payload: { scope: "chat", scopeId: "chat-1", lane: "user_topics", summary: "The user is restoring a lighthouse.", content: "The lighthouse lamp needs a new lens." },
    });
    const before = await identityState();
    const r = await app.inject({
      method: "POST",
      url: "/api/pre-turn",
      payload: { characterId: NEW_CARD, chatId: "chat-1", userText: "How is the lighthouse lamp?" },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().memoryBlock).toContain("lighthouse");
    expect(await identityState()).toEqual(before);

    // The capture brings the name, so the key is readable rather than a card id.
    expect(await resolveIdentity(NEW_CARD, "Aurora")).toBe("aurora");
  });
});

describe("creating an identity", () => {
  it("refuses an existing key on write paths too", async () => {
    const before = await identityState();
    await expect(resolveIdentity(KEY, "Professor Mari")).rejects.toThrow("identity key");
    expect(await identityState()).toEqual(before);
  });

  it("keeps every character when several arrive at once", async () => {
    const cards = ["card-a", "card-b", "card-c", "card-d"];
    const keys = await Promise.all(cards.map((c) => resolveIdentity(c, "Aurora")));
    expect(new Set(keys).size).toBe(cards.length);
    const registered = (await getIdentityMap()).map((e) => e.characterId);
    expect(registered.sort()).toEqual([CARD, ...cards].sort());
  });

  it("does not mistake an unreadable map for an empty one", async () => {
    const broken = "entries: [\n  {{{ not yaml";
    await writeFile(join(dir, "identity-map.yaml"), broken);
    await expect(resolveIdentity(NEW_CARD, "Aurora")).rejects.toThrow();
    expect(await readFile(join(dir, "identity-map.yaml"), "utf8")).toBe(broken);
  });
});
