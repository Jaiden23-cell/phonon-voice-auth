import test from "node:test";
import assert from "node:assert/strict";
import {
  BAD_TURNSTILE_TOKEN,
  GOOD_TURNSTILE_TOKEN,
  TEST_TURNSTILE_SECRET_KEY,
  countUsers,
  createTestContext,
  postJson,
  startMockTurnstile,
} from "./helpers.js";

test("Turnstile verification uses the configured secret and blocks missing or bad tokens", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    // 1. Missing token -> rejected before siteverify.
    const missing = await postJson(
      ctx.app,
      "/api/auth/sign-up/email",
      { name: "No Token", email: "notoken@example.com", password: "password1234" },
      { "x-captcha-response": "" },
    );
    assert.equal(missing.status, 400);
    const missingBody = await missing.json();
    assert.match(missingBody.message, /missing captcha response/i);
    assert.equal(countUsers(ctx.db, "notoken@example.com"), 0);
    assert.equal(mock.requests.length, 0);

    // 2. Bad token -> siteverify says no -> 403, no user created.
    const bad = await postJson(
      ctx.app,
      "/api/auth/sign-up/email",
      { name: "Bad Token", email: "badtoken@example.com", password: "password1234" },
      { "x-captcha-response": BAD_TURNSTILE_TOKEN },
    );
    assert.equal(bad.status, 403);
    const badBody = await bad.json();
    assert.match(badBody.message, /captcha verification failed/i);
    assert.equal(countUsers(ctx.db, "badtoken@example.com"), 0);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].body.secret, TEST_TURNSTILE_SECRET_KEY);
    assert.equal(mock.requests[0].body.response, BAD_TURNSTILE_TOKEN);

    // 3. Good token -> passes and creates the user.
    const good = await postJson(ctx.app, "/api/auth/sign-up/email", {
      name: "Good Token",
      email: "goodtoken@example.com",
      password: "password1234",
    });
    assert.equal(good.status, 200);
    assert.equal(countUsers(ctx.db, "goodtoken@example.com"), 1);
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[1].body.response, GOOD_TURNSTILE_TOKEN);
    assert.equal(mock.requests[1].body.secret, TEST_TURNSTILE_SECRET_KEY);
  } finally {
    ctx.close();
    await mock.close();
  }
});

test("Turnstile also protects email login and GitHub sign-in start", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    // Create an account first.
    const created = await postJson(ctx.app, "/api/auth/sign-up/email", {
      name: "Login User",
      email: "loginuser@example.com",
      password: "password1234",
    });
    assert.equal(created.status, 200);

    // Email login without a token.
    const loginMissing = await postJson(
      ctx.app,
      "/api/auth/sign-in/email",
      { email: "loginuser@example.com", password: "password1234" },
      { "x-captcha-response": "" },
    );
    assert.equal(loginMissing.status, 400);
    assert.match((await loginMissing.json()).message, /missing captcha response/i);

    // Email login with a bad token.
    const loginBad = await postJson(
      ctx.app,
      "/api/auth/sign-in/email",
      { email: "loginuser@example.com", password: "password1234" },
      { "x-captcha-response": BAD_TURNSTILE_TOKEN },
    );
    assert.equal(loginBad.status, 403);

    // Email login with a good token.
    const loginGood = await postJson(ctx.app, "/api/auth/sign-in/email", {
      email: "loginuser@example.com",
      password: "password1234",
    });
    assert.equal(loginGood.status, 200);

    // GitHub social start without a token.
    const socialMissing = await postJson(
      ctx.app,
      "/api/auth/sign-in/social",
      { provider: "github", callbackURL: "/" },
      { "x-captcha-response": "" },
    );
    assert.equal(socialMissing.status, 400);
    assert.match((await socialMissing.json()).message, /missing captcha response/i);

    // GitHub social start with a bad token.
    const socialBad = await postJson(
      ctx.app,
      "/api/auth/sign-in/social",
      { provider: "github", callbackURL: "/" },
      { "x-captcha-response": BAD_TURNSTILE_TOKEN },
    );
    assert.equal(socialBad.status, 403);
    assert.match((await socialBad.json()).message, /captcha verification failed/i);

    // GitHub social start with a good token.
    const socialGood = await postJson(ctx.app, "/api/auth/sign-in/social", {
      provider: "github",
      callbackURL: "/",
    });
    assert.equal(socialGood.status, 200);
    const data = await socialGood.json();
    assert.match(data.url, /github\.com\/login\/oauth\/authorize/);

    // The mock siteverify endpoint received the configured secret every time.
    assert.ok(mock.requests.length >= 3);
    for (const req of mock.requests) {
      assert.equal(req.body.secret, TEST_TURNSTILE_SECRET_KEY);
    }
  } finally {
    ctx.close();
    await mock.close();
  }
});

test("signup fails closed when the Turnstile verify service rejects all tokens", async () => {
  // Emulates Cloudflare's "always fails" test secret behavior.
  const mock = await startMockTurnstile(() => ({
    success: false,
    "error-codes": ["invalid-input-response"],
  }));
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    const res = await postJson(ctx.app, "/api/auth/sign-up/email", {
      name: "Blocked",
      email: "blocked@example.com",
      password: "password1234",
    });
    assert.equal(res.status, 403);
    assert.equal(countUsers(ctx.db, "blocked@example.com"), 0);
    assert.equal(mock.requests.length, 1);
  } finally {
    ctx.close();
    await mock.close();
  }
});
