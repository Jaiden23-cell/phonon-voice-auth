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
  `);
}
