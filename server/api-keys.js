import crypto from "node:crypto";
import { ensureAuthTables } from "./db.js";

export const API_KEY_PREFIX = "sk-phonon-";
export const KEY_NAME_MAX = 80;
export const DEFAULT_RATE_LIMIT = 60;
export const DEFAULT_RATE_WINDOW_MS = 60 * 1000;

// Only a SHA-256 hash of the full key is stored. `prefix` (sk-phonon-ab12) and
// `last4` are shown in the account page so a user can tell keys apart.
export function hashApiKey(key) {
  return crypto.createHash("sha256").update(String(key), "utf8").digest("hex");
}

export function generateApiKey() {
  const random = crypto.randomBytes(24).toString("base64url");
  const key = API_KEY_PREFIX + random;
  return {
    key,
    hash: hashApiKey(key),
    prefix: API_KEY_PREFIX + random.slice(0, 4),
    last4: random.slice(-4),
  };
}

function toMeta(row) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    last4: row.last4,
    masked: `${row.prefix}…${row.last4}`,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    requestCount: row.request_count,
    characterCount: row.character_count,
  };
}

// Stores and checks API keys. `now` is injectable for tests.
export function createApiKeyStore(db, options = {}) {
  const now = options.now ?? (() => Date.now());
  ensureAuthTables(db);

  const listStmt = db.prepare(`
    SELECT id, name, prefix, last4, created_at, last_used_at, request_count, character_count
    FROM api_keys
    WHERE user_id = ? AND revoked_at IS NULL
    ORDER BY created_at DESC, id DESC
  `);
  const insertStmt = db.prepare(`
    INSERT INTO api_keys
      (id, user_id, name, key_hash, prefix, last4, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const revokeStmt = db.prepare(`
    UPDATE api_keys SET revoked_at = ?
    WHERE id = ? AND user_id = ? AND revoked_at IS NULL
  `);
  const findStmt = db.prepare(`
    SELECT k.id, k.user_id, k.name, k.prefix, k.last4, k.created_at, k.revoked_at
    FROM api_keys k
    JOIN user u ON u.id = k.user_id
    WHERE k.key_hash = ? AND k.revoked_at IS NULL
    LIMIT 1
  `);
  const rateRowStmt = db.prepare(`
    SELECT rate_window_start, rate_window_count, revoked_at
    FROM api_keys WHERE id = ?
  `);
  const setRateStmt = db.prepare(`
    UPDATE api_keys SET rate_window_start = ?, rate_window_count = ?
    WHERE id = ?
  `);
  const usageStmt = db.prepare(`
    UPDATE api_keys
    SET last_used_at = ?, request_count = request_count + 1, character_count = character_count + ?
    WHERE id = ? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM user WHERE user.id = api_keys.user_id)
  `);

  // Fixed window per key, stored in SQLite so limits survive restarts.
  const consumeRateTx = db.transaction((keyId, at, limit, windowMs) => {
    const row = rateRowStmt.get(keyId);
    if (!row || row.revoked_at !== null) return { allowed: false, revoked: true, retryAfterSeconds: 0 };
    const windowStart = Number(row.rate_window_start) || 0;
    let count = Number(row.rate_window_count) || 0;
    let start = windowStart;
    if (windowStart <= 0 || at - windowStart >= windowMs || at < windowStart) {
      start = at;
      count = 0;
    }
    if (count >= limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((start + windowMs - at) / 1000));
      return { allowed: false, revoked: false, retryAfterSeconds };
    }
    count += 1;
    setRateStmt.run(start, count, keyId);
    return { allowed: true, revoked: false, retryAfterSeconds: 0, remaining: limit - count };
  });

  return {
    listByUser(userId) {
      return listStmt.all(userId).map(toMeta);
    },
    create(userId, name) {
      const generated = generateApiKey();
      const id = crypto.randomUUID();
      const createdAt = now();
      insertStmt.run(id, userId, name, generated.hash, generated.prefix, generated.last4, createdAt);
      return {
        key: generated.key,
        apiKey: {
          id,
          name,
          prefix: generated.prefix,
          last4: generated.last4,
          masked: `${generated.prefix}…${generated.last4}`,
          createdAt,
          lastUsedAt: null,
          requestCount: 0,
          characterCount: 0,
        },
      };
    },
    revoke(userId, id) {
      return revokeStmt.run(now(), id, userId).changes > 0;
    },
    // Returns the key row only if the key exists, is not revoked and its owner
    // still exists. A revoked key stops working on the next request.
    findByToken(token) {
      if (typeof token !== "string" || !token.startsWith(API_KEY_PREFIX)) return null;
      return findStmt.get(hashApiKey(token)) || null;
    },
    consumeRate(keyId, { limit = DEFAULT_RATE_LIMIT, windowMs = DEFAULT_RATE_WINDOW_MS } = {}) {
      return consumeRateTx(keyId, now(), limit, windowMs);
    },
    recordUsage(keyId, characters, at = now()) {
      return usageStmt.run(at, characters, keyId).changes > 0;
    },
  };
}
