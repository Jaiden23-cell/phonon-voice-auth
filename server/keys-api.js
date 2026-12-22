import { Hono } from "hono";
import { KEY_NAME_MAX } from "./api-keys.js";
import { buildTrustedOrigins } from "./auth-config.js";

function keyError(message, { status = 400, type = "invalid_request_error", code = null } = {}) {
  return Response.json({ error: { message, type, param: null, code } }, { status });
}

// Account API for API keys: /api/keys. Requires a Better Auth session and a
// same-origin request from the Phonon Voice site.
export function createKeysApp({ auth, env, keyStore }) {
  const app = new Hono();
  const allowedOrigins = new Set(buildTrustedOrigins(env).map((o) => o.replace(/\/+$/, "")));

  app.use("*", async (c, next) => {
    const origin = (c.req.header("origin") || "").trim().replace(/\/+$/, "");
    const fetchSite = (c.req.header("sec-fetch-site") || "").trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return keyError("This request must come from the Phonon Voice site.", {
        status: 403,
        type: "permission_error",
        code: "forbidden_origin",
      });
    }
    if (origin && !allowedOrigins.has(origin)) {
      return keyError("This request must come from the Phonon Voice site.", {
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
      return keyError("Sign in to manage API keys.", {
        status: 401,
        type: "authentication_error",
        code: "unauthorized",
      });
    }
    c.set("user", session.user);
    return next();
  });

  app.get("/", (c) => {
    const user = c.get("user");
    return c.json({ keys: keyStore.listByUser(user.id) }, 200, { "cache-control": "no-store" });
  });

  app.post("/", async (c) => {
    let body;
    try {
      body = await c.req.raw.json();
    } catch {
      body = null;
    }
    const rawName = body && typeof body === "object" ? body.name : "";
    if (typeof rawName !== "string") {
      return keyError("Enter a name for the key.", { status: 400, code: "invalid_name" });
    }
    const name = rawName.trim();
    if (!name) {
      return keyError("Enter a name for the key.", { status: 400, code: "invalid_name" });
    }
    if (name.length > KEY_NAME_MAX) {
      return keyError(`Key names can be at most ${KEY_NAME_MAX} characters.`, {
        status: 400,
        code: "invalid_name",
      });
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      return keyError("Key names cannot contain control characters.", {
        status: 400,
        code: "invalid_name",
      });
    }
    const user = c.get("user");
    const created = keyStore.create(user.id, name);
    // The full key is returned only in this response. Only its hash is stored.
    return c.json({ key: created.key, apiKey: created.apiKey }, 201, { "cache-control": "no-store" });
  });

  const revokeHandler = (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!id || !keyStore.revoke(user.id, id)) {
      return keyError("API key not found.", { status: 404, type: "not_found_error", code: "not_found" });
    }
    return c.json({ ok: true, id }, 200, { "cache-control": "no-store" });
  };
  app.delete("/:id", revokeHandler);
  app.post("/:id/revoke", revokeHandler);

  app.all("*", (c) =>
    keyError("Not found.", { status: 404, type: "not_found_error", code: "not_found" }),
  );

  app.onError((err, c) => {
    console.error("[phonon-auth] keys api error:", err?.message || "unknown");
    return keyError("The server could not complete this request. Try again.", {
      status: 500,
      type: "server_error",
      code: "internal_error",
    });
  });

  return app;
}
