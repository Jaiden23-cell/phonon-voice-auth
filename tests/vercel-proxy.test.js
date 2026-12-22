// Checks the Vercel catch-all proxy (api/auth/[...all].js) against the real
// auth app: body, client IP header, cookies and Set-Cookie must pass through.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { serve } from "@hono/node-server";
import {
  authHeaders,
  cookieFrom,
  createTestContext,
  startMockTurnstile,
} from "./helpers.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("Vercel catch-all proxy forwards /api/auth requests, cookies and Set-Cookie", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  const backend = serve({ fetch: ctx.app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((resolve) => backend.once("listening", resolve));
  const backendPort = backend.address().port;

  process.env.AUTH_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
  const { default: handler } = await import("../api/auth/[...all].js");

  const proxy = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  const proxyPort = await listen(proxy);
  const base = `http://127.0.0.1:${proxyPort}`;

  try {
    // Signup through the proxy.
    const signup = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: authHeaders({
        "x-forwarded-for": "198.51.100.77, 10.0.0.1",
      }),
      body: JSON.stringify({
        name: "Proxy User",
        email: "proxy@example.com",
        password: "password1234",
      }),
    });
    assert.equal(signup.status, 200);
    const signupBody = await signup.json();
    assert.equal(signupBody.user.email, "proxy@example.com");

    const setCookies =
      typeof signup.headers.getSetCookie === "function"
        ? signup.headers.getSetCookie()
        : [signup.headers.get("set-cookie")].filter(Boolean);
    assert.ok(setCookies.some((c) => c.startsWith("better-auth.session_token=")));
    const cookie = cookieFrom(signup);
    assert.match(cookie, /better-auth\.session_token=/);

    // The backend saw the visitor IP from x-forwarded-for.
    const ipCount = ctx.db
      .prepare("SELECT COUNT(*) AS n FROM signup_attempts WHERE ip = ?")
      .get("198.51.100.77").n;
    assert.equal(ipCount, 1);

    // Session read through the proxy with the cookie.
    const session = await fetch(`${base}/api/auth/get-session`, {
      headers: { cookie },
    });
    assert.equal(session.status, 200);
    const sessionBody = await session.json();
    assert.equal(sessionBody.user.email, "proxy@example.com");

    // Sign out through the proxy returns cookie clearing headers.
    const out = await fetch(`${base}/api/auth/sign-out`, {
      method: "POST",
      headers: authHeaders({ "x-captcha-response": "", cookie }),
      body: "{}",
    });
    assert.equal(out.status, 200);
    const cleared =
      typeof out.headers.getSetCookie === "function"
        ? out.headers.getSetCookie()
        : [out.headers.get("set-cookie")].filter(Boolean);
    assert.ok(cleared.length >= 1, "sign-out must send Set-Cookie headers");

    // Query strings and errors pass through too.
    const missing = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: authHeaders({ "x-captcha-response": "" }),
      body: JSON.stringify({ name: "X", email: "x@example.com", password: "password1234" }),
    });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).message, /missing captcha response/i);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => backend.close(resolve));
    ctx.close();
    await mock.close();
  }
});
