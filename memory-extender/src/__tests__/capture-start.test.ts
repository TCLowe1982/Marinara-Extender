// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Capture must be on for a new user, and must not double up with the old
// browser extension on an Engine that still runs it (fa9n).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { captureState, engineStillHasExtensions, pollerSetting, startCapture } from "../capture-start.js";

const KEY = "MARINARA_EXTENDER_POLLER";
let saved: string | undefined;
let engine: { version?: string } | null; // null = not running
let start: () => void;

beforeEach(() => {
  saved = process.env[KEY];
  delete process.env[KEY];
  engine = { version: "2.5.3" };
  start = vi.fn();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (!engine) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(engine), { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
});

describe("pollerSetting()", () => {
  it.each([[undefined, "default"], ["", "default"], ["  ", "default"], ["1", "on"], ["true", "on"],
    ["0", "off"], ["off", "off"], ["FALSE", "off"]])("%j means %s", (v, want) => {
    if (v !== undefined) process.env[KEY] = v;
    expect(pollerSetting()).toBe(want);
  });
});

describe("engineStillHasExtensions()", () => {
  it.each([["1.5.0", true], ["2.3.3", true], ["2.3.4", false], ["2.4.0", false], ["2.5.3", false],
    ["3.0.0", false], ["2.10.0", false], [undefined, false], ["dev", false]])("%s: %s", (v, want) => {
    expect(engineStillHasExtensions(v)).toBe(want);
  });
});

describe("startCapture()", () => {
  it("starts for a new user who configured nothing", async () => {
    expect(await startCapture(start)).toBe("on");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("stays off when told to, without contacting the Engine", async () => {
    // A quarantined second sidecar depends on this.
    process.env[KEY] = "0";
    expect(await startCapture(start)).toBe("off");
    expect(start).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stands down on an Engine that still runs the browser extension", async () => {
    engine = { version: "2.3.3" };
    expect(await startCapture(start)).toBe("legacy");
    expect(start).not.toHaveBeenCalled();
  });

  it("obeys an explicit 1 even on an old Engine", async () => {
    engine = { version: "2.3.3" };
    process.env[KEY] = "1";
    expect(await startCapture(start)).toBe("on");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("waits for an Engine started later, then starts exactly once", async () => {
    engine = null;
    expect(await startCapture(start, 5)).toBe("waiting");
    expect(start).not.toHaveBeenCalled();
    engine = { version: "2.5.3" };
    await vi.waitFor(() => expect(captureState()).toBe("on"));
    expect(start).toHaveBeenCalledTimes(1);
  });
});
