// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// qadz: Ollama unloads an idle model after 5 minutes and reloading it can use up
// the Engine's whole 2s memory budget, so each pre-turn recall renews it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { warmEmbeddingModel } from "../embeddings.js";

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv("MARINARA_EXTENDER_LOCAL_URL", "http://ollama.test:11434/v1");
  vi.stubEnv("MARINARA_EXTENDER_EMBED_MODEL", "nomic-embed-text");
  fetchMock = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("warmEmbeddingModel", () => {
  it("asks Ollama's native route to keep the model loaded", async () => {
    await warmEmbeddingModel();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://ollama.test:11434/api/embed");
    expect(JSON.parse(String(init.body))).toEqual({ model: "nomic-embed-text", input: [], keep_alive: "30m" });
  });

  it("never rejects, because it is left unawaited", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(warmEmbeddingModel()).resolves.toBeUndefined();
  });

  it("does nothing when embeddings are turned off", async () => {
    vi.stubEnv("MARINARA_EXTENDER_EMBED_MODEL", "0");
    await warmEmbeddingModel();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
