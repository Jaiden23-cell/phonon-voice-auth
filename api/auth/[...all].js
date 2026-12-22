// Vercel catch-all proxy: /api/auth/* -> Azula auth service on 127.0.0.1:8091.
//
// The public backend URL is reached through zrok; the Rust voice server on
// Azula forwards /api/auth/* to the local Node service. This function forwards
// method, path, query, body, client IP headers, cookies and Set-Cookie
// headers so Better Auth works as if it were same-origin.
//
// Env: AUTH_BACKEND_URL (default https://phonon-voice.shares.zrok.io)

const BACKEND = (process.env.AUTH_BACKEND_URL || "https://phonon-voice.shares.zrok.io").replace(
  /\/+$/,
  "",
);

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  const first = Array.isArray(xff) ? xff[0] : xff;
  if (first) return String(first).split(",")[0].trim();
  const real = req.headers["x-real-ip"];
  if (real) return String(Array.isArray(real) ? real[0] : real).trim();
  return (req.socket && req.socket.remoteAddress) || "";
}

async function readStream(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function requestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const body = req.body;
  if (body === undefined || body === null) return readStream(req);
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return body;
  if (typeof body === "string") return body;
  return JSON.stringify(body);
}

// Uses only standard Node response methods so it works on Vercel and in tests.
function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(data));
}

export default async function handler(req, res) {
  let url = req.url || "/api/auth";
  // Vercel rewrites add a "path" query param for the splat route; remove it.
  if (url.includes("path=")) {
    const [p, q = ""] = url.split("?");
    const params = new URLSearchParams(q);
    params.delete("path");
    const rest = params.toString();
    url = rest ? `${p}?${rest}` : p;
  }
  const target = `${BACKEND}${url.startsWith("/") ? url : `/${url}`}`;

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }

  // Forward the real visitor IP so rate limiting and captcha see it.
  const ip = clientIp(req);
  if (ip) {
    headers["x-real-ip"] = ip;
    if (!headers["x-forwarded-for"]) headers["x-forwarded-for"] = ip;
  }
  headers["x-forwarded-proto"] = headers["x-forwarded-proto"] || "https";
  headers["x-forwarded-host"] = headers["x-forwarded-host"] || headers.host || "";
  headers["accept-encoding"] = "identity";
  // zrok shows an interstitial page to browsers; this header skips it for server calls.
  headers["skip_zrok_interstitial"] = "1";

  let body;
  try {
    body = await requestBody(req);
  } catch {
    sendJson(res, 400, { code: "BAD_REQUEST", message: "Could not read the request body." });
    return;
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    sendJson(res, 502, {
      code: "BAD_GATEWAY",
      message: "The sign-in service is not reachable. Try again in a moment.",
    });
    return;
  }

  // Copy response headers, dropping hop-by-hop and encoding headers because
  // fetch already decoded the body.
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") return;
    if (lower === "content-encoding" || lower === "content-length" || HOP_BY_HOP.has(lower)) return;
    res.setHeader(key, value);
  });

  // Forward every Set-Cookie header (cookie clearing sends several).
  const cookies =
    typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
  if (cookies.length) {
    res.setHeader("set-cookie", cookies);
  } else {
    const single = upstream.headers.get("set-cookie");
    if (single) res.setHeader("set-cookie", single);
  }
  if (!res.getHeader("cache-control")) res.setHeader("cache-control", "no-store");

  let payload;
  try {
    payload = Buffer.from(await upstream.arrayBuffer());
  } catch {
    sendJson(res, 502, {
      code: "BAD_GATEWAY",
      message: "The sign-in service sent an unreadable reply. Try again in a moment.",
    });
    return;
  }
  res.statusCode = upstream.status;
  res.end(payload);
}
