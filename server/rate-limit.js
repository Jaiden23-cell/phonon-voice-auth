import { ensureAuthTables } from "./db.js";

export const SIGNUP_LIMIT = 5;
export const SIGNUP_WINDOW_MS = 15 * 60 * 1000;

// Behind Vercel and zrok the visitor IP arrives in x-forwarded-for (first
// address) or x-real-ip.
export function getClientIp(headers) {
  const h = headers instanceof Headers ? headers : new Headers(headers || {});
  const forwarded = h.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0].trim();
    if (first) return first;
  }
  const real = (h.get("x-real-ip") || "").trim();
  if (real) return real;
  return "unknown";
}

// Fixed-window rate limiter stored in SQLite so counts survive restarts.
// `check` counts one attempt. It allows the first `limit` attempts in the
// window and blocks the next ones with `allowed: false`.
export function createSignupRateLimiter(db, options = {}) {
  const limit = options.limit ?? SIGNUP_LIMIT;
  const windowMs = options.windowMs ?? SIGNUP_WINDOW_MS;
  const now = options.now ?? (() => Date.now());

  ensureAuthTables(db);

  const pruneStmt = db.prepare("DELETE FROM signup_attempts WHERE created_at <= ?");
  const countStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM signup_attempts WHERE ip = ? AND created_at > ?",
  );
  const oldestStmt = db.prepare(
    "SELECT MIN(created_at) AS t FROM signup_attempts WHERE ip = ? AND created_at > ?",
  );
  const insertStmt = db.prepare("INSERT INTO signup_attempts (ip, created_at) VALUES (?, ?)");

  const runCheck = db.transaction((ip, at) => {
    const windowStart = at - windowMs;
    pruneStmt.run(windowStart);
    const used = countStmt.get(ip, windowStart).n;
    if (used >= limit) {
      const oldest = oldestStmt.get(ip, windowStart).t ?? at;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - at) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds, used };
    }
    insertStmt.run(ip, at);
    return { allowed: true, remaining: limit - used - 1, retryAfterSeconds: 0, used: used + 1 };
  });

  return {
    limit,
    windowMs,
    check(ip) {
      const key = String(ip || "unknown");
      return runCheck(key, now());
    },
    // Read-only peek, used by tests and diagnostics.
    peek(ip) {
      const at = now();
      const windowStart = at - windowMs;
      return countStmt.get(String(ip || "unknown"), windowStart).n;
    },
  };
}
