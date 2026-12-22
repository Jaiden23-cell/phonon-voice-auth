// Default Better Auth instance built from process.env and SQLITE_PATH.
// Exported for tooling and the server. Tests build isolated instances with
// createAuthOptions() instead of importing this module.
import { betterAuth } from "better-auth";
import { loadEnv } from "./env.js";
import { openDatabase } from "./db.js";
import { createAuthOptions } from "./auth-config.js";

const env = loadEnv(process.env);
const db = openDatabase(env.SQLITE_PATH);

export const authConfig = createAuthOptions(env, db);
export const auth = betterAuth(authConfig);
export { db };
