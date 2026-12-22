// Entry point for the browser bundle (vendor/better-auth-client.js).
// Build: npm run build:client
import { createAuthClient } from "better-auth/client";

window.BetterAuthClient = { createAuthClient };
