import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { hashApiKey, generateApiKey, API_KEY_PREFIX } from "../server/api-keys.js";
import {
  createTestContext,
  startMockTurnstile,
  signupUser,
  createApiKeyViaApi,
  tempDbPath,
} from "./helpers.js";

test("API key generator creates sk-phonon- keys and SHA-256 hashes", () => {
  const generated = generateApiKey();
  assert.match(generated.key, /^sk-phonon-[A-Za-z0-9_-]{20,}$/);
  assert.equal(generated.prefix, API_KEY_PREFIX + generated.key.slice(API_KEY_PREFIX.length, API_KEY_PREFIX.length + 4));
  assert.equal(generated.last4, generated.key.slice(-4));
  assert.equal(generated.hash, crypto.createHash("sha256").update(generated.key).digest("hex"));
  assert.equal(generated.hash, hashApiKey(generated.key));
  assert.notEqual(generated.hash, generated.key);
  const second = generateApiKey();
  assert.notEqual(second.key, generated.key);
});

test("key management requires a signed-in session and same origin", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    // No session.
    const noSession = await ctx.app.request("/api/keys");
    assert.equal(noSession.status, 401);
    const noSessionBody = await noSession.json();
    assert.equal(noSessionBody.error.code, "unauthorized");

    const anonCreate = await ctx.app.request("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8091" },
      body: JSON.stringify({ name: "Anon key" }),
    });
    assert.equal(anonCreate.status, 401);

    // Signed in, but from another origin.
    const { cookie } = await signupUser(ctx.app, { email: "sameorigin@example.com" });
    const crossOrigin = await ctx.app.request("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example", cookie },
      body: JSON.stringify({ name: "Cross-site key" }),
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json()).error.code, "forbidden_origin");

    const crossSite = await ctx.app.request("/api/keys", {
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    // Session + same origin works.
    const list = await ctx.app.request("/api/keys", {
      headers: { cookie, origin: "http://localhost:8091" },
    });
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).keys, []);
  } finally {
    ctx.close();
    await mock.close();
  }
});

