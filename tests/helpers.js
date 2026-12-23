import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { betterAuth } from "better-auth";
import { loadEnv } from "../server/env.js";
import { openDatabase } from "../server/db.js";
import { createAuthOptions } from "../server/auth-config.js";
import { migrateDatabase } from "../server/migrate.js";
import { createApp } from "../server/app.js";
import { createFakeS3 } from "./fake-s3.js";

// Cloudflare Turnstile always-pass test keys (documented by Cloudflare).
export const TEST_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
export const TEST_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
export const GOOD_TURNSTILE_TOKEN = "test-pass-token";
export const BAD_TURNSTILE_TOKEN = "test-fail-token";

export const TEST_SECRET = "test-secret-0123456789abcdef0123456789abcdef";

export function testEnv(overrides = {}) {
  return loadEnv({
    NODE_ENV: "test",
    BETTER_AUTH_SECRET: TEST_SECRET,
    BETTER_AUTH_URL: "http://localhost:8091",
    GITHUB_CLIENT_ID: "test-github-client-id",
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
    TURNSTILE_SITE_KEY: TEST_TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET_KEY: TEST_TURNSTILE_SECRET_KEY,
    SQLITE_PATH: ":memory:",
    ...overrides,
  });
}

export function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonon-auth-test-"));
  return { dir, file: path.join(dir, "nested", "auth.db") };
}

// Local stand-in for https://challenges.cloudflare.com/turnstile/v0/siteverify.
export async function startMockTurnstile(handler) {
  const requests = [];
  const respond =
    handler ||
    ((body) => {
      if (body.secret === TEST_TURNSTILE_SECRET_KEY && body.response === GOOD_TURNSTILE_TOKEN) {
        return { success: true, hostname: "localhost", action: "signup" };
      }
      return { success: false, "error-codes": ["invalid-input-response"] };
    });

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      requests.push({ method: req.method, url: req.url, body });
      let result;
      try {
        result = respond(body);
      } catch {
        result = { success: false };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/turnstile/v0/siteverify`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function createTestContext(options = {}) {
  const mock = options.mockTurnstile;
  const env = testEnv({
    ...(mock ? { TURNSTILE_VERIFY_URL: mock.url } : {}),
    ...(options.env || {}),
  });
  const db = openDatabase(options.dbPath || ":memory:");
  const authOptions = createAuthOptions(env, db, {
    fetchImpl: options.fetchImpl,
    logger: options.logger,
  });
  await migrateDatabase(authOptions);
  const auth = betterAuth(authOptions);
  // Tests get an in-memory S3 client by default. Pass s3Client: null to test
  // the unconfigured storage path.
  const s3 = options.s3Client === undefined ? createFakeS3(options.s3Options) : options.s3Client;
  const app = createApp({
    auth,
    db,
    env,
    ffmpegAvailable: options.ffmpegAvailable ?? false,
    now: options.now,
    fetchImpl: options.voiceFetchImpl,
    s3Client: s3,
    s3Bucket: options.s3Bucket ?? "test-bucket",
  });
  return {
    env,
    db,
    authOptions,
    auth,
    app,
    s3,
    close: () => {
      try {
        db.close();
      } catch {}
    },
  };
}

export function authHeaders(extra = {}) {
  return {
    "content-type": "application/json",
    origin: "http://localhost:8091",
    "x-captcha-response": GOOD_TURNSTILE_TOKEN,
    ...extra,
  };
}

export function cookieFrom(response) {
  const list =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie")].filter(Boolean);
  // Send every cookie pair back in one Cookie header.
  return list
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

export function countUsers(db, email) {
  return db.prepare("SELECT COUNT(*) AS n FROM user WHERE email = ?").get(email).n;
}

// Sign up a user with email/password and return {user, cookie, response}.
export async function signupUser(app, { email, password = "password1234", name = "Test User" }) {
  const response = await postJson(app, "/api/auth/sign-up/email", { name, email, password });
  assertStatus(response, 200, `signup ${email}`);
  const body = await response.json();
  return { user: body.user, cookie: cookieFrom(response), response };
}

function assertStatus(response, expected, label) {
  if (response.status !== expected) {
    throw new Error(`${label || "request"} returned ${response.status}, expected ${expected}`);
  }
}

// Creates an API key through the session-protected account API.
export async function createApiKeyViaApi(app, cookie, name = "Test key") {
  const response = await app.request("/api/keys", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:8091",
      cookie,
    },
    body: JSON.stringify({ name }),
  });
  assertStatus(response, 201, "create api key");
  return response.json();
}

export const TEST_PCM_FLOATS = [0, 0.5, -0.5, 1, -1, 0.25, -0.25, 0];

export function pcmBase64FromFloats(floats) {
  const buffer = Buffer.alloc(floats.length * 4);
  for (let i = 0; i < floats.length; i++) buffer.writeFloatLE(floats[i], i * 4);
  return buffer.toString("base64");
}

// Local stand-in for the Rust voice server: POST /api/speak.
export async function startMockVoiceBackend(options = {}) {
  const requests = [];
  const pcm = pcmBase64FromFloats(options.floats || TEST_PCM_FLOATS);
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      requests.push({ method: req.method, url: req.url, body });
      if (options.failStatus) {
        res.writeHead(options.failStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "boom" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          voice: body.voice,
          speed: body.speed,
          text: body.text,
          firstAudioMs: 1,
          totalMs: 2,
          audioSec: 0.01,
          words: [],
          pcm,
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/turnstile/v0/siteverify`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
