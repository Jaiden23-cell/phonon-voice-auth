import { getMigrations } from "better-auth/db/migration";
import { ensureAuthTables } from "./db.js";

// Creates or updates the Better Auth tables for the given options/database.
// Safe to run on every start: it does nothing when the schema is current.
export async function migrateDatabase(authOptions, log = () => {}) {
  const plan = await getMigrations(authOptions);
  const created = plan.toBeCreated.map((t) => t.table);
  const altered = plan.toBeAdded.map((t) => t.table);
  const indexes = plan.toBeAddedIndexes.length;
  const hasWork = created.length > 0 || altered.length > 0 || indexes > 0;

  if (hasWork) {
    await plan.runMigrations();
    log(`Better Auth schema migrated: created=[${created.join(", ")}] altered=[${altered.join(", ")}] indexes=${indexes}`);
  } else {
    log("Better Auth schema is up to date.");
  }

  // Service-owned tables (rate limiter).
  ensureAuthTables(authOptions.database);

  return { created, altered, indexes, changed: hasWork };
}