test("creating and listing keys stores only a hash and never returns the plaintext again", async () => {
  const mock = await startMockTurnstile();
  const { file } = tempDbPath();
  const ctx = await createTestContext({ mockTurnstile: mock, dbPath: file });
  try {
    const { user, cookie } = await signupUser(ctx.app, { email: "keys@example.com" });
    const created = await createApiKeyViaApi(ctx.app, cookie, "My app");
    const fullKey = created.key;
    assert.match(fullKey, /^sk-phonon-/);
    assert.equal(created.apiKey.name, "My app");
    assert.equal(created.apiKey.prefix, fullKey.slice(0, 14));
    assert.equal(created.apiKey.last4, fullKey.slice(-4));
    assert.equal(created.apiKey.requestCount, 0);
    assert.equal(created.apiKey.characterCount, 0);
    assert.equal(created.apiKey.lastUsedAt, null);

    // The row stores only the SHA-256 hash plus display metadata.
    const row = ctx.db.prepare("SELECT * FROM api_keys WHERE user_id = ?").get(user.id);
    assert.ok(row);
    assert.equal(row.key_hash, crypto.createHash("sha256").update(fullKey).digest("hex"));
    assert.notEqual(row.key_hash, fullKey);
    assert.ok(!JSON.stringify(row).includes(fullKey), "plaintext key must never be stored");
    assert.ok(!JSON.stringify(row).includes(fullKey.slice("sk-phonon-".length)));

    // No table holds the plaintext key.
    for (const table of ["user", "session", "account", "verification", "signup_attempts", "api_keys"]) {
      const dump = JSON.stringify(ctx.db.prepare(`SELECT * FROM "${table}"`).all());
      assert.ok(!dump.includes(fullKey), `plaintext key found in table ${table}`);
    }

    // List returns metadata only.
    const list = await ctx.app.request("/api/keys", {
      headers: { cookie, origin: "http://localhost:8091" },
    });
    assert.equal(list.status, 200);
    const text = await list.text();
    assert.ok(!text.includes(fullKey), "list response must not contain the full key");
    assert.ok(!text.includes("key_hash") && !text.includes("keyHash"));
    const { keys } = JSON.parse(text);
    assert.equal(keys.length, 1);
    assert.equal(keys[0].name, "My app");
    assert.equal(keys[0].prefix, created.apiKey.prefix);
    assert.equal(keys[0].masked, `${created.apiKey.prefix}…${created.apiKey.last4}`);
    assert.ok(!("key_hash" in keys[0]) && !("keyHash" in keys[0]));

    // Multiple named keys.
    const second = await createApiKeyViaApi(ctx.app, cookie, "Second app");
    assert.notEqual(second.key, fullKey);
    const list2 = await (await ctx.app.request("/api/keys", { headers: { cookie } })).json();
    assert.equal(list2.keys.length, 2);

    // Validation.
    const emptyName = await ctx.app.request("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8091", cookie },
      body: JSON.stringify({ name: "   " }),
    });
    assert.equal(emptyName.status, 400);
    const longName = await ctx.app.request("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8091", cookie },
      body: JSON.stringify({ name: "x".repeat(81) }),
    });
    assert.equal(longName.status, 400);
    assert.equal((await longName.json()).error.code, "invalid_name");

    // Another user cannot revoke this key.
    const other = await signupUser(ctx.app, { email: "other@example.com" });
    const foreignRevoke = await ctx.app.request(`/api/keys/${created.apiKey.id}`, {
      method: "DELETE",
      headers: { cookie: other.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(foreignRevoke.status, 404);
    assert.ok(ctx.db.prepare("SELECT revoked_at FROM api_keys WHERE id = ?").get(created.apiKey.id).revoked_at === null);
  } finally {
    ctx.close();
    await mock.close();
  }
});

test("revoked keys are hidden from the list and user deletion removes keys", async () => {
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({ mockTurnstile: mock });
  try {
    const { user, cookie } = await signupUser(ctx.app, { email: "revoke@example.com" });
    const first = await createApiKeyViaApi(ctx.app, cookie, "First");
    const second = await createApiKeyViaApi(ctx.app, cookie, "Second");

    const revoke = await ctx.app.request(`/api/keys/${first.apiKey.id}`, {
      method: "DELETE",
      headers: { cookie, origin: "http://localhost:8091" },
    });
    assert.equal(revoke.status, 200);
    assert.equal((await revoke.json()).ok, true);

    const list = await (await ctx.app.request("/api/keys", { headers: { cookie } })).json();
    assert.deepEqual(list.keys.map((k) => k.id), [second.apiKey.id]);

    // Revoking twice returns 404.
    const again = await ctx.app.request(`/api/keys/${first.apiKey.id}`, {
      method: "DELETE",
      headers: { cookie, origin: "http://localhost:8091" },
    });
    assert.equal(again.status, 404);

    // Better Auth tables may cascade themselves; clear child rows if needed,
    // then delete the user. api_keys rows must go with it (ON DELETE CASCADE).
    ctx.db.prepare("DELETE FROM session WHERE userId = ?").run(user.id);
    ctx.db.prepare("DELETE FROM account WHERE userId = ?").run(user.id);
    ctx.db.prepare("DELETE FROM user WHERE id = ?").run(user.id);
    const remaining = ctx.db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?").get(user.id).n;
    assert.equal(remaining, 0, "deleting a user must remove its API keys");

    // The old key no longer authenticates (session is gone too).
    const afterDelete = await ctx.app.request("/v1/audio/speech", {
      method: "POST",
      headers: { authorization: `Bearer ${second.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "phonon-31m", input: "Hello", voice: "nova" }),
    });
    assert.equal(afterDelete.status, 401);
  } finally {
    ctx.close();
    await mock.close();
  }
});
