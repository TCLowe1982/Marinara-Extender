// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// A failed external API call must say why (re2b / GitHub #7).
//
// Every lane already survived a refused key; the bug was that surviving looked the
// same as having nothing to say. So these drive the REAL lanes and assert on the
// log line, rather than only testing the classifier they share.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { classifyAmbient } from "../ambient.js";
import { registerApiRoutes } from "../api.js";
import { renderArc } from "../arc-renderer.js";
import { failureFromError, noteExternalFailure, resetExternalFailureLog, testExternalConnection } from "../external-llm.js";
import { analyzeChunks } from "../sentiment/analyzer.js";
import type { ClassificationResult } from "../sentiment/types.js";
import { registerSetupRoutes } from "../setup.js";
import { parseStoryToMessages } from "../story-parser.js";

const KEY = "sk-invented-test-key";
let dir: string;
let warn: ReturnType<typeof vi.spyOn>;
const fetchMock = vi.fn();

const logged = () => warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith("[ME:external]"));
const reply = (status: number, body: unknown = {}) => async () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "me-external-"));
  vi.stubEnv("MARINARA_EXTENDER_DATA", dir);
  vi.stubEnv("MARINARA_EXTENDER_LOCAL_URL", ""); // local off: external is the only model
  vi.stubEnv("MARINARA_EXTENDER_DIGEST_UPSTREAM", "https://api.example.test");
  vi.stubEnv("MARINARA_EXTENDER_DIGEST_MODEL", "example-model");
  vi.stubEnv("MARINARA_EXTENDER_API_KEY", KEY);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetExternalFailureLog();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const chunk = {
  chunk: { speaker: "Orla", text: "I was so proud when the boat finally floated.", turnStart: 0, turnEnd: 0 },
  scores: { joy: 0.9 },
  primaryEmotion: "joy",
  salience: 0.9,
  structuralMatches: [],
  passesThreshold: true,
} as unknown as ClassificationResult;

const lanes: Array<[string, () => Promise<unknown>]> = [
  ["Fact extraction", () => classifyAmbient({ userText: "I work as a glassblower in a small harbour town.", characterText: "" })],
  ["Moment analysis", () => analyzeChunks([chunk])], // no onItem, exactly as the live path calls it
  ["Arc summary", () => renderArc({ characterName: "Orla", beats: [{ beatId: "b1", date: "2026-01-01", summary: "[joy] a boat" }], candidateIds: ["b1"] })],
  ["Speaker labelling", () => parseStoryToMessages("The boat floated at last.\n\nNobody on the quay spoke.")],
];

describe("lanes report a failed external call", () => {
  it.each(lanes)("%s: a refused key is named, and the lane still completes", async (lane, run) => {
    fetchMock.mockImplementation(reply(401, { error: `bad key ${KEY}` }));
    await run(); // must not throw
    expect(fetchMock).toHaveBeenCalled();
    expect(logged()).toEqual([`[ME:external] ${lane} skipped: api.example.test refused the API key (401).`]);
  });

  it("an unreachable server reads differently from a refused key", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await lanes[0]![1]();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("Couldn't reach api.example.test");
  });

  it("no key configured is not a failure", async () => {
    vi.stubEnv("MARINARA_EXTENDER_API_KEY", "");
    await lanes[0]![1]();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged()).toEqual([]);
  });
});

