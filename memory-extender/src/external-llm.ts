// Marinara Extender
// Copyright (C) 2026 TC Lowe
// Licensed under AGPL-3.0-only. See LICENSE.

// Why an external API call failed, said out loud (re2b / GitHub #7).
//
// The analysis lanes treat a failed external call as "no answer" and carry on,
// which is right: a provider hiccup must not break a turn. But nothing recorded
// WHY, so a refused key looked exactly like an unreachable server, and both looked
// like a quiet conversation. The lanes still carry on; they now report here first.

import { getCachedAuth } from "./auth-cache.js";
import { externalModel, externalUpstream } from "./llm-config.js";

export type ExternalFailure =
  | { kind: "auth"; status: number }
  | { kind: "server"; status: number }
  | { kind: "timeout" }
  | { kind: "unreachable" }
  | { kind: "bad_response" };

export function failureFromStatus(status: number): ExternalFailure {
  return status === 401 || status === 403 ? { kind: "auth", status } : { kind: "server", status };
}

export function failureFromError(err: unknown): ExternalFailure {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return { kind: "timeout" };
  // A 200 whose body is not JSON: usually an address that serves a web page.
  if (name === "SyntaxError") return { kind: "bad_response" };
  return { kind: "unreachable" };
}

// Host only: an address can carry credentials in its userinfo or query string,
// and this text reaches the log and the setup page.
function upstreamHost(): string {
  try {
    return new URL(externalUpstream()).host || "the external API";
  } catch {
    return "the external API (its address is not a valid URL)";
  }
}

export function describeFailure(f: ExternalFailure): string {
  const host = upstreamHost();
  switch (f.kind) {
    case "auth":
      return `${host} refused the API key (${f.status}).`;
    case "timeout":
      return `${host} took too long to answer.`;
    case "unreachable":
      return `Couldn't reach ${host}. Check the external upstream address and your connection.`;
    case "bad_response":
      return `${host} answered, but not like an OpenAI-compatible API. Check the external upstream address.`;
    case "server":
      if (f.status === 404) return `${host} returned 404. Check the external upstream address (leave off /v1) and the model name.`;
      if (f.status === 429) return `${host} returned 429: too many requests, or the account is out of credit.`;
      return `${host} returned an error (${f.status}).`;
  }
}

// ── Logging ───────────────────────────────────────────────────────────────────
// A bad key fails every call of every turn, so each distinct failure is logged at
// most once per window. Saving new settings clears the window.

const REPEAT_MS = 10 * 60_000;
const lastLogged = new Map<string, number>();

export function noteExternalFailure(lane: string, failure: ExternalFailure): void {
  const key = `${lane}|${failure.kind}|${"status" in failure ? failure.status : ""}`;
  const now = Date.now();
  const last = lastLogged.get(key);
  if (last !== undefined && now - last < REPEAT_MS) return;
  lastLogged.set(key, now);
  console.warn(`[ME:external] ${lane} skipped: ${describeFailure(failure)}`);
}

export function resetExternalFailureLog(): void {
  lastLogged.clear();
}

// ── Connection test ───────────────────────────────────────────────────────────

export type ConnectionTest =
  | { ok: true; message: string }
  | { ok: false; reason: ExternalFailure["kind"] | "no_key"; status?: number; message: string };

// Sends one tiny chat completion with the SAVED settings. Deliberately not
// GET /v1/models: some providers list models without checking the key, so a wrong
// key would pass. This also catches a wrong model name.
export async function testExternalConnection(timeoutMs = 15_000): Promise<ConnectionTest> {
  const auth = getCachedAuth();
  if (!auth) return { ok: false, reason: "no_key", message: "No API key is saved." };

  const fail = (f: ExternalFailure): ConnectionTest => ({
    ok: false,
    reason: f.kind,
    ...("status" in f ? { status: f.status } : {}),
    message: describeFailure(f),
  });

  try {
    const res = await fetch(`${externalUpstream()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: auth },
      // Same parameters the analysis calls send, so a model that rejects one fails here too.
      body: JSON.stringify({
        model: externalModel(),
        messages: [{ role: "user", content: "Reply with OK." }],
        temperature: 0.1,
        max_tokens: 16,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return fail(failureFromStatus(res.status));
    const json = (await res.json()) as { choices?: unknown } | null;
    if (!Array.isArray(json?.choices)) return fail({ kind: "bad_response" });
    return { ok: true, message: `Connected. ${upstreamHost()} accepted the key and answered with ${externalModel()}.` };
  } catch (err) {
    return fail(failureFromError(err));
  }
}
