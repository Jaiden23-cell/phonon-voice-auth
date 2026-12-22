// Shared Vercel Node proxy helper for the Azula auth service.
// Forwards cookies, Set-Cookie, client IP, query strings and binary bodies.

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

export function clientIp(req) {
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

function errorPayload(shape, message, code) {
  if (shape === "speak") return { ok: false, error: message, code };
  if (shape === "media") {
    return {
      error: { message, type: "api_error", param: null, code },
    };
  }
  return { code, message };
}

function sendJson(res, status, data, shape, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  res.end(JSON.stringify(data));
}

// Builds the backend /api/media URL from the Vercel function URL. Handles both
// /api/media/123 and /api/media?path=123 forms.
export function buildMediaTargetUrl(reqUrl, backend) {
  const parsed = new URL(reqUrl || "/api/media", "http://vercel.local");
  let suffix = parsed.pathname.replace(/^\/api\/media/, "");
  const pathParam = parsed.searchParams.get("path");
  if (pathParam !== null) {
    suffix = `/${pathParam.replace(/^\/+/, "")}`;
    parsed.searchParams.delete("path");
  }
  if (suffix === "/") suffix = "";
  if (suffix && !suffix.startsWith("/")) suffix = `/${suffix}`;
  const query = parsed.searchParams.toString();
  return `${backend}/api/media${suffix}${query ? `?${query}` : ""}`;
}

export function createProxy({
  backend,
  targetPath,
  resolveUrl,
  timeoutMs = 30000,
  errorShape = "generic",
}) {
  const base = String(backend || "").replace(/\/+$/, "");

  return async function handler(req, res) {
    const target = resolveUrl ? resolveUrl(req.url, base) : `${base}${targetPath}`;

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
    headers["x-forwarded-host"] = headers["x-forwarded-host"] || headers.host || "";
    headers["accept-encoding"] = "identity";
    // zrok can show an HTML interstitial page. API calls must skip it.
    headers["skip_zrok_interstitial"] = "1";

    let body;
    try {
      body = await requestBody(req);
    } catch {
      sendJson(
        res,
        400,
        errorPayload(errorShape, "Could not read the request body.", "invalid_request"),
        errorShape,
      );
      return;
    }

    let upstream;
    try {
      upstream = await fetch(target, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      sendJson(
        res,
        502,
        errorPayload(errorShape, "The service is not reachable. Try again in a moment.", "backend_unavailable"),
        errorShape,
      );
      return;
    }

    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "set-cookie") return;
      if (lower === "content-encoding" || lower === "content-length" || HOP_BY_HOP.has(lower)) return;
      res.setHeader(key, value);
    });

    const cookies =
      typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
    if (cookies.length) {
      res.setHeader("set-cookie", cookies);
    } else {
      const single = upstream.headers.get("set-cookie");
      if (single) res.setHeader("set-cookie", single);
    }
    if (!res.getHeader("cache-control")) res.setHeader("cache-control", "no-store");

    if (req.method === "HEAD") {
      res.statusCode = upstream.status;
      res.end();
      return;
    }

    let payload;
    try {
      payload = Buffer.from(await upstream.arrayBuffer());
    } catch {
      sendJson(
        res,
        502,
        errorPayload(errorShape, "The service sent an unreadable reply. Try again in a moment.", "backend_error"),
        errorShape,
      );
      return;
    }
    res.statusCode = upstream.status;
    res.end(payload);
  };
}
