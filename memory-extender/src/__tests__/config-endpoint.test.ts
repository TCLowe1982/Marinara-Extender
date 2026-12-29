import {describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { registerSetupRoutes } from '../setup';
import { DEFAULT_LOCAL_URL, DEFAULT_LOCAL_MODEL, DEFAULT_EXTERNAL_UPSTREAM, DEFAULT_EXTERNAL_MODEL} from '../llm-config';

const ENV_KEYS = ["MARINARA_EXTENDER_LOCAL_URL", "MARINARA_EXTENDER_LOCAL_MODEL", "MARINARA_EXTENDER_EXTERNAL_UPSTREAM", "MARINARA_EXTENDER_EXTERNAL_MODEL", "MARINARA_EXTENDER_API_KEY"];

describe("GET /api/config", () => {
    let app: FastifyInstance;
    const saved: Record<string, string | undefined> = {};

    beforeEach( async () => {
        // Save the variables used by the route, then clean them
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
        app = Fastify();
        registerSetupRoutes(app, {port: 3000}) // used a random port to test
    });

    afterEach( async () => {
        await app.close();
        // Restore the original environment
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    const getConfig = async () => {
        const res = await app.inject({method: "GET", url: "/api/config"});
        return { res, body: res.json()};
    };

    it("returns the default values when no variable is set", async () => {
        const { res, body } = await getConfig();
        expect(res.statusCode).toBe(200);
        expect(body).toEqual({
            localUrl: DEFAULT_LOCAL_URL.replace(/\/+$/, ""),
            localModel: DEFAULT_LOCAL_MODEL,
            localEnabled: true,
            externalUpstream: DEFAULT_EXTERNAL_UPSTREAM,
            externalModel: DEFAULT_EXTERNAL_MODEL,
            apiKeySet: false,
        });
    });

    it("returns the configured values when variables are set", async () => {
        process.env.MARINARA_EXTENDER_LOCAL_URL = "http://localhost:9999";
        process.env.MARINARA_EXTENDER_LOCAL_MODEL = "my-local-model";
        process.env.MARINARA_EXTENDER_DIGEST_UPSTREAM = "https://example.com";
        process.env.MARINARA_EXTENDER_DIGEST_MODEL = "my-external-model";

        const { body } =  await getConfig();
        expect(body.localUrl).toBe("http://localhost:9999");
        expect(body.localModel).toBe("my-local-model");
        expect(body.externalUpstream).toBe("https://example.com");
        expect(body.externalModel).toBe("my-external-model");
    });

    it("disables local inference when the local Url is an empty string", async () => {
        process.env.MARINARA_EXTENDER_LOCAL_URL = "";
        const {body} = await getConfig();
        expect(body.localUrl).toBe("");
        expect(body.localEnabled).toBe(false);
    });

    it("removes trailling slashes from the local Url", async () => {
        process.env.MARINARA_EXTENDER_LOCAL_URL = "http://localhost:9999///";
        const { body } = await getConfig();
        expect(body.localUrl).toBe("http://localhost:9999");
    });

    it("falls back to the default when the models are empty strings", async () => {
        process.env.MARIANRA_EXTENDER_LOCAL_MODEL = "";
        process.env.MARINARA_EXTENDER_DIGEST_MODEL = "";
        const { body } = await getConfig();
        expect(body.localModel).toBe(DEFAULT_LOCAL_MODEL);
        expect(body.externalModel).toBe(DEFAULT_EXTERNAL_MODEL);
    });

    it("reports apikeys without ever exposing the key", async() => {
        process.env.MARINARA_EXTENDER_API_KEY = "secret-test-key";
        const { res, body } = await getConfig();
        expect(body.apiKeySet).toBe(true);
        expect(res.body).not.toContain("secret-test-key");
    });
});