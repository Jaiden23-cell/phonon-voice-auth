// Reads and normalizes environment variables. No secrets are ever logged.

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function loadEnv(source = process.env) {
  const env = {
    NODE_ENV: source.NODE_ENV || "development",
    PORT: Number(source.PORT || 8091),
    HOST: source.HOST || "127.0.0.1",
    SQLITE_PATH: source.SQLITE_PATH || "./data/auth.db",
    BETTER_AUTH_SECRET: source.BETTER_AUTH_SECRET || "",
    BETTER_AUTH_URL: (source.BETTER_AUTH_URL || "http://localhost:8091").replace(/\/+$/, ""),
    GITHUB_CLIENT_ID: source.GITHUB_CLIENT_ID || "",
    GITHUB_CLIENT_SECRET: source.GITHUB_CLIENT_SECRET || "",
    TURNSTILE_SITE_KEY: source.TURNSTILE_SITE_KEY || "",
    TURNSTILE_SECRET_KEY: source.TURNSTILE_SECRET_KEY || "",
    TURNSTILE_VERIFY_URL: source.TURNSTILE_VERIFY_URL || "",
    TRUSTED_ORIGINS: (source.TRUSTED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    AUTO_MIGRATE: String(source.AUTO_MIGRATE ?? "true").toLowerCase() !== "false",
    // Authenticated speech API (OpenAI-compatible /v1).
    VOICE_BACKEND_URL: (source.VOICE_BACKEND_URL || "http://127.0.0.1:8082").replace(/\/+$/, ""),
    VOICE_TIMEOUT_MS: positiveInt(source.VOICE_TIMEOUT_MS, 120000),
    API_KEY_RATE_LIMIT: positiveInt(source.API_KEY_RATE_LIMIT, 60),
    API_KEY_RATE_WINDOW_MS: positiveInt(source.API_KEY_RATE_WINDOW_MS, 60000),
    FFMPEG_PATH: source.FFMPEG_PATH || "ffmpeg",
    // Permanent media storage (S3-compatible). Credentials stay on the server.
    S3_ENDPOINT: source.S3_ENDPOINT || "",
    S3_REGION: source.S3_REGION || "auto",
    S3_BUCKET: source.S3_BUCKET || "",
    S3_ACCESS_KEY_ID: source.S3_ACCESS_KEY_ID || "",
    S3_SECRET_ACCESS_KEY: source.S3_SECRET_ACCESS_KEY || "",
    S3_FORCE_PATH_STYLE: String(source.S3_FORCE_PATH_STYLE ?? "true").toLowerCase() !== "false",
    USER_STORAGE_QUOTA_BYTES: positiveInt(source.USER_STORAGE_QUOTA_BYTES, 209715200),
    ADMIN_STORAGE_QUOTA_BYTES: positiveInt(source.ADMIN_STORAGE_QUOTA_BYTES, 2147483648),
    ADMIN_EMAILS: (source.ADMIN_EMAILS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    ADMIN_GITHUB_USERS: (source.ADMIN_GITHUB_USERS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
  return env;
}

// Fails fast with a clear list of missing values. Used by the production server.
export function validateEnv(env) {
  const problems = [];
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    problems.push("BETTER_AUTH_SECRET must be set to a random string of at least 32 characters.");
  }
  if (!/^https?:\/\//.test(env.BETTER_AUTH_URL)) {
    problems.push("BETTER_AUTH_URL must be a full http(s) URL, for example https://phonon-voice.vercel.app.");
  }
  if (!env.TURNSTILE_SECRET_KEY) {
    problems.push("TURNSTILE_SECRET_KEY is required for bot protection.");
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    problems.push("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required for GitHub sign-in.");
  }
  if (!Number.isInteger(env.PORT) || env.PORT <= 0 || env.PORT > 65535) {
    problems.push("PORT must be a valid TCP port number.");
  }
  if (problems.length) {
    const err = new Error("Invalid environment configuration:\n- " + problems.join("\n- "));
    err.code = "ENV_INVALID";
    throw err;
  }
  return env;
}
