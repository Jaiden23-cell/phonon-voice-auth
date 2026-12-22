import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { createSignupRateLimiter, getClientIp } from "./rate-limit.js";
import { createApiKeyStore } from "./api-keys.js";
import { createV1App } from "./v1.js";
import { createKeysApp } from "./keys-api.js";
import { createMediaService } from "./media.js";
import { createMediaApp } from "./media-api.js";
import { createSpeakHandler } from "./speak.js";

const DEFAULT_STATIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Only these files are served to the browser. Everything else (server code,
// tests, .env, data/) stays private even when the Node service serves the site.
const PUBLIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/signup": { file: "signup.html", type: "text/html; charset=utf-8" },
  "/signup.html": { file: "signup.html", type: "text/html; charset=utf-8" },
  "/signup.css": { file: "signup.css", type: "text/css; charset=utf-8" },
  "/signup.js": { file: "signup.js", type: "text/javascript; charset=utf-8" },
  "/account": { file: "account.html", type: "text/html; charset=utf-8" },
  "/account.html": { file: "account.html", type: "text/html; charset=utf-8" },
  "/account.css": { file: "account.css", type: "text/css; charset=utf-8" },
  "/account.js": { file: "account.js", type: "text/javascript; charset=utf-8" },
  "/docs": { file: "docs.html", type: "text/html; charset=utf-8" },
  "/docs.html": { file: "docs.html", type: "text/html; charset=utf-8" },
  "/docs.css": { file: "docs.css", type: "text/css; charset=utf-8" },
  "/docs.js": { file: "docs.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/config.js": { file: "config.js", type: "text/javascript; charset=utf-8" },
  "/account-nav.js": { file: "account-nav.js", type: "text/javascript; charset=utf-8" },
  "/vendor/better-auth-client.js": {
    file: "vendor/better-auth-client.js",
    type: "text/javascript; charset=utf-8",
  },
  "/fonts/fraunces.woff2": { file: "fonts/fraunces.woff2", type: "font/woff2" },
  "/fonts/instrument-sans.woff2": { file: "fonts/instrument-sans.woff2", type: "font/woff2" },
};

// Creates the HTTP app. `auth` is a Better Auth instance, `db` the SQLite
// handle, `env` the loaded environment.
export function createApp({
  auth,
  db,
  env,
  staticDir = DEFAULT_STATIC_DIR,
  rateLimiter,
  keyStore,
  fetchImpl,
  now,
  ffmpegAvailable,
  ffmpegPath,
  s3Client,
  s3Bucket,
}) {
  const app = new Hono();
  const limiter = rateLimiter ?? createSignupRateLimiter(db);
  const keys = keyStore ?? createApiKeyStore(db, now ? { now } : {});
  const media = createMediaService({
    db,
    env,
    s3Client,
    s3Bucket,
    now,
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "phonon-voice-auth",
      time: new Date().toISOString(),
    }),
  );

  // Runtime config for the static frontend. Served by the Node service so no
  // key must be hardcoded in HTML. The Vercel deploy writes the same shape
  // into auth-config.js with `npm run build:web`.
  app.get("/auth-config.js", (c) => {
    const config = {
      turnstileSiteKey: env.TURNSTILE_SITE_KEY || "",
      authBasePath: "/api/auth",
    };
    return c.body(`window.PHONON_AUTH_CONFIG = ${JSON.stringify(config)};\n`, 200, {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  // Signup rate limit: 5 attempts per IP per 15 minutes, stored in SQLite.
  // Applies to email signup and to starting GitHub sign-in.
  app.use("/api/auth/*", async (c, next) => {
    const pathname = c.req.path.replace(/\/+$/, "") || "/";
    const isEmailSignup = pathname === "/api/auth/sign-up/email";
    const isSocialStart = pathname === "/api/auth/sign-in/social";

    if (c.req.method === "POST" && (isEmailSignup || isSocialStart)) {
      let body = null;
      try {
        body = await c.req.raw.clone().json();
      } catch {
        body = null;
      }
      const counts = isEmailSignup || (body && body.provider === "github");
      if (counts) {
        const ip = getClientIp(c.req.raw.headers);
        const result = limiter.check(ip);
        if (!result.allowed) {
          const minutes = Math.max(1, Math.ceil(result.retryAfterSeconds / 60));
          c.header("Retry-After", String(result.retryAfterSeconds));
          return c.json(
            {
              code: "TOO_MANY_REQUESTS",
              message: `Too many sign-up attempts from this address. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
              retryAfterSeconds: result.retryAfterSeconds,
            },
            429,
          );
        }
      }
    }
    return next();
  });

  // Better Auth handler handles /api/auth/*, including the OAuth callback.
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  app.on(["GET", "POST"], "/api/auth", (c) => auth.handler(c.req.raw));

  // Authenticated OpenAI-compatible speech API: /v1/models, /v1/voices,
  // /v1/audio/speech (Bearer sk-phonon-... key).
  app.route(
    "/v1",
    createV1App({ env, keyStore: keys, fetchImpl, now, ffmpegAvailable, ffmpegPath, media }),
  );

  // Account API key management: /api/keys (Better Auth session, same-origin).
  app.route("/api/keys", createKeysApp({ auth, env, keyStore: keys }));

  // Account media history: /api/media (Better Auth session, owner only).
  app.route("/api/media", createMediaApp({ auth, media, env }));

  // Voice page speech proxy: /api/speak. Signed-in clips are saved to S3
  // before the audio is returned; signed-out visitors get the public demo.
  app.post(
    "/api/speak",
    createSpeakHandler({ auth, media, env, fetchImpl, ffmpegAvailable, ffmpegPath }),
  );

  // Public static frontend for local development and self-hosted previews. On
  // Vercel the static files are served by the platform and only /api/auth/*
  // hits the catch-all proxy.
  app.get("*", (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.text("Not found", 404);
    const entry = PUBLIC_FILES[c.req.path];
    if (!entry) return c.text("Not found", 404);
    const file = path.join(staticDir, entry.file);
    let data;
    try {
      data = fs.readFileSync(file);
    } catch {
      return c.text("Not found", 404);
    }
    return c.body(data, 200, {
      "content-type": entry.type,
      "cache-control": c.req.path.startsWith("/fonts/") ? "public, max-age=86400" : "no-cache",
      "x-content-type-options": "nosniff",
    });
  });

  app.notFound((c) => c.text("Not found", 404));
  app.onError((err, c) => {
    console.error("[phonon-auth] unhandled error:", err?.message || err);
    return c.json(
      { code: "INTERNAL_SERVER_ERROR", message: "The sign-in service hit an unexpected error. Try again." },
      500,
    );
  });

  return app;
}
