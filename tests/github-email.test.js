import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGitHubUserInfo,
  fetchGitHubUserInfo,
  pickVerifiedPrimaryEmail,
} from "../server/github.js";
import { createAuthOptions } from "../server/auth-config.js";
import { testEnv } from "./helpers.js";

const PROFILE = {
  id: 42,
  login: "octocat",
  name: "The Octocat",
  avatar_url: "https://avatars.githubusercontent.com/u/42",
  email: null,
  created_at: "2020-01-01T00:00:00Z",
};

function mockFetch(profile, emails, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    if (url.endsWith("/user")) {
      return new Response(JSON.stringify(profile), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/user/emails")) {
      if (emails instanceof Error) throw emails;
      return new Response(JSON.stringify(emails), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };
}

test("pickVerifiedPrimaryEmail accepts a verified primary email", () => {
  const emails = [
    { email: "secondary@example.com", primary: false, verified: true },
    { email: "Primary@Example.com", primary: true, verified: true },
  ];
  assert.equal(pickVerifiedPrimaryEmail(emails), "primary@example.com");
});

test("pickVerifiedPrimaryEmail rejects unverified primary and non-primary verified emails", () => {
  assert.equal(
    pickVerifiedPrimaryEmail([{ email: "primary@example.com", primary: true, verified: false }]),
    null,
  );
  assert.equal(
    pickVerifiedPrimaryEmail([
      { email: "secondary@example.com", primary: false, verified: true },
      { email: "primary@example.com", primary: true, verified: false },
    ]),
    null,
  );
  assert.equal(pickVerifiedPrimaryEmail([]), null);
  assert.equal(pickVerifiedPrimaryEmail(null), null);
  assert.equal(
    pickVerifiedPrimaryEmail([{ email: "not-an-email", primary: true, verified: true }]),
    null,
  );
});

test("fetchGitHubUserInfo accepts a GitHub account with a verified primary email", async () => {
  const calls = [];
  const emails = [
    { email: "old@example.com", primary: false, verified: true },
    { email: "octocat@example.com", primary: true, verified: true },
  ];
  const info = await fetchGitHubUserInfo(
    { accessToken: "gho_test_token" },
    mockFetch(PROFILE, emails, calls),
  );

  assert.equal(info.user.email, "octocat@example.com");
  assert.equal(info.user.emailVerified, true);
  assert.equal(info.user.name, "The Octocat");
  assert.equal(info.user.image, PROFILE.avatar_url);
  assert.deepEqual(info.data, PROFILE);

  // It used the OAuth token against both GitHub endpoints.
  assert.equal(calls.length, 2);
  assert.ok(calls.some((c) => c.url === "https://api.github.com/user"));
  assert.ok(calls.some((c) => c.url === "https://api.github.com/user/emails"));
  for (const call of calls) {
    assert.equal(call.headers.Authorization, "Bearer gho_test_token");
  }
});

test("fetchGitHubUserInfo rejects a GitHub account whose primary email is not verified", async () => {
  const emails = [{ email: "octocat@example.com", primary: true, verified: false }];
  const info = await fetchGitHubUserInfo({ accessToken: "gho_test_token" }, mockFetch(PROFILE, emails));

  // No email and emailVerified=false makes Better Auth stop the callback
  // before any user is created (error=email_not_found).
  assert.equal(info.user.email, undefined);
  assert.equal(info.user.emailVerified, false);
});

test("fetchGitHubUserInfo rejects a GitHub account with no emails", async () => {
  const info = await fetchGitHubUserInfo({ accessToken: "gho_test_token" }, mockFetch(PROFILE, []));
  assert.equal(info.user.email, undefined);
  assert.equal(info.user.emailVerified, false);
});

test("fetchGitHubUserInfo rejects when the emails endpoint fails", async () => {
  const info = await fetchGitHubUserInfo(
    { accessToken: "gho_test_token" },
    mockFetch(PROFILE, new Error("network down")),
  );
  assert.equal(info.user.email, undefined);
  assert.equal(info.user.emailVerified, false);
});

test("fetchGitHubUserInfo returns null without a token or when the profile fails", async () => {
  assert.equal(await fetchGitHubUserInfo({}, mockFetch(PROFILE, [])), null);
  const failing = async () => new Response("server error", { status: 500 });
  assert.equal(await fetchGitHubUserInfo({ accessToken: "x" }, failing), null);
});

test("buildGitHubUserInfo falls back to the login name", () => {
  const info = buildGitHubUserInfo(
    { login: "mona", name: null, avatar_url: "a" },
    [{ email: "mona@example.com", primary: true, verified: true }],
  );
  assert.equal(info.user.name, "mona");
  assert.equal(info.user.email, "mona@example.com");
});

test("auth config enables GitHub with user:email scope and enforces verified email", () => {
  const env = testEnv();
  const options = createAuthOptions(env, {});
  const github = options.socialProviders.github;

  assert.ok(github, "github provider should be configured");
  assert.equal(github.clientId, "test-github-client-id");
  assert.equal(github.clientSecret, "test-github-client-secret");
  assert.ok(github.scope.includes("user:email"));
  assert.equal(github.requireEmailVerification, true);
  assert.equal(typeof github.getUserInfo, "function");
  assert.equal(options.socialProviders.google, undefined, "Google login must not exist");
  assert.equal(options.emailAndPassword.enabled, true);
  assert.equal(options.baseURL, "http://localhost:8091");
  assert.equal(options.basePath, "/api/auth");
  // No account-age check anywhere in the provider config.
  assert.ok(!JSON.stringify(Object.keys(github)).toLowerCase().includes("age"));
});

test("GitHub sign-in start URL uses BETTER_AUTH_URL callback and user:email scope", async () => {
  const { createTestContext, postJson, startMockTurnstile } = await import("./helpers.js");
  const mock = await startMockTurnstile();
  const ctx = await createTestContext({
    mockTurnstile: mock,
    env: { BETTER_AUTH_URL: "https://phonon-voice.vercel.app" },
  });
  try {
    const res = await postJson(ctx.app, "/api/auth/sign-in/social", {
      provider: "github",
      callbackURL: "/",
      errorCallbackURL: "/signup",
    });
    assert.equal(res.status, 200);
    const { url } = await res.json();
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://github.com");
    assert.equal(parsed.pathname, "/login/oauth/authorize");
    assert.equal(
      parsed.searchParams.get("redirect_uri"),
      "https://phonon-voice.vercel.app/api/auth/callback/github",
    );
    assert.match(parsed.searchParams.get("scope"), /user:email/);
  } finally {
    ctx.close();
    await mock.close();
  }
});
