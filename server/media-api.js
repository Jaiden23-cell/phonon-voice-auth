import { Hono } from "hono";
import { buildTrustedOrigins } from "./auth-config.js";
import { MEDIA_MIME, bodyToBuffer } from "./media.js";

function mediaError(message, { status = 400, type = "invalid_request_error", code = null } = {}) {
  return Response.json({ error: { message, type, param: null, code } }, { status });
}

function formatBytesForError() {
  return "Delete some clips in History or on your account page to free space.";
}

function safeFilename(row) {
  const voice = String(row.voice || "phonon")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "phonon";
  let date = "clip";
  try {
    date = new Date(Number(row.created_at)).toISOString().slice(0, 10);
  } catch {}
  const ext = String(row.format || "mp3").replace(/[^a-z0-9]/g, "") || "mp3";
  return `phonon-${voice}-${date}-${String(row.id).slice(2, 8) || "clip"}.${ext}`;
}

// Parses one "bytes=start-end" range. Returns null when absent, or
// { invalid: true } when the range cannot be satisfied.
function parseRange(header, total) {
  if (!header) return null;
  const text = String(header).trim();
  const match = /^bytes=(\d*)-(\d*)$/.exec(text);
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return { invalid: true };
  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return { invalid: true };
  }
  return { start, end };
}

// Owner-only media API, mounted at /api/media. Uses the Better Auth session
// cookie. Never returns object keys, bucket names or credentials.
export function createMediaApp({ auth, media, env }) {
  const app = new Hono();
  const allowedOrigins = new Set(buildTrustedOrigins(env).map((o) => o.replace(/\/+$/, "")));

  app.use("*", async (c, next) => {
    const origin = (c.req.header("origin") || "").trim().replace(/\/+$/, "");
    const fetchSite = (c.req.header("sec-fetch-site") || "").trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return mediaError("This request must come from the Phonon Voice site.", {
        status: 403,
        type: "permission_error",
        code: "forbidden_origin",
      });
    }
    if (origin && !allowedOrigins.has(origin)) {
      return mediaError("This request must come from the Phonon Voice site.", {
        status: 403,
        type: "permission_error",
        code: "forbidden_origin",
      });
    }
    let session;
    try {
      session = await auth.api.getSession({ headers: c.req.raw.headers });
    } catch {
      session = null;
    }
    if (!session || !session.user || !session.user.id) {
      return mediaError(
        c.req.method === "GET"
          ? "Sign in to see your clips."
          : "Sign in to manage your clips.",
        { status: 401, type: "authentication_error", code: "unauthorized" },
      );
    }
    c.set("user", session.user);
    return next();
  });

  app.get("/usage", (c) => {
    const user = c.get("user");
    return c.json(media.usageFor(user.id), 200, { "cache-control": "no-store" });
  });

  app.get("/", (c) => {
    const user = c.get("user");
    const limit = Number(c.req.query("limit") || 30);
    const cursor = c.req.query("cursor") || null;
    try {
      const page = media.list(user.id, { limit, cursor });
      return c.json(page, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error && error.code === "INVALID_CURSOR") {
        return mediaError(error.message, { status: 400, code: "invalid_cursor" });
      }
      throw error;
    }
  });

  app.get("/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const row = media.getOwned(user.id, id);
    if (!row) {
      return mediaError("Clip not found.", { status: 404, type: "not_found_error", code: "not_found" });
    }

    const total = Number(row.bytes);
    const range = parseRange(c.req.header("range"), total);
    if (range && range.invalid) {
      return c.body(null, 416, {
        "content-range": `bytes */${total}`,
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      });
    }

    let result;
    try {
      result = await media.streamObject({
        key: row.object_key,
        range: range ? `bytes=${range.start}-${range.end}` : undefined,
      });
    } catch (error) {
      if (error && error.code === "MEDIA_NOT_FOUND") {
        return mediaError("Clip not found.", { status: 404, type: "not_found_error", code: "not_found" });
      }
      if (error && error.code === "STORAGE_NOT_CONFIGURED") {
        return mediaError("Media storage is not available right now.", {
          status: 503,
          type: "server_error",
          code: "storage_unavailable",
        });
      }
      return mediaError("Could not read the clip. Try again in a moment.", {
        status: 502,
        type: "server_error",
        code: "storage_error",
      });
    }

    let data;
    try {
      data = await bodyToBuffer(result.body);
    } catch {
      return mediaError("Could not read the clip. Try again in a moment.", {
        status: 502,
        type: "server_error",
        code: "storage_error",
      });
    }

    const download = c.req.query("download") === "1";
    const filename = safeFilename(row);
    const headers = {
      "content-type": MEDIA_MIME[row.format] || result.contentType || "application/octet-stream",
      "content-length": String(data.length),
      "accept-ranges": "bytes",
      "content-disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    };

    if (range) {
      const contentRange =
        result.contentRange || `bytes ${range.start}-${range.end}/${total}`;
      headers["content-range"] = contentRange;
      return c.body(data, 206, headers);
    }
    return c.body(data, 200, headers);
  });

  app.delete("/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    let removed;
    try {
      removed = await media.deleteMedia(user.id, id);
    } catch (error) {
      if (error && error.code === "STORAGE_NOT_CONFIGURED") {
        return mediaError("Media storage is not available right now.", {
          status: 503,
          type: "server_error",
          code: "storage_unavailable",
        });
      }
      return mediaError(error?.message || "Could not delete the clip. Try again.", {
        status: error?.status || 502,
        type: "server_error",
        code: "storage_error",
      });
    }
    if (!removed) {
      return mediaError("Clip not found.", { status: 404, type: "not_found_error", code: "not_found" });
    }
    return c.json(
      { ok: true, id, usage: media.usageFor(user.id) },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.all("*", (c) =>
    mediaError("Not found.", { status: 404, type: "not_found_error", code: "not_found" }),
  );

  app.onError((err, c) => {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    if (status >= 500) {
      console.error("[phonon-auth] media api error:", err?.code || err?.message || "unknown");
    }
    const code = (err && err.code) || "internal_error";
    const message =
      status >= 500
        ? "The server could not complete this request. Try again."
        : err?.message || "The request was not valid.";
    return mediaError(message, {
      status,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      code: String(code).toLowerCase(),
    });
  });

  return app;
}
