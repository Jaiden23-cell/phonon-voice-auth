import { captcha } from "better-auth/plugins";
import { fetchGitHubUserInfo } from "./github.js";

// Endpoints protected by Cloudflare Turnstile. These replace the captcha
// plugin defaults, so every protected path is listed here.
//   /sign-up/email   email signup
//   /sign-in/email   email login
//   /sign-in/social  GitHub sign-in start (all social providers)
export const CAPTCHA_ENDPOINTS = ["/sign-up/email", "/sign-in/email", "/sign-in/social"];

// Builds the Better Auth options object. Exported so the browser client and
// tests can rely on the same configuration shape. The server passes the
// opened SQLite handle.
export function buildTrustedOrigins(env) {
  const trustedOrigins = new Set([env.BETTER_AUTH_URL, ...(env.TRUSTED_ORIGINS || [])]);
  if (env.NODE_ENV !== "production") {
    trustedOrigins.add("http://localhost:8091");
    trustedOrigins.add("http://127.0.0.1:8091");
  }
  return [...trustedOrigins];
}

export function createAuthOptions(env, db, overrides = {}) {
  const trustedOrigins = buildTrustedOrigins(env);

  const socialProviders = {};
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    socialProviders.github = {
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
      // Better Auth already requests user:email. Keep it explicit.
      scope: ["user:email"],
      // Defense in depth: never create a session for an unverified GitHub email.
      requireEmailVerification: true,
      // Custom lookup: only a verified primary email is accepted. The profile
      // also carries the GitHub login for the user's media folder.
      getUserInfo: (token) => fetchGitHubUserInfo(token, overrides.fetchImpl ?? fetch),
      // Keep the GitHub login on the user record when an existing GitHub user
      // signs in again.
      overrideUserInfoOnSignIn: true,
    };
  }

  const options = {
    database: db,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    user: {
      additionalFields: {
        // GitHub login from the OAuth profile. Never accepted from a browser.
        githubLogin: { type: "string", required: false, input: false },
      },
    },
    socialProviders,
    advanced: {
      ipAddress: {
        // Vercel and zrok set these headers. Turnstile siteverify receives the
        // visitor IP when one can be resolved.
        ipAddressHeaders: ["x-real-ip", "x-forwarded-for"],
      },
    },
    plugins: [
      captcha({
        provider: "cloudflare-turnstile",
        secretKey: env.TURNSTILE_SECRET_KEY,
        endpoints: CAPTCHA_ENDPOINTS,
        ...(env.TURNSTILE_VERIFY_URL ? { siteVerifyURLOverride: env.TURNSTILE_VERIFY_URL } : {}),
      }),
    ],
  };

  if (overrides.logger) options.logger = overrides.logger;
  return options;
}
