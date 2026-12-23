// Voice page speech endpoint: POST /api/speak.
//
// Signed-out visitors keep the public demo: the Rust voice server reply is
// returned unchanged and nothing is stored. Signed-in visitors get the same
// reply plus a `media` object, and the clip is saved to S3 before the reply is
// sent. If storage fails or the quota is full, no audio is returned.

import { encodeAudio } from "./audio.js";

function speakFail(c, status, message, code = null) {
  return c.json({ ok: false, error: message, code }, status, { "cache-control": "no-store" });
}

export function createSpeakHandler({
  auth,
  media,
  env,
  fetchImpl = fetch,
  ffmpegPath,
}) {
  const backendUrl = String(env.VOICE_BACKEND_URL || "http://127.0.0.1:8082").replace(/\/+$/, "");
  const timeoutMs = Number(env.VOICE_TIMEOUT_MS) || 120000;
  const ffmpegBin = ffmpegPath || env.FFMPEG_PATH || "ffmpeg";

  return async function handleSpeak(c) {
    let body;
    try {
      body = await c.req.raw.json();
    } catch {
      return speakFail(c, 400, "Send a JSON body.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return speakFail(c, 400, "Send a JSON object.");
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return speakFail(c, 400, "Type a line first.");
    if (text.length > 1600) return speakFail(c, 400, "The line can be at most 1600 characters.");

    const voice =
      typeof body.voice === "string" && body.voice.trim() ? body.voice.trim() : "Delia";
    let speed = 1;
    if (body.speed !== undefined && body.speed !== null) {
      speed = Number(body.speed);
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) {
        return speakFail(c, 400, "Speed must be between 0.5 and 2.0.");
      }
    }

    let session = null;
    try {
      session = await auth.api.getSession({ headers: c.req.raw.headers });
    } catch {
      session = null;
    }
    const signedIn = Boolean(session && session.user && session.user.id);

    // Fail before calling the voice engine when storage is unavailable or the
    // account is already at its quota. The exact size is checked again below.
    if (signedIn) {
      try {
        media.precheck(session.user.id);
      } catch (error) {
        if (error && error.code === "STORAGE_LIMIT_REACHED") {
          return speakFail(
            c,
            413,
            "Storage limit reached. Delete some clips in History on the voice page to free space.",
            "storage_limit_reached",
          );
        }
        if (error && error.code === "STORAGE_NOT_CONFIGURED") {
          return speakFail(c, 503, "Media storage is not available right now. Try again later.", "storage_unavailable");
        }
        return speakFail(c, 502, "Media storage is not available right now. Try again later.", "storage_error");
      }
    }

    let upstream;
    try {
      upstream = await fetchImpl(`${backendUrl}/api/speak`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ text, voice, speed }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return speakFail(c, 502, "The voice service is not reachable right now. Try again in a moment.", "backend_unavailable");
    }

    let payload = null;
    try {
      payload = await upstream.json();
    } catch {
      payload = null;
    }

    if (!upstream.ok) {
      const message =
        (payload && typeof payload.error === "string" && payload.error) ||
        "The voice engine could not make audio for this line.";
      return speakFail(c, upstream.status >= 400 ? upstream.status : 502, message, "backend_error");
    }
    if (!payload || payload.ok === false || typeof payload.pcm !== "string" || !payload.pcm) {
      return speakFail(c, 502, "The voice service sent an unreadable reply. Try again.", "backend_error");
    }

    // Public demo: signed-out visitors get the reply unchanged, nothing saved.
    if (!signedIn) {
      return c.json(payload, 200, { "cache-control": "no-store" });
    }

    // Save the signed-in clip as MP3 before returning any audio. The response
    // still carries the original PCM so the page can play and highlight words.
    let stored;
    try {
      const pcmBytes = Buffer.from(payload.pcm, "base64");
      const durationSec = pcmBytes.length / 4 / 24000;
      const encoded = await encodeAudio({
        pcmBase64: payload.pcm,
        format: "mp3",
        ffmpegPath: ffmpegBin,
        ffmpegAvailable: false,
      });
      stored = await media.saveGenerated({
        userId: session.user.id,
        buffer: encoded.buffer,
        format: "mp3",
        durationSec,
        voice: payload.voice || voice,
        text,
        speed: payload.speed ?? speed,
        source: "web",
      });
    } catch (error) {
      if (error && error.code === "STORAGE_LIMIT_REACHED") {
        return speakFail(
          c,
          413,
          "Storage limit reached. Delete some clips in History on the voice page to free space.",
          "storage_limit_reached",
        );
      }
      if (error && error.code === "STORAGE_NOT_CONFIGURED") {
        return speakFail(c, 503, "Media storage is not available right now. Try again later.", "storage_unavailable");
      }
      return speakFail(c, 502, "Could not save the audio to permanent storage. Try again in a moment.", "storage_error");
    }

    return c.json(
      {
        ...payload,
        media: {
          id: stored.id,
          bytes: stored.bytes,
          format: stored.format,
          createdAt: stored.created_at,
          storageUsedBytes: stored.storageUsedBytes,
          quotaBytes: stored.quotaBytes,
        },
      },
      200,
      { "cache-control": "no-store" },
    );
  };
}
