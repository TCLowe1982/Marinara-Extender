import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSetupRoutes } from "../setup";
import { defaultEnvPath } from "../paths";
import { atomicWriteFile_UNLOCKED_takeSerializedWriteYourself } from "../storage";

// Shared value, readable from inside the hoisted vi.mock below
const state = vi.hoisted(() => ({ envPath: "" }));

// Redirect the .env location to a temporary folder
vi.mock("../paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../paths")>()),
  defaultEnvPath: () => state.envPath,
}));

// Keep the real write function, but make it possible to fail it once
vi.mock("../storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage")>();
  return {
    ...actual,
    atomicWriteFile_UNLOCKED_takeSerializedWriteYourself: vi.fn(
      actual.atomicWriteFile_UNLOCKED_takeSerializedWriteYourself,
    ),
  };
});

const ENV_KEYS = [
  "MARINARA_EXTENDER_LOCAL_URL",
  "MARINARA_EXTENDER_LOCAL_MODEL",
  "MARINARA_EXTENDER_DIGEST_UPSTREAM",
  "MARINARA_EXTENDER_DIGEST_MODEL",
  "MARINARA_EXTENDER_API_KEY",
];

describe("POST /api/config", () => {
  let app: FastifyInstance;
  let tempDir: string;
  const saved: Record<string, string | undefined> = {};

  const post = (payload?: unknown) =>
    app.inject({ method: "POST", url: "/api/config", payload: payload as never });
  const readEnvLines = async () =>
    (await readFile(state.envPath, "utf8")).split("\n").filter(Boolean);

  beforeEach(async () => {
    // Redirect the .env file to a temporary folder
    tempDir = await mkdtemp(join(tmpdir(), "marinara-env-"));
    state.envPath = join(tempDir, ".env");
    // Safety guard: stop before any request if the redirection is not active
    expect(defaultEnvPath()).toBe(state.envPath);

    // Save then clear the variables the route writes
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }

    app = Fastify();
    registerSetupRoutes(app, { port: 3000 });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    ["no body", undefined],
    ["an empty object", {}],
    ["only unknown fields", { foo: "bar" }],
    ["only non-string values", { localUrl: 123, localModel: null }],
    ["only a blank api key", { apiKey: "   " }],
  ])("returns 400 and writes nothing for %s", async (_label, payload) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "no recognized fields" });
    expect(existsSync(state.envPath)).toBe(false);
  });

  it("writes every recognized field to the .env file and applies it to process.env", async () => {
    const res = await post({
      localUrl: "http://localhost:1234/v1",
      localModel: "my-local-model",
      externalUpstream: "https://example.com",
      externalModel: "my-external-model",
      apiKey: "test-key",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await readEnvLines()).toEqual([
      "MARINARA_EXTENDER_LOCAL_URL=http://localhost:1234/v1",
      "MARINARA_EXTENDER_LOCAL_MODEL=my-local-model",
      "MARINARA_EXTENDER_DIGEST_UPSTREAM=https://example.com",
      "MARINARA_EXTENDER_DIGEST_MODEL=my-external-model",
      "MARINARA_EXTENDER_API_KEY=test-key",
    ]);
    expect(process.env.MARINARA_EXTENDER_LOCAL_URL).toBe("http://localhost:1234/v1");
    expect(process.env.MARINARA_EXTENDER_API_KEY).toBe("test-key");
  });

  it("only writes the fields present in the body", async () => {
    await post({ localModel: "only-this-one" });
    expect(await readEnvLines()).toEqual([
      "MARINARA_EXTENDER_LOCAL_MODEL=only-this-one",
    ]);
    expect(process.env.MARINARA_EXTENDER_LOCAL_URL).toBeUndefined();
  });

  it("trims whitespace around the values", async () => {
    await post({ localUrl: "  http://localhost:1234/v1  ", apiKey: "  test-key  " });
    expect(await readEnvLines()).toEqual([
      "MARINARA_EXTENDER_LOCAL_URL=http://localhost:1234/v1",
      "MARINARA_EXTENDER_API_KEY=test-key",
    ]);
  });

  it("ignores a blank api key but still saves the other fields", async () => {
    const res = await post({ localModel: "m", apiKey: "   " });
    expect(res.statusCode).toBe(200);
    expect(await readEnvLines()).toEqual(["MARINARA_EXTENDER_LOCAL_MODEL=m"]);
    expect(process.env.MARINARA_EXTENDER_API_KEY).toBeUndefined();
  });

  it("saves an empty local URL, which disables local inference", async () => {
    const res = await post({ localUrl: "" });
    expect(res.statusCode).toBe(200);
    expect(await readEnvLines()).toEqual(["MARINARA_EXTENDER_LOCAL_URL="]);
    expect(process.env.MARINARA_EXTENDER_LOCAL_URL).toBe("");
  });

  it("applies the new values immediately, as seen by GET /api/config", async () => {
    await post({ localUrl: "", externalModel: "fresh-model" });
    const config = (await app.inject({ method: "GET", url: "/api/config" })).json();
    expect(config.localEnabled).toBe(false);
    expect(config.localUrl).toBe("");
    expect(config.externalModel).toBe("fresh-model");
  });

  it("replaces existing lines for the same keys and keeps the other lines", async () => {
    await writeFile(
      state.envPath,
      "OTHER=keep\nMARINARA_EXTENDER_LOCAL_MODEL=old\n",
      "utf8",
    );
    await post({ localModel: "new" });
    expect(await readEnvLines()).toEqual([
      "OTHER=keep",
      "MARINARA_EXTENDER_LOCAL_MODEL=new",
    ]);
  });

  it("never returns the api key in the response", async () => {
    const res = await post({ apiKey: "secret-test-key" });
    expect(res.body).not.toContain("secret-test-key");
  });

  it("returns 500 with details when writing the .env file fails", async () => {
    vi.mocked(
      atomicWriteFile_UNLOCKED_takeSerializedWriteYourself,
    ).mockRejectedValueOnce(new Error("disk full"));
    const res = await post({ localModel: "m" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe("failed to write .env");
    expect(res.json().detail).toContain("disk full");
  });
});