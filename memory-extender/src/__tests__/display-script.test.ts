// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Hiding memory tags in the chat view (zex4). The fake Engine below keeps real
// rows, so these check what ends up installed rather than which calls were made.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

const OLD_PATTERN = String.raw`<bookmark[^>]*>[\s\S]*?<\/bookmark>|<remember[^>]*>[\s\S]*?<\/remember>|\[remember:\s*[^\]]*\]|\[bookmark:\s*[^\]]*\]`;

type Row = { id: string; name: string; enabled: string; findRegex: string; [k: string]: unknown };
let rows: Row[];
let rejectPatterns: boolean;
let down: boolean;
let dir: string;
let mod: typeof import("../display-script.js");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "me-display-"));
  process.env.MARINARA_EXTENDER_DATA = dir;
  process.env.MARINARA_EXTENDER_ENGINE_URL = "http://engine.test:7860";
  rows = [];
  rejectPatterns = false;
  down = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { method: string; body?: string }) => {
    if (down) throw new TypeError("fetch failed");
    const body = init.body ? JSON.parse(init.body) : {};
    if (init.method === "GET") return json(rows);
    if (rejectPatterns && body.findRegex) return json({ error: "Regex pattern is unsafe" }, 400);
    if (init.method === "POST") {
      const row = { ...body, id: `r${rows.length}`, enabled: String(body.enabled) } as Row;
      rows.push(row);
      return json(row);
    }
    const row = rows.find((r) => url.endsWith(`/${r.id}`))!;
    Object.assign(row, body);
    return json(row);
  }));
  vi.resetModules();
  mod = await import("../display-script.js");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.MARINARA_EXTENDER_DATA;
  delete process.env.MARINARA_EXTENDER_ENGINE_URL;
  delete process.env.MARINARA_EXTENDER_HIDE_TAGS;
  await rm(dir, { recursive: true, force: true });
});

const ours = (over: Partial<Row> = {}): Row =>
  ({ id: "x", name: mod.DISPLAY_SCRIPT_NAME, enabled: "true", findRegex: OLD_PATTERN, ...over });

describe("what the pattern hides", () => {
  const hide = (s: string) => s.replace(new RegExp(mod.DISPLAY_SCRIPT_PATTERN, "gi"), "");

  it.each([
    ["remember", `Hi. [remember: lane="user_topics", content="Likes tea."] Bye.`],
    ["bookmark", `Hi. [bookmark: topic="tea", weight=0.8, why="unresolved", summary="Tea."] Bye.`],
    ["one bracketed bit inside", `Hi. [remember: lane="user_topics", content="Said [quietly] yes."] Bye.`],
    ["two bracketed bits inside", `Hi. [remember: content="Said [a] and [b] too."] Bye.`],
    ["older XML form", `Hi. <bookmark topic="tea" weight="0.8">Tea.</bookmark> Bye.`],
    ["mixed case", `Hi. [Remember: content="Tea."] Bye.`],
  ])("hides a whole %s tag and nothing else", (_n, text) => {
    expect(hide(text)).toBe("Hi.  Bye.");
  });

  it("hides several tags without swallowing the prose between them", () => {
    expect(hide(`A [remember: content="1"] B [bookmark: topic="t"] C`)).toBe("A  B  C");
  });

  it("never hides the prose after a tag that was not closed", () => {
    const s = `[remember: content="Tea.\nShe smiled [softly] and left.]`;
    expect(hide(s)).toContain("She smiled [softly] and left.");
  });

  it("leaves ordinary brackets and the word itself alone", () => {
    const s = `[OOC: remember: this] I remember [that] day.`;
    expect(hide(s)).toBe(s);
  });
});

describe("ensureDisplayScript()", () => {
  it("installs the script for a new user", async () => {
    expect((await mod.ensureDisplayScript()).state).toBe("active");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ findRegex: mod.DISPLAY_SCRIPT_PATTERN, applyMode: "display", placement: ["ai_output"] });
  });

  it("repairs the extension's old pattern in place, not as a second script", async () => {
    rows = [ours()];
    expect((await mod.ensureDisplayScript()).state).toBe("active");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.findRegex).toBe(mod.DISPLAY_SCRIPT_PATTERN);
  });

  it("is stable when run again", async () => {
    await mod.ensureDisplayScript();
    expect((await mod.ensureDisplayScript()).state).toBe("active");
    expect(rows).toHaveLength(1);
  });

  it("leaves a pattern the user edited alone", async () => {
    rows = [ours({ findRegex: "my own" })];
    expect((await mod.ensureDisplayScript()).state).toBe("user-edited");
    expect(rows[0]!.findRegex).toBe("my own");
  });

  it("does not switch a disabled script back on", async () => {
    rows = [ours({ enabled: "false" })];
    expect((await mod.ensureDisplayScript()).state).toBe("user-off");
    expect(rows[0]!.enabled).toBe("false");
  });

  it("does not reinstall a script the user deleted", async () => {
    await mod.ensureDisplayScript();
    rows = [];
    expect((await mod.ensureDisplayScript()).state).toBe("user-off");
    expect(rows).toHaveLength(0);
  });

  it("writes nothing when opted out", async () => {
    process.env.MARINARA_EXTENDER_HIDE_TAGS = "0";
    expect((await mod.ensureDisplayScript()).state).toBe("user-off");
    expect(rows).toHaveLength(0);
  });

  // The fault this module exists for: installed, enabled, and doing nothing.
  it("reports an installed pattern the Engine has since started refusing", async () => {
    rows = [ours({ findRegex: mod.DISPLAY_SCRIPT_PATTERN })];
    rejectPatterns = true;
    expect((await mod.ensureDisplayScript()).state).toBe("rejected");
    expect(mod.displayScriptStatus().state).toBe("rejected");
  });

  it("a refused first install is retried next time, not mistaken for a deletion", async () => {
    rejectPatterns = true;
    expect((await mod.ensureDisplayScript()).state).toBe("rejected");
    rejectPatterns = false;
    expect((await mod.ensureDisplayScript()).state).toBe("active");
  });
});

describe("startDisplayScriptSync()", () => {
  it("keeps trying until Marinara is up, warning once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    down = true;
    await mod.startDisplayScriptSync(5);
    expect(mod.displayScriptStatus().state).toBe("pending");
    await new Promise((r) => setTimeout(r, 40));
    down = false;
    await vi.waitFor(() => expect(mod.displayScriptStatus().state).toBe("active"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });
});
