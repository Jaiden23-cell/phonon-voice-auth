import "dotenv/config";
import { serve } from "@hono/node-server";
import { betterAuth } from "better-auth";
import { loadEnv, validateEnv } from "./env.js";
import { openDatabase } from "./db.js";
import { createAuthOptions } from "./auth-config.js";
import { migrateDatabase } from "./migrate.js";
import { createApp } from "./app.js";

async function main() {
  const env = loadEnv(process.env);
  validateEnv(env);

  const db = openDatabase(env.SQLITE_PATH);
  const authOptions = createAuthOptions(env, db);

  // Production startup is safe: directories are created, WAL is on, and the
  // schema migration runs before the port opens. It is idempotent.
  if (env.AUTO_MIGRATE) {
    await migrateDatabase(authOptions, (msg) => console.log(`[phonon-auth] ${msg}`));
  }

  const auth = betterAuth(authOptions);
  const app = createApp({ auth, db, env });

  const server = serve(
    { fetch: app.fetch, hostname: env.HOST, port: env.PORT },
    (info) => {
      console.log(`[phonon-auth] listening on http://${info.address}:${info.port}`);
      console.log(`[phonon-auth] public base URL: ${env.BETTER_AUTH_URL}`);
    },
  );

  const shutdown = (signal) => {
    console.log(`[phonon-auth] ${signal} received, closing.`);
    server.close(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(`[phonon-auth] failed to start: ${error.message}`);
  process.exit(1);
});
