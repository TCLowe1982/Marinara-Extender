// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Hide [remember:] / [bookmark:] commands in the chat view (zex4).
//
// The Engine stores a reply exactly as the model wrote it, tags included, and
// nothing here can edit a stored message. What the Engine does offer is a regex
// script that runs each time a message is DRAWN. The browser extension used to
// install one; it died with Engine v2.3.4 and nobody took the job over, so new
// users got no script at all.
//
// Existing users had it worse, because theirs looked fine. Engine v2.0.9 added a
// safety check that skips any pattern it thinks could hang, silently, while the
// script still shows as enabled. Our old pattern fails that check. So this module
// always writes through POST/PATCH, which run the same check and answer 400:
// that is the only point at which the Engine will SAY a pattern is unusable.

import { readFile } from "fs/promises";
import { join } from "path";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { EngineError, createRegexScript, listRegexScripts, patchRegexScript } from "./engine-client.js";
import {
  atomicWriteFile_UNLOCKED_takeSerializedWriteYourself,
  getDataDir,
  serializedWrite,
} from "./storage.js";

/** Same name the extension used, so an existing script is repaired, not doubled. */
export const DISPLAY_SCRIPT_NAME = "Marinara Extender: Strip memory tags";

const OPEN = String.raw`\[(?:remember|bookmark):`;
const PLAIN = String.raw`[^\[\]\n]*`;
const NESTED = String.raw`(?:\[[^\[\]\n]*\]${PLAIN})?`;

/**
 * Three alternatives: a tag with up to two [bracketed] bits inside it, any other
 * tag up to its first "]", and the older XML form. Bracket tags stay on one line,
 * so a tag the model forgot to close cannot hide the prose after it. Deliberately NOT the tidy
 * quote-aware version, (?:"[^"]*"|[^"\]])*, which the Engine's check rejects.
 */
export const DISPLAY_SCRIPT_PATTERN = [
  `${OPEN}${PLAIN}${NESTED}${NESTED}\\]`,
  String.raw`${OPEN}[^\]\n]*\]`,
  String.raw`<(?:bookmark|remember)\b[^>]*>[^<]*<\/(?:bookmark|remember)>`,
].join("|");

/** Patterns WE shipped. Anything else under our name was edited by the user. */
const SUPERSEDED_PATTERNS = new Set<string>([
  String.raw`<bookmark[^>]*>[\s\S]*?<\/bookmark>|<remember[^>]*>[\s\S]*?<\/remember>|\[remember:\s*[^\]]*\]|\[bookmark:\s*[^\]]*\]`,
  String.raw`<bookmark[^>]*>[\s\S]*?<\/bookmark>`,
]);

export type DisplayScriptState =
  | "pending"      // the Engine has not answered yet
  | "active"       // installed, enabled, and accepted by the Engine's check
  | "user-off"     // the user disabled, deleted or opted out
  | "user-edited"  // the user changed the pattern; left alone
  | "rejected";    // the Engine refuses the pattern, so tags are VISIBLE

export interface DisplayScriptStatus { state: DisplayScriptState; detail: string }

let status: DisplayScriptStatus = { state: "pending", detail: "not checked yet" };
export function displayScriptStatus(): DisplayScriptStatus { return status; }

function statePath(): string { return join(getDataDir(), "display-script.yaml"); }

/** Have we ever installed it here? If so, a missing script was deleted on purpose. */
async function wasInstalled(): Promise<boolean> {
  try {
    const s = parseYaml(await readFile(statePath(), "utf8")) as { installed?: unknown } | null;
    return s?.installed === true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

async function markInstalled(): Promise<void> {
  const p = statePath();
  await serializedWrite(p, () =>
    atomicWriteFile_UNLOCKED_takeSerializedWriteYourself(p, toYaml({ installed: true })));
}

function optedOut(): boolean {
  const v = process.env.MARINARA_EXTENDER_HIDE_TAGS?.trim().toLowerCase();
  return v === "0" || v === "off" || v === "false";
}

/** One pass. Throws only when the Engine could not be reached or asked properly. */
export async function ensureDisplayScript(): Promise<DisplayScriptStatus> {
  if (optedOut()) {
    return (status = { state: "user-off", detail: "disabled via MARINARA_EXTENDER_HIDE_TAGS" });
  }

  const existing = (await listRegexScripts()).find((s) => s.name === DISPLAY_SCRIPT_NAME);
  try {
    if (!existing) {
      if (await wasInstalled()) {
        return (status = { state: "user-off", detail: "the script was deleted in Marinara; not reinstalling it" });
      }
      await createRegexScript({
        name: DISPLAY_SCRIPT_NAME,
        enabled: true,
        findRegex: DISPLAY_SCRIPT_PATTERN,
        replaceString: "",
        placement: ["ai_output"],
        flags: "gi",
        applyMode: "display",
      });
      await markInstalled();
      return (status = { state: "active", detail: "installed" });
    }

    await markInstalled();
    const pattern = String(existing.findRegex ?? "");
    if (pattern !== DISPLAY_SCRIPT_PATTERN && !SUPERSEDED_PATTERNS.has(pattern)) {
      return (status = { state: "user-edited", detail: "the script's pattern was changed in Marinara; left alone" });
    }
    // Sent even when the pattern already matches. An Engine update can tighten the
    // check under an installed script, and this request is what would reveal it.
    await patchRegexScript(String(existing.id), { findRegex: DISPLAY_SCRIPT_PATTERN });
    // The list endpoint returns stored strings ("true"), not booleans.
    if (String(existing.enabled) !== "true") {
      return (status = { state: "user-off", detail: "the script is switched off in Marinara" });
    }
    return (status = {
      state: "active",
      detail: pattern === DISPLAY_SCRIPT_PATTERN ? "already installed" : "repaired an outdated pattern",
    });
  } catch (e) {
    if (e instanceof EngineError && e.status === 400) {
      return (status = { state: "rejected", detail: `Marinara refused the pattern: ${e.message}` });
    }
    throw e;
  }
}

const RETRY_MS = 60_000;

/** Run at startup, retrying until the Engine (often started after us) answers. */
export async function startDisplayScriptSync(retryMs = RETRY_MS): Promise<void> {
  try {
    const s = await ensureDisplayScript();
    const line = `Tag hiding:   ${s.state} — ${s.detail}`;
    if (s.state === "rejected") console.warn(`${line}\n              [remember:] tags will be VISIBLE in chats.`);
    else console.log(line);
  } catch (e) {
    if (status.detail === "not checked yet") {
      console.warn(`[ME:display-script] could not check yet, will keep trying — ${String(e)}`);
    }
    status = { state: "pending", detail: `waiting for Marinara: ${String(e)}` };
    setTimeout(() => void startDisplayScriptSync(retryMs), retryMs).unref?.();
  }
}
