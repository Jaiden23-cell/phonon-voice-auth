// Vercel catch-all proxy: /api/keys/* -> Azula auth service on 127.0.0.1:8091.
// Forwards the session cookie and Set-Cookie so key creation and revoke work.
// Env: KEYS_BACKEND_URL or AUTH_BACKEND_URL (default https://phonon-voice.shares.zrok.io)

import { createProxy } from "../_proxy.js";

const BACKEND = (
  process.env.KEYS_BACKEND_URL ||
  process.env.AUTH_BACKEND_URL ||
  "https://phonon-voice.shares.zrok.io"
).replace(/\/+$/, "");

function buildKeysTargetUrl(reqUrl, base) {
  const parsed = new URL(reqUrl || "/api/keys", "http://vercel.local");
  let suffix = parsed.pathname.replace(/^\/api\/keys/, "");
  const pathParam = parsed.searchParams.get("path");
  if (pathParam !== null) {
    suffix = `/${pathParam.replace(/^\/+/, "")}`;
    parsed.searchParams.delete("path");
  }
  if (suffix === "/") suffix = "";
  if (suffix && !suffix.startsWith("/")) suffix = `/${suffix}`;
  const query = parsed.searchParams.toString();
  return `${base}/api/keys${suffix}${query ? `?${query}` : ""}`;
}

export { buildKeysTargetUrl };

export default createProxy({
  backend: BACKEND,
  timeoutMs: 30000,
  errorShape: "generic",
  resolveUrl: (reqUrl, base) => buildKeysTargetUrl(reqUrl, base),
});
