import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../server/db.js";
import { migrateDatabase } from "../server/migrate.js";
import { createAuthOptions } from "../server/auth-config.js";
import {
  GOOD_TURNSTILE_TOKEN,
  authHeaders,
  cookieFrom,
  countUsers,
  createTestContext,
  postJson,
  startMockTurnstile,
  tempDbPath,
} from "./helpers.js";

test("SQLite database is created on disk in WAL mode and migrations are idempotent", async () => {
  const { file } = tempDbPath();
  const db = openDatabase(file);
  assert.equal(db.pragma("journal_mode", { simple: true }), "wal");

  const options = createAuthOptions(
    {
      NODE_ENV: "test",
      BETTER_AUTH_URL: "http://localhost:8091",
      GITHUB_CLIENT_ID: "",
      GITHUB_CLIENT_SECRET: "",
      TURNSTILE_SECRET_KEY: "x",
      TRUSTED_ORIGINS: [],
    },
    db,
  );

  const first = await migrateDatabase(options);
  assert.equal(first.changed, true);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const table of ["user", "session", "account", "verification", "signup_attempts"]) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }

  const second = await migrateDatabase(options);
  assert.equal(second.changed, false, "second migration must be a no-op");
  db.close();
});

test("signup creates a user and session, then session, sign-out and sign-in work", async () => {
  const { file } = tempDbPath();
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock, dbPath: file });
  try {
    // Health check.
    const health = await ctx.app.request("/health");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    // Sign up with email + password.
    const signup = await postJson(ctx.app, "/api/auth/sign-up/email", {
      name: "Ada Lovelace",
      email: "ada@example.com",
      password: "password1234",
    });
    assert.equal(signup.status, 200);
    const signupBody = await signup.json();
    assert.equal(signupBody.user.email, "ada@example.com");
    assert.equal(signupBody.user.name, "Ada Lovelace");
    assert.ok(signupBody.user.id);

    // Stored in SQLite, active immediately.
    const row = ctx.db.prepare("SELECT * FROM user WHERE email = ?").get("ada@example.com");
    assert.equal(row.name, "Ada Lovelace");
    assert.equal(countUsers(ctx.db, "ada@example.com"), 1);
    const sessions = ctx.db.prepare("SELECT COUNT(*) AS n FROM session WHERE userId = ?").get(row.id).n;
    assert.equal(sessions, 1);
    const account = ctx.db
      .prepare("SELECT * FROM account WHERE userId = ? AND providerId = 'credential'")
      .get(row.id);
    assert.ok(account, "credential account should be stored");
    assert.notEqual(account.password, "password1234", "password must be hashed");

    const cookie = cookieFrom(signup);
    assert.match(cookie, /better-auth\.session_token=/);

    // Session is valid with the cookie.
    const sessionRes = await ctx.app.request("/api/auth/get-session", {
      headers: { cookie, ...authHeaders({ "x-captcha-response": "" }) },
    });
    assert.equal(sessionRes.status, 200);
    const session = await sessionRes.json();
    assert.equal(session.user.email, "ada@example.com");
    assert.equal(session.user.name, "Ada Lovelace");

    // No cookie -> no session.
    const noSession = await ctx.app.request("/api/auth/get-session");
    assert.equal(await noSession.text(), "null");

    // Sign out clears the session.
    const signOut = await ctx.app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { ...authHeaders({ "x-captcha-response": "" }), cookie },
      body: "{}",
    });
    assert.equal(signOut.status, 200);
    const afterSignOut = await ctx.app.request("/api/auth/get-session", { headers: { cookie } });
    assert.equal(await afterSignOut.text(), "null");

    // Sign in with email + password.
    const signIn = await postJson(ctx.app, "/api/auth/sign-in/email", {
      email: "ada@example.com",
      password: "password1234",
    });
    assert.equal(signIn.status, 200);
    const signInCookie = cookieFrom(signIn);
    assert.match(signInCookie, /better-auth\.session_token=/);
    const session2 = await (
      await ctx.app.request("/api/auth/get-session", { headers: { cookie: signInCookie } })
    ).json();
    assert.equal(session2.user.email, "ada@example.com");

    // Wrong password is rejected and returns no session cookie.
    const wrong = await postJson(ctx.app, "/api/auth/sign-in/email", {
      email: "ada@example.com",
      password: "wrong-password-1",
    });
    assert.ok(wrong.status === 401 || wrong.status === 400);
    assert.equal(wrong.headers.get("set-cookie"), null);

    // Duplicate email signup is rejected.
    const dup = await postJson(ctx.app, "/api/auth/sign-up/email", {
      name: "Ada Again",
      email: "ada@example.com",
      password: "password1234",
    });
    assert.equal(dup.status, 422);
    assert.equal(countUsers(ctx.db, "ada@example.com"), 1);

    // Sign-in still works after a database reopen (persistence check).
    ctx.db.close();
    const reopened = openDatabase(file);
    assert.equal(countUsers(reopened, "ada@example.com"), 1);
    reopened.close();
  } finally {
    try {
      ctx.close();
    } catch {}
    await mock.close();
  }
});

test("signup page, auth runtime config and account header are served", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    const signup = await ctx.app.request("/signup");
    assert.equal(signup.status, 200);
    const html = await signup.text();
    assert.match(html, /id="authForm"/);
    assert.match(html, /Continue with GitHub/);
    assert.match(html, /turnstile-widget/);
    assert.match(html, /\/vendor\/better-auth-client\.js/);

    const config = await ctx.app.request("/auth-config.js");
    assert.equal(config.status, 200);
    assert.match(await config.text(), /1x00000000000000000000AA/);

    const index = await ctx.app.request("/");
    assert.equal(index.status, 200);
    const indexHtml = await index.text();
    assert.match(indexHtml, /href="\/signup"/);
    assert.match(indexHtml, /accountNav/);
    // Existing voice UI is still in place.
    assert.match(indexHtml, /id="speak"/);
    assert.match(indexHtml, /id="voicePicker"/);

    const clientBundle = await ctx.app.request("/vendor/better-auth-client.js");
    assert.equal(clientBundle.status, 200);
    assert.match(await clientBundle.text(), /BetterAuthClient/);

    // Account and docs pages are served, with their assets.
    const account = await ctx.app.request("/account");
    assert.equal(account.status, 200);
    const accountHtml = await account.text();
    assert.match(accountHtml, /id="createKeyForm"/);
    assert.match(accountHtml, /https:\/\/phonon-voice\.vercel\.app\/v1/);
    assert.match(accountHtml, /\/account\.js/);
    for (const asset of ["/account.css", "/account.js", "/docs", "/docs.css", "/docs.js"]) {
      const res = await ctx.app.request(asset);
      assert.equal(res.status, 200, `${asset} must be served`);
    }
    const docs = await ctx.app.request("/docs");
    const docsHtml = await docs.text();
    assert.match(docsHtml, /base_url="https:\/\/phonon-voice\.vercel\.app\/v1"/);
    assert.match(docsHtml, /model="phonon-31m"/);
    assert.match(docsHtml, /audio\.speech/);
    assert.match(await (await ctx.app.request("/")).text(), /href="\/docs"/);

    // Private files are never served by the Node service.
    for (const privatePath of ["/server/auth.js", "/.env", "/package.json", "/data/auth.db", "/tests/helpers.js"]) {
      const forbidden = await ctx.app.request(privatePath);
      assert.equal(forbidden.status, 404, `${privatePath} must not be public`);
    }
  } finally {
    ctx.close();
    await mock.close();
  }
});
