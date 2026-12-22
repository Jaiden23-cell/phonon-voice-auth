import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../server/db.js";
import {
  createSignupRateLimiter,
  getClientIp,
  SIGNUP_LIMIT,
  SIGNUP_WINDOW_MS,
} from "../server/rate-limit.js";
import {
  GOOD_TURNSTILE_TOKEN,
  TEST_SECRET,
  TEST_TURNSTILE_SECRET_KEY,
  TEST_TURNSTILE_SITE_KEY,
  createTestContext,
  postJson,
  startMockTurnstile,
  tempDbPath,
} from "./helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("getClientIp reads the first x-forwarded-for address, then x-real-ip", () => {
  assert.equal(
    getClientIp({ "x-forwarded-for": "203.0.113.9, 10.0.0.1, 10.0.0.2", "x-real-ip": "198.51.100.4" }),
    "203.0.113.9",
  );
  assert.equal(getClientIp({ "x-real-ip": "198.51.100.4" }), "198.51.100.4");
  assert.equal(getClientIp(new Headers({ "x-forwarded-for": " 203.0.113.5 " })), "203.0.113.5");
  assert.equal(getClientIp({}), "unknown");
});

test("rate limiter allows 5 attempts per IP, blocks the 6th, and resets after 15 minutes", () => {
  const db = openDatabase(":memory:");
  let clock = 1_700_000_000_000;
  const limiter = createSignupRateLimiter(db, { now: () => clock });

  for (let i = 1; i <= SIGNUP_LIMIT; i++) {
    const result = limiter.check("203.0.113.7");
    assert.equal(result.allowed, true, `attempt ${i} should pass`);
    assert.equal(result.remaining, SIGNUP_LIMIT - i);
  }

  const blocked = limiter.check("203.0.113.7");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= SIGNUP_WINDOW_MS / 1000);

  // A different IP is not affected.
  assert.equal(limiter.check("203.0.113.8").allowed, true);

  // Blocked attempts do not extend the window.
  clock += 14 * 60 * 1000;
  assert.equal(limiter.check("203.0.113.7").allowed, false);

  clock += 60 * 1000 + 1;
  assert.equal(limiter.check("203.0.113.7").allowed, true);
  db.close();
});

test("rate limit counts persist in SQLite across a database reopen", () => {
  const { file } = tempDbPath();
  let db = openDatabase(file);
  assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  const ip = "198.51.100.23";

  let limiter = createSignupRateLimiter(db);
  for (let i = 0; i < SIGNUP_LIMIT; i++) assert.equal(limiter.check(ip).allowed, true);
  db.close();

  // Reopen the same file, as a restart would.
  db = openDatabase(file);
  limiter = createSignupRateLimiter(db);
  const blocked = limiter.check(ip);
  assert.equal(blocked.allowed, false);
  assert.equal(limiter.peek(ip), SIGNUP_LIMIT);
  db.close();
});

