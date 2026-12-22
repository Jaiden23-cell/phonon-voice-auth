import "dotenv/config";
import { loadEnv } from "./env.js";
import { openDatabase } from "./db.js";
import { createAuthOptions } from "./auth-config.js";
import { migrateDatabase } from "./migrate.js";

// Standalone migration command: `npm run migrate`.
// Uses the same config as the server, so it is safe to run before a restart.
async function main() {
  const env = loadEnv(process.env);
  const db = openDatabase(env.SQLITE_PATH);
  // A placeholder secret is enough for schema introspection.
  const authOptions = createAuthOptions(
    { ...env, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET || "migration-placeholder-secret-value-0000" },
    db,
  );
  try {
    const result = await migrateDatabase(authOptions, (msg) => console.log(msg));
    console.log(`Database: ${env.SQLITE_PATH}`);
    console.log(result.changed ? "Migration complete." : "Nothing to migrate.");
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(`Migration failed: ${error.message}`);
  process.exit(1);
});
