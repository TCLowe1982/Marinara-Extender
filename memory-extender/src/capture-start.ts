// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Whether, and when, to start watching Marinara for finished turns (fa9n).
//
// The poller used to be opt-in, because the browser extension did the capturing
// and running both would record every turn twice. Engine v2.3.4 removed
// extensions, so for everyone on a current Engine the poller is the ONLY way
// anything gets remembered, and "off unless you know the variable" meant a new
// install silently remembered nothing.
//
// The old reason still holds for one group: people on an Engine before 2.3.4,
// whose extension still works. An update of the sidecar must not start a second
// writer under them, so when nothing is configured we ask the Engine its version
// first. An explicit 1 or 0 is always obeyed.

import { engineFetch } from "./engine-client.js";

export type PollerSetting = "on" | "off" | "default";

export function pollerSetting(): PollerSetting {
  const v = (process.env.MARINARA_EXTENDER_POLLER ?? "").trim().toLowerCase();
  if (v === "") return "default";
  return v === "0" || v === "off" || v === "false" ? "off" : "on";
}

/**
 * on       — watching (or retrying an Engine that is down)
 * waiting  — nothing configured, and the Engine has not answered yet
 * legacy   — stood down: this Engine still runs the browser extension
 * off      — switched off by the user
 */
export type CaptureState = "on" | "waiting" | "legacy" | "off";

let state: CaptureState = "off";
export function captureState(): CaptureState { return state; }

/** First Engine without client extensions. */
const EXTENSIONS_REMOVED = [2, 3, 4] as const;

/** True only for a version we can read and know is older. Unknown means current. */
export function engineStillHasExtensions(version: unknown): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const diff = Number(m[i + 1]) - EXTENSIONS_REMOVED[i]!;
    if (diff !== 0) return diff < 0;
  }
  return false;
}

const RETRY_MS = 5_000;

/** Start capture according to the setting. `start` runs at most once. */
export async function startCapture(start: () => void, retryMs = RETRY_MS): Promise<CaptureState> {
  const setting = pollerSetting();
  if (setting === "off") return (state = "off");
  if (setting === "on") {
    state = "on";
    start();
    return state;
  }

  let version: unknown;
  try {
    version = (await engineFetch<{ version?: unknown }>("/health", { timeoutMs: 5_000 }))?.version;
  } catch {
    // Marinara is often started after us. Keep asking; say so once.
    if (state !== "waiting") console.log("Engine poller: waiting for Marinara to start...");
    state = "waiting";
    setTimeout(() => void startCapture(start, retryMs), retryMs).unref?.();
    return state;
  }

  if (engineStillHasExtensions(version)) {
    console.warn(`Engine poller: OFF - Marinara ${String(version)} still runs the browser extension, and using both`);
    console.warn(`               would record every turn twice. Update Marinara to 2.3.4 or later, or, if you do`);
    console.warn(`               not use the extension, set MARINARA_EXTENDER_POLLER=1 in memory-extender/.env.`);
    return (state = "legacy");
  }
  state = "on";
  start();
  return state;
}
