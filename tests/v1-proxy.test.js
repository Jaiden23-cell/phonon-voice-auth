// Checks the Vercel catch-all proxy for /v1 against the real auth app.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { serve } from "@hono/node-server";
import {
  createTestContext,
  startMockTurnstile,
  startMockVoiceBackend,
  signupUser,
  createApiKeyViaApi,
} from "./helpers.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("v1 proxy rewrites paths, strips the ?path param and forwards audio", async () => {
  const mockTurnstile = await startMockTurnstile();
  const backend = await startMockVoiceBackend();
  const ctx = await createTestContext({
    mockTurnstile,
    env: { VOICE_BACKEND_URL: backend.url },
  });
  const appServer = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((resolve) => appServer.once("listening", resolve));
  const appPort = appServer.address().port;

  process.env.V1_BACKEND_URL = `http://127.0.0.1:${appPort}`;
  delete process.env.AUTH_BACKEND_URL;
  const { default: handler, buildTargetUrl } = await import("../api/v1/[...all].js");

  // Path building: strips the Vercel `path` query param in both URL shapes.
  const base = `http://127.0.0.1:${appPort}`;
  assert.equal(buildTargetUrl("/api/v1/audio/speech?path=audio/speech"), `${base}/v1/audio/speech`);
  assert.equal(buildTargetUrl("/api/v1?path=models"), `${base}/v1/models`);
  assert.equal(buildTargetUrl("/api/v1/audio/speech"), `${base}/v1/audio/speech`);
  assert.equal(buildTargetUrl("/api/v1?path=voices&foo=bar"), `${base}/v1/voices?foo=bar`);

  const proxy = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  const proxyPort = await listen(proxy);
  const proxyBase = `http://127.0.0.1:${proxyPort}`;

  try {
    const account = await signupUser(ctx.app, { email: "proxyv1@example.com" });
    const { key } = await createApiKeyViaApi(ctx.app, account.cookie, "Proxy app");

    // GET /v1/models through the proxy with the Vercel ?path param.
    const models = await fetch(`${proxyBase}/api/v1?path=models`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(models.status, 200);
    assert.equal(models.headers.get("access-control-allow-origin"), "*");
    const modelsBody = await models.json();
    assert.ok(modelsBody.data.some((m) => m.id === "phonon-31m"));

    // POST /v1/audio/speech through the proxy.
    const speech = await fetch(`${proxyBase}/api/v1/audio/speech?path=audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "phonon-31m", input: "Hello through the proxy", voice: "nova" }),
    });
    assert.equal(speech.status, 200);
    assert.equal(speech.headers.get("content-type"), "audio/mpeg");
    assert.equal(speech.headers.get("access-control-allow-origin"), "*");
    const audio = Buffer.from(await speech.arrayBuffer());
    assert.ok(audio.length > 1000);
    assert.equal(audio[0], 0xff);
    assert.equal(backend.requests[0].body.voice, "Juniper");
    assert.equal(backend.requests[0].body.text, "Hello through the proxy");

    // 401 JSON error passes through with CORS headers.
    const unauthorized = await fetch(`${proxyBase}/api/v1/audio/speech?path=audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "No key" }),
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("access-control-allow-origin"), "*");
    const errorBody = await unauthorized.json();
    assert.equal(errorBody.error.code, "invalid_api_key");

    // CORS preflight is answered with 204.
    const preflight = await fetch(`${proxyBase}/api/v1/audio/speech?path=audio/speech`, {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => appServer.close(resolve));
    ctx.close();
    await mockTurnstile.close();
    await backend.close();
  }
});
