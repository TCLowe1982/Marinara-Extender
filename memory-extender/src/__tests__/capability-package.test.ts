// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// 6ybr: the Engine treats a throw from selfCheck() as terminal. It saves
// status "error" and skips the package on every later start, so one Engine
// start without the sidecar switched memory off for good.

import { afterEach, describe, expect, it, vi } from "vitest";

type Contributor = (request: Record<string, unknown>) => Promise<string | null>;
type Entry = {
  activate(context: unknown): Promise<() => void>;
  selfCheck(context?: unknown): Promise<void>;
};

const entryUrl = new URL("../../../capability-package/src/server-entry.mjs", import.meta.url).href;
const load = async () => (await import(/* @vite-ignore */ entryUrl)) as Entry;

function fakeContext() {
  const logger = { info: vi.fn(), warn: vi.fn() };
  let contributor: Contributor | undefined;
  const api = {
    runtime: { logger },
    registerPromptContext: (fn: Contributor) => {
      contributor = fn;
      return () => {};
    },
  };
  return { context: { api }, logger, contribute: (r: Record<string, unknown>) => contributor!(r) };
}

const down = () => Promise.reject(new TypeError("fetch failed"));
const turn = { chatId: "c1", mode: "conversation", targetCharacterIds: ["ch1"], chatMeta: {} };

afterEach(() => vi.unstubAllGlobals());

describe("capability package when the sidecar is not running", () => {
  it("selfCheck warns instead of throwing when the sidecar is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(down));
    const { context, logger } = fakeContext();
    await expect((await load()).selfCheck(context)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("selfCheck warns instead of throwing when the sidecar answers with an error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const { context, logger } = fakeContext();
    await expect((await load()).selfCheck(context)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("selfCheck is time-limited, so a hung sidecar cannot stall Engine startup", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await (await load()).selfCheck(fakeContext().context);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("selfCheck stays quiet when the sidecar is healthy", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const { context, logger } = fakeContext();
    await (await load()).selfCheck(context);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("starts contributing once the sidecar comes up, without being re-activated", async () => {
    vi.stubGlobal("fetch", vi.fn(down));
    const { context, contribute } = fakeContext();
    const entry = await load();
    const release = await entry.activate(context);
    await entry.selfCheck(context);
    expect(await contribute(turn)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ memoryBlock: "<memory>x</memory>" })));
    expect(await contribute(turn)).toBe("<memory>x</memory>");
    release();
  });
});
