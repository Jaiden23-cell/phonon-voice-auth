import { Hono } from "hono";
import {
  ALL_FORMATS,
  BASE_FORMATS,
  EXTENDED_FORMATS,
  encodeAudio,
  isFfmpegAvailable,
} from "./audio.js";
import {
  ACCEPTED_MODELS,
  DEFAULT_MODEL,
  listVoices,
  resolveVoice,
} from "./voices.js";

export const MAX_INPUT_CHARS = 1600;
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 2.0;

export function openAiError(
  message,
  { status = 400, type = "invalid_request_error", param = null, code = null } = {},
) {
  return Response.json({ error: { message, type, param, code } }, { status });
}

function errorResponse(c, message, options = {}) {
  const { status = 400, type = "invalid_request_error", param = null, code = null, headers = {} } =
    options;
  return c.json(
    { error: { message, type, param, code } },
    status,
    {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "Content-Type, Retry-After",
      "cache-control": "no-store",
      ...headers,
    },
  );
}

// OpenAI-compatible API: /v1/models, /v1/voices, /v1/audio/speech.
// Auth is `Authorization: Bearer sk-phonon-...`.
export function createV1App({
  env,
  keyStore,
  fetchImpl = fetch,
  now = () => Date.now(),
  ffmpegAvailable,
  ffmpegPath,
  media,
}) {
  const app = new Hono();
  const backendUrl = String(env.VOICE_BACKEND_URL || "http://127.0.0.1:8082").replace(/\/+$/, "");
  const rateLimit = Number(env.API_KEY_RATE_LIMIT) || 60;
  const rateWindowMs = Number(env.API_KEY_RATE_WINDOW_MS) || 60000;
  const timeoutMs = Number(env.VOICE_TIMEOUT_MS) || 120000;
  const ffmpegBin = ffmpegPath || env.FFMPEG_PATH || "ffmpeg";
  const hasFfmpeg = ffmpegAvailable ?? isFfmpegAvailable(ffmpegBin);

  app.use("*", async (c, next) => {
    c.header("access-control-allow-origin", "*");
    c.header("access-control-allow-methods", "GET, POST, OPTIONS");
    c.header(
      "access-control-allow-headers",
      "Authorization, Content-Type, OpenAI-Organization, OpenAI-Project",
    );
    c.header("access-control-expose-headers", "Content-Type, Retry-After");
    c.header("access-control-max-age", "86400");
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    return next();
  });

  // Bearer key check for every /v1 route.
  app.use("*", async (c, next) => {
    const header = (c.req.header("authorization") || "").trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const token = match ? match[1].trim() : "";
    if (!token) {
      return errorResponse(
        c,
        "You didn't provide an API key. Pass it as: Authorization: Bearer sk-phonon-... Create one at https://phonon-voice.vercel.app/account.",
        { status: 401, type: "invalid_request_error", code: "invalid_api_key" },
      );
    }
    const key = keyStore.findByToken(token);
    if (!key) {
      return errorResponse(
        c,
        "Incorrect API key provided. The key is invalid or was revoked. Create a new key at https://phonon-voice.vercel.app/account.",
        { status: 401, type: "invalid_request_error", code: "invalid_api_key" },
      );
    }
    c.set("apiKey", key);
    return next();
  });

  app.get("/models", (c) => {
    const created = 1735689600;
    return c.json(
      {
        object: "list",
        data: ACCEPTED_MODELS.map((id) => ({
          id,
          object: "model",
          created,
          owned_by: "phonon",
        })),
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.get("/voices", (c) => {
    const voices = listVoices();
    return c.json(
      {
        object: "list",
        default_voice: "Delia",
        openai_voices: {
          alloy: "Harper",
          ash: "Miles",
          ballad: "Delia",
          balloon: "Zoey",
          cedar: "Preston",
          coral: "Everly",
          echo: "Easton",
          fable: "Maeve",
          onyx: "Russell",
          nova: "Juniper",
          sage: "Hadley",
          shimmer: "Pippa",
          verse: "Micah",
        },
        data: voices,
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.post("/audio/speech", async (c) => {
    const key = c.get("apiKey");

    // Per-key request rate limit (fixed window, stored in SQLite).
    const rate = keyStore.consumeRate(key.id, { limit: rateLimit, windowMs: rateWindowMs });
    if (!rate.allowed) {
      if (rate.revoked) {
        return errorResponse(
          c,
          "Incorrect API key provided. The key is invalid or was revoked.",
          { status: 401, code: "invalid_api_key" },
        );
      }
      return errorResponse(
        c,
        `Rate limit reached for this API key: ${rateLimit} requests per ${Math.round(rateWindowMs / 1000)} seconds. Retry in ${rate.retryAfterSeconds} seconds.`,
        {
          status: 429,
          type: "requests",
          code: "rate_limit_exceeded",
          headers: { "retry-after": String(rate.retryAfterSeconds) },
        },
      );
    }

    let body;
    try {
      body = await c.req.raw.json();
    } catch {
      return errorResponse(c, "We could not parse the request body as JSON.", {
        status: 400,
        code: "invalid_json",
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(c, "The request body must be a JSON object.", {
        status: 400,
        code: "invalid_request",
      });
    }

    // model: accepted and ignored so OpenAI SDK defaults work.
    if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
      return errorResponse(c, "model must be a string.", {
        status: 400,
        param: "model",
        code: "invalid_type",
      });
    }

    // input: required string, 1..1600 characters.
    if (body.input === undefined || body.input === null) {
      return errorResponse(c, "input is required. Pass the text to speak as a string.", {
        status: 400,
        param: "input",
        code: "missing_required_parameter",
      });
    }
    if (typeof body.input !== "string") {
      return errorResponse(c, "input must be a string.", {
        status: 400,
        param: "input",
        code: "invalid_type",
      });
    }
    if (body.input.trim().length === 0) {
      return errorResponse(c, "input must not be empty.", {
        status: 400,
        param: "input",
        code: "invalid_value",
      });
    }
    if (body.input.length > MAX_INPUT_CHARS) {
      return errorResponse(
        c,
        `input is too long: ${body.input.length} characters. The maximum is ${MAX_INPUT_CHARS} characters.`,
        { status: 400, param: "input", code: "invalid_value" },
      );
    }

    // voice: OpenAI name, Phonon voice name or default Delia.
    if (body.voice !== undefined && body.voice !== null && typeof body.voice !== "string") {
      return errorResponse(c, "voice must be a string.", {
        status: 400,
        param: "voice",
        code: "invalid_type",
      });
    }
    const voice = resolveVoice(body.voice);

    // speed: number in 0.5..2.0, default 1.0.
    let speed = 1.0;
    if (body.speed !== undefined && body.speed !== null) {
      if (typeof body.speed !== "number" || !Number.isFinite(body.speed)) {
        return errorResponse(c, `speed must be a number between ${MIN_SPEED} and ${MAX_SPEED}.`, {
          status: 400,
          param: "speed",
          code: "invalid_type",
        });
      }
      if (body.speed < MIN_SPEED || body.speed > MAX_SPEED) {
        return errorResponse(c, `speed must be between ${MIN_SPEED} and ${MAX_SPEED}.`, {
          status: 400,
          param: "speed",
          code: "invalid_value",
        });
      }
      speed = body.speed;
    }

    // response_format: mp3 (default), wav, pcm, plus opus/flac/aac when ffmpeg exists.
    let format = "mp3";
    if (body.response_format !== undefined && body.response_format !== null) {
      if (typeof body.response_format !== "string") {
        return errorResponse(c, "response_format must be a string.", {
          status: 400,
          param: "response_format",
          code: "invalid_type",
        });
      }
      format = body.response_format.trim().toLowerCase();
    }
    if (!ALL_FORMATS.includes(format)) {
      return errorResponse(
        c,
        `response_format must be one of: ${ALL_FORMATS.join(", ")}.`,
        { status: 400, param: "response_format", code: "invalid_value" },
      );
    }
    if (EXTENDED_FORMATS.includes(format) && !hasFfmpeg) {
      return errorResponse(
        c,
        `response_format "${format}" is not available on this server. Use ${BASE_FORMATS.join(", ")}.`,
        { status: 400, param: "response_format", code: "unsupported_value" },
      );
    }

    // instructions (optional) is accepted and ignored.

    // Pre-generation storage check: fail before calling the voice server when
    // storage is unavailable or the owner is already at the quota. The exact
    // encoded size is checked again before saving.
    if (!media || !media.saveGenerated || !media.precheck) {
      return errorResponse(c, "Media storage is not available right now.", {
        status: 503,
        type: "server_error",
        code: "storage_unavailable",
      });
    }
    try {
      media.precheck(key.user_id);
    } catch (error) {
      if (error && error.code === "STORAGE_LIMIT_REACHED") {
        return errorResponse(
          c,
          "Storage limit reached. Delete some media in your account at https://phonon-voice.vercel.app/account (or in History on the voice page) to free space.",
          { status: 413, type: "invalid_request_error", code: "storage_limit_reached" },
        );
      }
      if (error && error.code === "STORAGE_NOT_CONFIGURED") {
        return errorResponse(c, "Media storage is not available right now. Try again later.", {
          status: 503,
          type: "server_error",
          code: "storage_unavailable",
        });
      }
      return errorResponse(c, "Media storage is not available right now.", {
        status: 503,
        type: "server_error",
        code: "storage_unavailable",
      });
    }

    let upstream;
    try {
      upstream = await fetchImpl(`${backendUrl}/api/speak`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: body.input, voice, speed }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return errorResponse(c, "The speech engine is not reachable right now. Try again in a moment.", {
        status: 502,
        type: "api_error",
        code: "backend_unavailable",
      });
    }
    if (!upstream.ok) {
      return errorResponse(c, "The speech engine could not make audio for this request.", {
        status: 502,
        type: "api_error",
        code: "backend_error",
      });
    }
    let payload;
    try {
      payload = await upstream.json();
    } catch {
      return errorResponse(c, "The speech engine returned an unreadable response.", {
        status: 502,
        type: "api_error",
        code: "backend_error",
      });
    }
    if (!payload || payload.ok === false || typeof payload.pcm !== "string" || !payload.pcm) {
      return errorResponse(c, "The speech engine returned an invalid response.", {
        status: 502,
        type: "api_error",
        code: "backend_error",
      });
    }

    let audio;
    try {
      audio = await encodeAudio({
        pcmBase64: payload.pcm,
        format,
        ffmpegPath: ffmpegBin,
        ffmpegAvailable: hasFfmpeg,
      });
    } catch (error) {
      if (error && error.code === "UNSUPPORTED_FORMAT") {
        return errorResponse(c, error.message, {
          status: 400,
          param: "response_format",
          code: "unsupported_value",
        });
      }
      return errorResponse(c, "Could not encode the audio for this request.", {
        status: 500,
        type: "server_error",
        code: "encoding_failed",
      });
    }

    // Every successful API generation is saved to the key owner's folder
    // before the audio is returned. If the save fails, no audio is sent.
    if (!media || !media.saveGenerated) {
      return errorResponse(c, "Media storage is not available right now.", {
        status: 503,
        type: "server_error",
        code: "storage_unavailable",
      });
    }
    try {
      const pcmBytes = Buffer.from(String(payload.pcm || ""), "base64");
      const durationSec = pcmBytes.length / 4 / 24000;
      await media.saveGenerated({
        userId: key.user_id,
        buffer: audio.buffer,
        format,
        durationSec,
        voice,
        text: body.input,
        speed,
        source: "api",
      });
    } catch (error) {
      if (error && error.code === "STORAGE_LIMIT_REACHED") {
        return errorResponse(
          c,
          "Storage limit reached. Delete some media in your account at https://phonon-voice.vercel.app/account (or in History on the voice page) to free space.",
          { status: 413, type: "invalid_request_error", code: "storage_limit_reached" },
        );
      }
      if (error && error.code === "STORAGE_NOT_CONFIGURED") {
        return errorResponse(c, "Media storage is not available right now. Try again later.", {
          status: 503,
          type: "server_error",
          code: "storage_unavailable",
        });
      }
      return errorResponse(c, "Could not save the audio to permanent storage. Try again in a moment.", {
        status: 502,
        type: "server_error",
        code: "storage_error",
      });
    }

    // Usage counters update only after audio was produced and saved.
    try {
      keyStore.recordUsage(key.id, body.input.length, now());
    } catch {
      // Usage bookkeeping must never drop a finished audio response.
    }

    c.header("cache-control", "no-store");
    c.header("content-length", String(audio.buffer.length));
    c.header("x-phonon-voice", voice);
    c.header("x-phonon-format", format);
    return c.body(audio.buffer, 200, { "content-type": audio.contentType });
  });

  app.all("*", (c) =>
    errorResponse(
      c,
      `Unrecognized request URL (${c.req.method}: /v1${c.req.path === "/" ? "" : c.req.path}).`,
      { status: 404, code: "not_found" },
    ),
  );

  app.onError((err, c) => {
    console.error("[phonon-auth] v1 error:", err?.message || "unknown");
    return errorResponse(c, "The server had an error while processing your request. Try again.", {
      status: 500,
      type: "server_error",
      code: "internal_error",
    });
  });

  return app;
}