describe("log throttling", () => {
  it("logs a repeat once per window, and again after a reset", () => {
    vi.useFakeTimers();
    try {
      const fail = () => noteExternalFailure("Fact extraction", { kind: "auth", status: 401 });
      fail(); fail();
      expect(logged()).toHaveLength(1);
      noteExternalFailure("Fact extraction", { kind: "unreachable" }); // a different reason is news
      expect(logged()).toHaveLength(2);
      vi.advanceTimersByTime(10 * 60_000);
      fail();
      expect(logged()).toHaveLength(3);
      resetExternalFailureLog();
      fail();
      expect(logged()).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("connection test", () => {
  it.each([
    [401, "auth", "refused the API key (401)"],
    [403, "auth", "refused the API key (403)"],
    [404, "server", "model name"],
    [429, "server", "out of credit"],
    [500, "server", "returned an error (500)"],
  ])("HTTP %i is reported as %s", async (status, reason, text) => {
    fetchMock.mockImplementation(reply(status, { error: `rejected ${KEY}` }));
    const r = await testExternalConnection();
    expect(r).toMatchObject({ ok: false, reason, status });
    expect(r.message).toContain(text);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("tells a timeout, a dead address and a web page apart", async () => {
    expect(failureFromError(new DOMException("slow", "TimeoutError"))).toEqual({ kind: "timeout" });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await testExternalConnection()).toMatchObject({ ok: false, reason: "unreachable" });
    fetchMock.mockImplementationOnce(reply(200, "<!doctype html>"));
    expect(await testExternalConnection()).toMatchObject({ ok: false, reason: "bad_response" });
    fetchMock.mockImplementationOnce(reply(200, { hello: "world" }));
    expect(await testExternalConnection()).toMatchObject({ ok: false, reason: "bad_response" });
  });

  it("passes only when a chat completion comes back", async () => {
    fetchMock.mockImplementation(reply(200, { choices: [{ message: { content: "OK" } }] }));
    expect(await testExternalConnection()).toMatchObject({ ok: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/v1/chat/completions"); // not /v1/models
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("says so when no key is saved, without calling out", async () => {
    vi.stubEnv("MARINARA_EXTENDER_API_KEY", "");
    expect(await testExternalConnection()).toMatchObject({ ok: false, reason: "no_key" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("routes", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = Fastify();
    registerApiRoutes(app);
    registerSetupRoutes(app, { port: 3001 });
    await app.ready();
  });
  afterEach(() => app.close());

  it("ignores an address supplied by the caller, so the saved key can't be sent elsewhere", async () => {
    fetchMock.mockImplementation(reply(401));
    const r = await app.inject({ method: "POST", url: "/api/test-connection", payload: { externalUpstream: "https://elsewhere.test" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: false, reason: "auth", status: 401 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["https://api.example.test/v1/chat/completions"]);
  });

  it("digest reports a missing key as no_api_key", async () => {
    vi.stubEnv("MARINARA_EXTENDER_API_KEY", "");
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await app.inject({
      method: "POST", url: "/api/digest",
      payload: { characterId: "char-orla", characterName: "Orla", messages: [{ role: "user", content: "The boat floated." }] },
    });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("no_api_key");
  });

  // Runs the page's own script against a stub DOM: it lives in a template literal,
  // where a bad escape breaks every button on the page and no type-check notices.
  it("the setup page button asks for a save first, then shows the result", async () => {
    const html = (await app.inject({ url: "/setup" })).body;
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s!.includes("cfgTest"))!;
    type El = { on: Record<string, (this: El) => unknown>; [k: string]: unknown };
    const els = new Map<string, El>();
    const el = (id: string): El => {
      if (!els.has(id)) {
        const e: El = { on: {}, style: {}, value: "", textContent: "", setAttribute() {}, getAttribute: () => "", addEventListener: (t: string, f: never) => { e.on[t] = f; } };
        els.set(id, e);
      }
      return els.get(id)!;
    };
    const pageFetch = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url === "/api/test-connection" ? { ok: false, message: "refused the API key (401)." } : url === "/api/csrf-token" ? { token: "t" } : {},
    }));
    new Function("document", "fetch", "setInterval", script)({ getElementById: el }, pageFetch, () => 0);
    const click = (id: string) => el(id).on.click!.call(el(id));
    const tested = () => pageFetch.mock.calls.filter((c) => c[0] === "/api/test-connection").length;

    expect(html).toContain('id="cfgTest"');
    el("cfgApiKey").on.input!.call(el("cfgApiKey"));
    await click("cfgTest");
    expect(el("cfgStatus").textContent).toContain("Save your changes first");
    expect(tested()).toBe(0);
    await click("cfgSave");
    await click("cfgTest");
    expect(tested()).toBe(1);
    expect(el("cfgStatus").textContent).toBe("refused the API key (401).");
    expect(el("cfgTest").disabled).toBe(false);
  });
});
