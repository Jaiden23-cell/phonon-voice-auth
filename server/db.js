import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// Opens the SQLite database file. Creates the parent directory if needed and
// enables WAL mode so reads and writes do not block each other.
export function openDatabase(sqlitePath = "./data/auth.db") {
  const target = sqlitePath === ":memory:" ? sqlitePath : path.resolve(sqlitePath);

  if (target !== ":memory:") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }

  let db;
  try {
    db = new Database(target);
  } catch (error) {
    const err = new Error(`Cannot open SQLite database at ${target}: ${error.message}`);
    err.code = "DB_OPEN_FAILED";
    throw err;
  }

  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");

  ensureAuthTables(db);
  return db;
}

// Tables owned by this service (not by Better Auth).
export function ensureAuthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signup_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_signup_attempts_ip_time
      ON signup_attempts (ip, created_at);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      last4 TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      request_count INTEGER NOT NULL DEFAULT 0,
      character_count INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER,
      rate_window_start INTEGER NOT NULL DEFAULT 0,
      rate_window_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (key_hash);

    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      object_key TEXT NOT NULL UNIQUE,
      format TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      duration_sec REAL,
      voice TEXT,
      text TEXT,
      speed REAL,
      source TEXT NOT NULL DEFAULT 'web',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_user_created ON media (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_media_created ON media (created_at);
  `);
}
