// Vercel catch-all proxy: /api/media/* -> Azula media API on 127.0.0.1:8091.
// Forwards the session cookie, Range requests and audio bytes.
// Env: AUTH_BACKEND_URL (default https://phonon-voice.shares.zrok.io)

import { createProxy, buildMediaTargetUrl } from "../_proxy.js";

export { buildMediaTargetUrl };

const BACKEND = (
  process.env.MEDIA_BACKEND_URL ||
  process.env.AUTH_BACKEND_URL ||
  "https://phonon-voice.shares.zrok.io"
).replace(/\/+$/, "");

export default createProxy({
  backend: BACKEND,
  timeoutMs: 30000,
  errorShape: "media",
  resolveUrl: (reqUrl, base) => buildMediaTargetUrl(reqUrl, base),
});