test("signup endpoint returns 429 with JSON error after 5 attempts from one IP", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  const ip = "203.0.113.50";
  try {
    for (let i = 0; i < 5; i++) {
      const res = await postJson(
        ctx.app,
        "/api/auth/sign-up/email",
        { name: `User ${i}`, email: `ratelimit${i}@example.com`, password: "password1234" },
        { "x-forwarded-for": `${ip}, 10.0.0.1` },
      );
      assert.equal(res.status, 200, `signup ${i + 1} should succeed`);
    }

    const limited = await postJson(
      ctx.app,
      "/api/auth/sign-up/email",
      { name: "User 6", email: "ratelimit6@example.com", password: "password1234" },
      { "x-forwarded-for": `${ip}, 10.0.0.1` },
    );
    assert.equal(limited.status, 429);
    const body = await limited.json();
    assert.match(body.message, /too many sign-up attempts/i);
    assert.equal(body.code, "TOO_MANY_REQUESTS");
    assert.ok(Number(limited.headers.get("retry-after")) > 0);

    // x-real-ip is used when x-forwarded-for is absent.
    const limitedRealIp = await postJson(
      ctx.app,
      "/api/auth/sign-up/email",
      { name: "User 7", email: "ratelimit7@example.com", password: "password1234" },
      { "x-real-ip": ip },
    );
    assert.equal(limitedRealIp.status, 429);

    // Starting GitHub sign-in counts against the same budget.
    const githubLimited = await postJson(
      ctx.app,
      "/api/auth/sign-in/social",
      { provider: "github", callbackURL: "/" },
      { "x-forwarded-for": ip },
    );
    assert.equal(githubLimited.status, 429);
    const githubBody = await githubLimited.json();
    assert.equal(githubBody.code, "TOO_MANY_REQUESTS");

    // Another visitor is unaffected.
    const other = await postJson(
      ctx.app,
      "/api/auth/sign-up/email",
      { name: "Other", email: "ratelimit-other@example.com", password: "password1234" },
      { "x-forwarded-for": "203.0.113.51" },
    );
    assert.equal(other.status, 200);
  } finally {
    ctx.close();
    await mock.close();
  }
});

test("starting GitHub sign-in counts toward the 5-attempt signup limit", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  const ip = "203.0.113.60";
  try {
    for (let i = 0; i < 5; i++) {
      const res = await postJson(
        ctx.app,
        "/api/auth/sign-in/social",
        { provider: "github", callbackURL: "/" },
        { "x-forwarded-for": ip },
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.match(data.url, /github\.com\/login\/oauth\/authorize/);
    }
    const sixth = await postJson(
      ctx.app,
      "/api/auth/sign-in/social",
      { provider: "github", callbackURL: "/" },
      { "x-forwarded-for": ip },
    );
    assert.equal(sixth.status, 429);
    assert.equal((await sixth.json()).code, "TOO_MANY_REQUESTS");
  } finally {
    ctx.close();
    await mock.close();
  }
});

// Full process restart: the count must survive the service stopping and starting.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, child, getLogs) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not become healthy: ${getLogs()}`);
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 4000).unref();
  });
}

test("signup rate limit survives a full server restart (child process test)", async () => {
  const { file } = tempDbPath();
  const mock = await startMockTurnstile();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    HOST: "127.0.0.1",
    SQLITE_PATH: file,
    BETTER_AUTH_SECRET: TEST_SECRET,
    BETTER_AUTH_URL: baseUrl,
    GITHUB_CLIENT_ID: "test-github-client-id",
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET_KEY: TEST_TURNSTILE_SECRET_KEY,
    TURNSTILE_VERIFY_URL: mock.url,
    AUTO_MIGRATE: "true",
  };

  const ip = "203.0.113.99";
  const signup = (i) =>
    fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        "x-captcha-response": GOOD_TURNSTILE_TOKEN,
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({
        name: `Restart ${i}`,
        email: `restart${i}@example.com`,
        password: "password1234",
      }),
    });

  let logs = "";
  const spawnServer = () => {
    const child = spawn(process.execPath, ["server/server.js"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (logs += d));
    child.stderr.on("data", (d) => (logs += d));
    return child;
  };

  let child1;
  let child2;
  try {
    child1 = spawnServer();
    await waitForHealth(baseUrl, child1, () => logs);
    for (let i = 0; i < 5; i++) {
      const res = await signup(i);
      assert.equal(res.status, 200, `signup ${i + 1} should pass`);
    }
    const before = await signup(5);
    assert.equal(before.status, 429);
    await stopChild(child1);

    // Restart the service against the same SQLite file.
    child2 = spawnServer();
    await waitForHealth(baseUrl, child2, () => logs);
    const after = await signup(6);
    assert.equal(after.status, 429);
    const body = await after.json();
    assert.equal(body.code, "TOO_MANY_REQUESTS");
    assert.match(body.message, /too many sign-up attempts/i);
  } finally {
    if (child1) await stopChild(child1);
    if (child2) await stopChild(child2);
    await mock.close();
  }
});
