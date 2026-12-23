// Checks the Vercel proxies for /api/speak and /api/media against the real app.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { serve } from "@hono/node-server";
import {
  createTestContext,
  startMockTurnstile,
  startMockVoiceBackend,
  signupUser,
} from "./helpers.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("media and speak proxies forward cookies, ranges, downloads and binary audio", async () => {
  const mockTurnstile = await startMockTurnstile();
  const backend = await startMockVoiceBackend();
  const ctx = await createTestContext({
    mockTurnstile,
    env: { VOICE_BACKEND_URL: backend.url },
  });
  const appServer = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((resolve) => appServer.once("listening", resolve));
  const appPort = appServer.address().port;

  process.env.MEDIA_BACKEND_URL = `http://127.0.0.1:${appPort}`;
  process.env.SPEAK_BACKEND_URL = `http://127.0.0.1:${appPort}`;
  const { default: mediaHandler, buildMediaTargetUrl } = await import("../api/media/[...all].js");
  const { default: speakHandler } = await import("../api/speak.js");

  const base = `http://127.0.0.1:${appPort}`;
  assert.equal(buildMediaTargetUrl("/api/media?path=", base), `${base}/api/media`);
  assert.equal(buildMediaTargetUrl("/api/media?path=usage", base), `${base}/api/media/usage`);
  assert.equal(
    buildMediaTargetUrl("/api/media/abc?download=1", base),
    `${base}/api/media/abc?download=1`,
  );
  assert.equal(
    buildMediaTargetUrl("/api/media?path=abc&download=1", base),
    `${base}/api/media/abc?download=1`,
  );

  const proxy = http.createServer((req, res) => {
    const handler = (req.url || "").startsWith("/api/media") ? mediaHandler : speakHandler;
    handler(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  const proxyPort = await listen(proxy);
  const proxyBase = `http://127.0.0.1:${proxyPort}`;

  try {
    const account = await signupUser(ctx.app, { email: "proxy-media@example.com" });

    // Signed-in /api/speak through the proxy saves the clip and returns media.
    const speech = await fetch(`${proxyBase}/api/speak`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: account.cookie },
      body: JSON.stringify({ text: "Through the proxy.", voice: "Delia", speed: 1 }),
    });
    assert.equal(speech.status, 200);
    const speechBody = await speech.json();
    assert.equal(speechBody.ok, true);
    assert.ok(speechBody.media && speechBody.media.id);
    assert.equal(speechBody.media.bytes, speechBody.media.storageUsedBytes);
    const id = speechBody.media.id;

    const list = await fetch(`${proxyBase}/api/media?path=`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.equal(listBody.items.length, 1);
    assert.equal(listBody.items[0].id, id);

    const usage = await fetch(`${proxyBase}/api/media?path=usage`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(usage.status, 200);
    const usageBody = await usage.json();
    assert.equal(usageBody.usedBytes, speechBody.media.bytes);
    assert.equal(usageBody.clipCount, 1);

    const full = await fetch(`${proxyBase}/api/media/${id}`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "audio/mpeg");
    const fullBytes = Buffer.from(await full.arrayBuffer());
    assert.equal(fullBytes.length, speechBody.media.bytes);

    const ranged = await fetch(`${proxyBase}/api/media/${id}`, {
      headers: { cookie: account.cookie, range: "bytes=0-3" },
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), `bytes 0-3/${fullBytes.length}`);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), fullBytes.subarray(0, 4));

    const download = await fetch(`${proxyBase}/api/media/${id}?download=1`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition"), /^attachment; filename=/);
    await download.arrayBuffer();

    // Signed-out list gets the backend 401 JSON shape through the proxy.
    const unauthorized = await fetch(`${proxyBase}/api/media?path=`);
    assert.equal(unauthorized.status, 401);
    const unauthorizedBody = await unauthorized.json();
    assert.equal(unauthorizedBody.error.code, "unauthorized");

    // No media object for signed-out speak through the proxy.
    const demo = await fetch(`${proxyBase}/api/speak`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Demo line.", voice: "Delia", speed: 1 }),
    });
    assert.equal(demo.status, 200);
    const demoBody = await demo.json();
    assert.equal(demoBody.ok, true);
    assert.equal(demoBody.media, undefined);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => appServer.close(resolve));
    ctx.close();
    await mockTurnstile.close();
    await backend.close();
  }
});
