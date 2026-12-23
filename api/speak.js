// Vercel function: /api/speak -> Azula auth service on 127.0.0.1:8091.
// Forwards the session cookie and Set-Cookie so signed-in clips are saved.
// Env: AUTH_BACKEND_URL (default https://phonon-voice.shares.zrok.io)

import { createProxy } from "./_proxy.js";

const BACKEND = (
  process.env.SPEAK_BACKEND_URL ||
  process.env.AUTH_BACKEND_URL ||
  "https://phonon-voice.shares.zrok.io"
).replace(/\/+$/, "");

export default createProxy({
  backend: BACKEND,
  targetPath: "/api/speak",
  timeoutMs: 150000,
  errorShape: "speak",
});
