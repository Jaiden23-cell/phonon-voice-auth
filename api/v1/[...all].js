// Vercel catch-all proxy: /v1/* -> Azula speech API on the auth service (8091).
//
// Public base URL: https://phonon-voice.vercel.app/v1
// The rewrite sends the request to /api/v1/[...all] and may add a ?path=...
// query param with the original sub-path. This function strips that param and
// always forwards to <backend>/v1<sub-path>, so the backend sees /v1/*.
//
// Env: V1_BACKEND_URL or AUTH_BACKEND_URL (default https://phonon-voice.shares.zrok.io)

const BACKEND = (
  process.env.V1_BACKEND_URL ||
  process.env.AUTH_BACKEND_URL ||
  "https://phonon-voice.shares.zrok.io"
).replace(/\/+$/, "");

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

function sendJson(res, status, data, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("access-control-allow-origin", "*");
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  res.end(JSON.stringify(data));
}

// Builds the backend /v1 URL from the Vercel function URL. Handles both
// /api/v1/audio/speech and /api/v1?path=audio/speech forms.
export function buildTargetUrl(reqUrl) {
  const parsed = new URL(reqUrl || "/api/v1", "http://vercel.local");
  let suffix = parsed.pathname.replace(/^\/api\/v1/, "");
  const pathParam = parsed.searchParams.get("path");
  if (pathParam !== null) {
    suffix = `/${pathParam.replace(/^\/+/, "")}`;
    parsed.searchParams.delete("path");
  }
  if (suffix === "/") suffix = "";
  if (suffix && !suffix.startsWith("/")) suffix = `/${suffix}`;
  const query = parsed.searchParams.toString();
  return `${BACKEND}/v1${suffix}${query ? `?${query}` : ""}`;
}

export default async function handler(req, res) {
  // CORS preflight can be answered locally; the backend sends the same headers.
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader(
      "access-control-allow-headers",
      "Authorization, Content-Type, OpenAI-Organization, OpenAI-Project",
    );
    res.setHeader("access-control-expose-headers", "Content-Type, Retry-After");
    res.setHeader("access-control-max-age", "86400");
    res.end();
    return;
  }

  const target = buildTargetUrl(req.url);

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  const ip = clientIp(req);
  if (ip) {
    headers["x-real-ip"] = ip;
    if (!headers["x-forwarded-for"]) headers["x-forwarded-for"] = ip;
  }
  headers["x-forwarded-proto"] = headers["x-forwarded-proto"] || "https";
  headers["accept-encoding"] = "identity";

  let body;
  try {
    body = await requestBody(req);
  } catch {
    sendJson(res, 400, {
      error: {
        message: "Could not read the request body.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_request",
      },
    });
    return;
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(150000),
    });
  } catch {
    sendJson(res, 502, {
      error: {
        message: "The speech service is not reachable. Try again in a moment.",
        type: "api_error",
        param: null,
        code: "backend_unavailable",
      },
    });
    return;
  }

  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") return;
    if (lower === "content-encoding" || lower === "content-length" || HOP_BY_HOP.has(lower)) return;
    res.setHeader(key, value);
  });
  if (!res.getHeader("access-control-allow-origin")) {
    res.setHeader("access-control-allow-origin", "*");
  }
  if (!res.getHeader("cache-control")) res.setHeader("cache-control", "no-store");

  let payload;
  try {
    payload = Buffer.from(await upstream.arrayBuffer());
  } catch {
    sendJson(res, 502, {
      error: {
        message: "The speech service sent an unreadable reply. Try again in a moment.",
        type: "api_error",
        param: null,
        code: "backend_error",
      },
    });
    return;
  }
  res.statusCode = upstream.status;
  res.end(payload);
}
