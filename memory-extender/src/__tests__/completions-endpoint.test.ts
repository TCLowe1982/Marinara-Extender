import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { registerCompletionsRoutes } from "../completions";
import { DEFAULT_LOCAL_MODEL, DEFAULT_EXTERNAL_MODEL } from "../llm-config";
import { getCachedAuth } from "../auth-cache";

vi.mock("../auth-cache", () => ({ getCachedAuth: vi.fn() }));

const ENV_KEYS = ["MARINARA_EXTENDER_LOCAL_URL", "MARINARA_EXTENDER_LOCAL_MODEL", "MARINARA_EXTENDER_DIGEST_UPSTREAM", "MARINARA_EXTENDER_DIGEST_MODEL"];

const LOCAL_CALL = "http://local.test/v1/chat/completions";
const EXTERNAL_CALL = "https://external.test/v1/chat/completions";
const messages = [{ role: "user", content: "Hello"}];

const jsonResponse = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: {"Content-Type": "application/json"},
});

describe("POST /v1/chat/completions", () => {
    let app: FastifyInstance;
    const saved: Record<string, string | undefined> = {};
    const fetchMock = vi.fn();

    const post = (payload?: unknown, url = "/v1/chat/completions") => app.inject({ method: "POST", url, payload: payload as never});
    const sentBody = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

    beforeEach(async () => {
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }

        process.env.MARINARA_EXTENDER_LOCAL_URL = "http://local.test/v1";
        process.env.MARINARA_EXTENDER_DIGEST_UPSTREAM = "https://external.test";
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        vi.mocked(getCachedAuth).mockReset();

        app = Fastify();
        registerCompletionsRoutes(app);
        await app.ready();
    }, 30000); 

    afterEach(async () => {
        await app.close();
        vi.unstubAllGlobals();
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });

    it.each([
        ["no body", undefined],
        ["no messages field", {}],
        ["empty messages array", { messages: [] }],
        ["messages that is not an array", {messages: "hello"}],

    ])("returns 400 for %s", async (_label, payload ) => {
        const res = await post(payload);
        expect(res.statusCode).toBe(400);
        expect(res.json().error.type).toBe("invalid_request_error");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns the local model response on success", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ id: "local-reply"}));
        const res = await post({ messages });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({id: "local-reply"});
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe(LOCAL_CALL);
        expect(sentBody(0)).toMatchObject({
            model: DEFAULT_LOCAL_MODEL,
            temperature: 0.7,
            stream: false,
        });
        expect(sentBody(0)).not.toHaveProperty("max-tokens");
    });

    it("honours a per-request model, temperature and max-tokens", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ok: true}));
        await post({messages, model: "custom-model", temperature: 0.2, max_tokens: 50});
        expect(sentBody(0)).toMatchObject({
            model: "custom-model",
            temperature: 0.2,
            max_tokens: 50,
        });
    });

    it("falls back to the external API when the local call fails", async () => {
        vi.mocked(getCachedAuth).mockReturnValue("Bearer test-key" as never);
        fetchMock.mockRejectedValueOnce(new Error("local down")).mockResolvedValueOnce(jsonResponse({id: "external-reply"}));
        const res = await post({messages});
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({id: "external-reply"});
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][0]).toBe(EXTERNAL_CALL);
        expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer test-key");
        expect(sentBody(1).model).toBe(DEFAULT_EXTERNAL_MODEL);
    });

    it("falls back to the external API when the local call returns an error status",  async () => {
        vi.mocked(getCachedAuth).mockReturnValue("Bearer test-key" as never);
        fetchMock.mockResolvedValueOnce(jsonResponse({ error: "boom"}, 500)).mockResolvedValueOnce(jsonResponse({id: "external-reply"}));
        const res = await post({messages});
        expect(res.statusCode).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("skips the local model when local inference is disabled", async () => {
        process.env.MARINARA_EXTENDER_LOCAL_URL = "";
        vi.mocked(getCachedAuth).mockReturnValue("Bearer test-key" as never);
        fetchMock.mockResolvedValue(jsonResponse({id: "external-reply"}));
        await post({messages});
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe(EXTERNAL_CALL);
    });

    it("returns 502 upstream_unavailable when local fails and no key is set", async () => {
        vi.mocked(getCachedAuth).mockReturnValue(undefined as never);
        fetchMock.mockRejectedValueOnce(new Error("local down"));
        const res = await post({messages});
        expect(res.statusCode).toBe(502);
        expect(res.json().error.type).toBe("upstream_unavailable");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("returns 502 upstream_error when the external call throws", async () => {
        vi.mocked(getCachedAuth).mockReturnValue("Bearer test-key" as never);
        fetchMock.mockRejectedValueOnce(new Error("local down")).mockRejectedValueOnce(new Error("network down"));
        const res = await post({messages});
        expect(res.statusCode).toBe(502);
        expect(res.json().error.type).toBe("upstream_error");
        expect(res.json().error.message).toContain("Inference proxy failed");
    });

    it("passes through the external error status", async () => {
        vi.mocked(getCachedAuth).mockReturnValue("Bearer test-key" as never);
        fetchMock.mockRejectedValueOnce(new Error("local down")).mockResolvedValueOnce(jsonResponse({error: "unauthorized"}, 401));
        const res = await post({messages});
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({error: "unauthorized"});
    });

    it("also serves the /chat/completions alias", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({id: "local-reply"}));
        const res = await post({messages}, "/chat/completions");
        expect(res.statusCode).toBe(200);
    });
})
