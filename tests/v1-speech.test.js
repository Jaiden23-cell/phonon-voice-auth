import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeAudio,
  float32Base64ToInt16,
  pcm16ToWav,
  BASE_FORMATS,
} from "../server/audio.js";
import {
  OPENAI_VOICE_MAP,
  resolveVoice,
  loadVoices,
  listVoices,
  DEFAULT_VOICE,
} from "../server/voices.js";
import {
  createTestContext,
  startMockTurnstile,
  startMockVoiceBackend,
  signupUser,
  createApiKeyViaApi,
  pcmBase64FromFloats,
  TEST_PCM_FLOATS,
} from "./helpers.js";

function speechRequest(key, body, extraHeaders = {}) {
  return {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

async function setup(envOverrides = {}, backendOptions = {}) {
  const mockTurnstile = await startMockTurnstile();
  const backend = await startMockVoiceBackend(backendOptions);
  const ctx = await createTestContext({
    mockTurnstile,
    env: {
      VOICE_BACKEND_URL: backend.url,
      ...envOverrides,
    },
  });
  const account = await signupUser(ctx.app, { email: "tts@example.com" });
  const created = await createApiKeyViaApi(ctx.app, account.cookie, "TTS app");
  return {
    mockTurnstile,
    backend,
    ctx,
    cookie: account.cookie,
    user: account.user,
    key: created.key,
    keyId: created.apiKey.id,
    close: async () => {
      ctx.close();
      await mockTurnstile.close();
      await backend.close();
    },
  };
}

test("audio conversion: float32 -> PCM16, WAV header, MP3 encoding", async () => {
  const floats = [0, 0.5, -0.5, 1, -1, 2, -2];
  const int16 = float32Base64ToInt16(pcmBase64FromFloats(floats));
  assert.deepEqual(Array.from(int16), [0, 16384, -16384, 32767, -32768, 32767, -32768]);

  const pcm = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  const wav = pcm16ToWav(pcm);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.subarray(12, 16).toString("ascii"), "fmt ");
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1, "PCM format");
  assert.equal(wav.readUInt16LE(22), 1, "mono");
  assert.equal(wav.readUInt32LE(24), 24000, "24 kHz");
  assert.equal(wav.readUInt32LE(28), 48000, "byte rate");
  assert.equal(wav.readUInt16LE(32), 2, "block align");
  assert.equal(wav.readUInt16LE(34), 16, "16-bit");
  assert.equal(wav.subarray(36, 40).toString("ascii"), "data");
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.readInt16LE(44), 0);
  assert.equal(wav.readInt16LE(46), 16384);

  const { buffer: pcmOut, contentType: pcmType } = await encodeAudio({
    pcmBase64: pcmBase64FromFloats(TEST_PCM_FLOATS),
    format: "pcm",
    ffmpegAvailable: false,
  });
  assert.equal(pcmType, "audio/pcm");
  assert.equal(pcmOut.length, TEST_PCM_FLOATS.length * 2);
  assert.equal(pcmOut.readInt16LE(2), 16384);

  const wavOut = await encodeAudio({
    pcmBase64: pcmBase64FromFloats(TEST_PCM_FLOATS),
    format: "wav",
    ffmpegAvailable: false,
  });
  assert.equal(wavOut.contentType, "audio/wav");
  assert.equal(wavOut.buffer.subarray(0, 4).toString("ascii"), "RIFF");

  // MP3 via pure-JS encoder: starts with a valid MPEG frame sync.
  const mp3Out = await encodeAudio({
    pcmBase64: pcmBase64FromFloats(new Array(24000).fill(0).map((_, i) => Math.sin(i / 10) * 0.4)),
    format: "mp3",
    ffmpegAvailable: false,
  });
  assert.equal(mp3Out.contentType, "audio/mpeg");
  assert.ok(mp3Out.buffer.length > 1000);
  assert.equal(mp3Out.buffer[0], 0xff);
  assert.equal(mp3Out.buffer[1] & 0xe0, 0xe0, "MPEG frame sync bits");

  // Extended formats refuse clearly when ffmpeg is not available.
  await assert.rejects(
    () => encodeAudio({ pcmBase64: pcmBase64FromFloats(TEST_PCM_FLOATS), format: "opus", ffmpegAvailable: false }),
    (err) => err.code === "UNSUPPORTED_FORMAT" && /mp3, wav or pcm/.test(err.message),
  );
});

test("voice mapping: OpenAI names, Phonon names and default", () => {
  const voices = loadVoices();
  assert.equal(voices.length, 37, "voice-info.json must hold the 37 live voices");
  const names = new Set(voices.map((v) => v.name));

  for (const [openaiName, phononName] of Object.entries(OPENAI_VOICE_MAP)) {
    assert.ok(names.has(phononName), `${openaiName} -> ${phononName} must be a real voice`);
    assert.equal(resolveVoice(openaiName), phononName);
    assert.equal(resolveVoice(openaiName.toUpperCase()), phononName);
  }

  const requiredOpenAi = [
    "alloy", "ash", "balloon", "cedar", "coral", "echo",
    "fable", "onyx", "nova", "sage", "shimmer", "verse",
  ];
  for (const name of requiredOpenAi) {
    assert.ok(OPENAI_VOICE_MAP[name], `missing OpenAI voice ${name}`);
  }

  // Direct Phonon voice names, case-insensitive.
  assert.equal(resolveVoice("Zoey"), "Zoey");
  assert.equal(resolveVoice("zoey"), "Zoey");
  assert.equal(resolveVoice("DELIA"), "Delia");
  assert.equal(resolveVoice("Elodie-Rose"), "Elodie-Rose");
  assert.equal(resolveVoice("captain silas blackwater"), "Captain Silas Blackwater");
  assert.equal(resolveVoice("Morwenna of the Deep"), "Morwenna of the Deep");

  // Defaults and unknown names.
  assert.equal(resolveVoice(undefined), DEFAULT_VOICE);
  assert.equal(resolveVoice(""), DEFAULT_VOICE);
  assert.equal(resolveVoice("not-a-voice"), DEFAULT_VOICE);

  const listed = listVoices();
  assert.equal(listed.length, 37);
  assert.ok(listed.some((v) => v.id === "Delia"));
});

test("/v1/audio/speech authenticates keys and rejects missing, bad and revoked keys", async () => {
  const s = await setup();
  try {
    // CORS preflight works without a key.
    const preflight = await s.ctx.app.request("/v1/audio/speech", {
      method: "OPTIONS",
      headers: { origin: "https://app.example", "access-control-request-headers": "authorization,content-type" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
    assert.match(preflight.headers.get("access-control-allow-headers"), /Content-Type/);

    // Missing key.
    const missing = await s.ctx.app.request("/v1/audio/speech", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "phonon-31m", input: "Hello", voice: "nova" }),
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("access-control-allow-origin"), "*");
    const missingBody = await missing.json();
    assert.equal(missingBody.error.type, "invalid_request_error");
    assert.equal(missingBody.error.param, null);
    assert.equal(missingBody.error.code, "invalid_api_key");
    assert.equal(typeof missingBody.error.message, "string");

    // Wrong key.
    const bad = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest("sk-phonon-not-a-real-key", { model: "phonon-31m", input: "Hello" }),
    );
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error.code, "invalid_api_key");

    // Revoked key stops working immediately.
    const revoke = await s.ctx.app.request(`/api/keys/${s.keyId}`, {
      method: "DELETE",
      headers: { cookie: s.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(revoke.status, 200);
    const revoked = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Hello" }),
    );
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).error.code, "invalid_api_key");
    assert.equal(s.backend.requests.length, 0, "revoked keys must never reach the backend");
  } finally {
    await s.close();
  }
});

test("/v1/audio/speech accepts the OpenAI request shape, returns MP3, and updates usage", async () => {
  const s = await setup();
  try {
    // OpenAI SDK default model and OpenAI voice name.
    const res = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, {
        model: "tts-1",
        input: "Hello from Phonon.",
        voice: "nova",
        speed: 1.2,
        response_format: "mp3",
        instructions: "Say it warmly.",
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    const audio = Buffer.from(await res.arrayBuffer());
    assert.ok(audio.length > 1000);
    assert.equal(audio[0], 0xff);
    assert.equal(audio[1] & 0xe0, 0xe0);

    // Backend got mapped voice, text, speed.
    assert.equal(s.backend.requests.length, 1);
    assert.equal(s.backend.requests[0].url, "/api/speak");
    assert.deepEqual(s.backend.requests[0].body, {
      text: "Hello from Phonon.",
      voice: "Juniper",
      speed: 1.2,
    });

    // Defaults: model phonon-31m, voice Delia, speed 1.0, format mp3.
    const res2 = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Default voice" }),
    );
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("content-type"), "audio/mpeg");
    assert.equal(s.backend.requests[1].body.voice, "Delia");
    assert.equal(s.backend.requests[1].body.speed, 1);

    // Other OpenAI/alias model names are accepted.
    for (const model of ["tts-1-hd", "gpt-4o-mini-tts"]) {
      const r = await s.ctx.app.request(
        "/v1/audio/speech",
        speechRequest(s.key, { model, input: `Model ${model}` }),
      );
      assert.equal(r.status, 200, `model ${model} accepted`);
    }

    // Direct Phonon voice name, case-insensitive.
    const res3 = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Zoey speaks.", voice: "zoey" }),
    );
    assert.equal(res3.status, 200);
    assert.equal(s.backend.requests[4].body.voice, "Zoey");

    // WAV request.
    const wav = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Wav please", response_format: "wav" }),
    );
    assert.equal(wav.status, 200);
    assert.equal(wav.headers.get("content-type"), "audio/wav");
    const wavBuf = Buffer.from(await wav.arrayBuffer());
    assert.equal(wavBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(wavBuf.subarray(8, 12).toString("ascii"), "WAVE");
    assert.equal(wavBuf.length, 44 + TEST_PCM_FLOATS.length * 2);

    // PCM request: raw signed 16-bit little-endian, 24 kHz mono.
    const pcm = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Pcm please", response_format: "pcm" }),
    );
    assert.equal(pcm.status, 200);
    assert.equal(pcm.headers.get("content-type"), "audio/pcm");
    const pcmBuf = Buffer.from(await pcm.arrayBuffer());
    assert.equal(pcmBuf.length, TEST_PCM_FLOATS.length * 2);
    assert.equal(pcmBuf.readInt16LE(2), 16384);

    // Usage counters: 7 successful calls so far.
    const list = await (await s.ctx.app.request("/api/keys", { headers: { cookie: s.cookie } })).json();
    const meta = list.keys.find((k) => k.id === s.keyId);
    assert.equal(meta.requestCount, 7);
    const expectedChars =
      "Hello from Phonon.".length +
      "Default voice".length +
      "Model tts-1-hd".length +
      "Model gpt-4o-mini-tts".length +
      "Zoey speaks.".length +
      "Wav please".length +
      "Pcm please".length;
    assert.equal(meta.characterCount, expectedChars);
    assert.equal(typeof meta.lastUsedAt, "number");
    assert.ok(meta.lastUsedAt > 0);
  } finally {
    await s.close();
  }
});

test("/v1/audio/speech validates input and returns OpenAI-shaped errors", async () => {
  const s = await setup();
  try {
    const cases = [
      { body: { model: "phonon-31m" }, param: "input", code: "missing_required_parameter" },
      { body: { model: "phonon-31m", input: "" }, param: "input", code: "invalid_value" },
      { body: { model: "phonon-31m", input: "   " }, param: "input", code: "invalid_value" },
      { body: { model: "phonon-31m", input: 123 }, param: "input", code: "invalid_type" },
      { body: { model: "phonon-31m", input: "x".repeat(1601) }, param: "input", code: "invalid_value" },
      { body: { model: 5, input: "Hi" }, param: "model", code: "invalid_type" },
      { body: { model: "phonon-31m", input: "Hi", voice: 5 }, param: "voice", code: "invalid_type" },
      { body: { model: "phonon-31m", input: "Hi", speed: 3 }, param: "speed", code: "invalid_value" },
      { body: { model: "phonon-31m", input: "Hi", speed: 0.2 }, param: "speed", code: "invalid_value" },
      { body: { model: "phonon-31m", input: "Hi", speed: "fast" }, param: "speed", code: "invalid_type" },
      { body: { model: "phonon-31m", input: "Hi", response_format: "m4a" }, param: "response_format", code: "invalid_value" },
      { body: { model: "phonon-31m", input: "Hi", response_format: 5 }, param: "response_format", code: "invalid_type" },
      { body: { model: "phonon-31m", input: "Hi", response_format: "opus" }, param: "response_format", code: "unsupported_value" },
    ];

    for (const testCase of cases) {
      const res = await s.ctx.app.request("/v1/audio/speech", speechRequest(s.key, testCase.body));
      assert.equal(res.status, 400, JSON.stringify(testCase.body).slice(0, 60));
      const json = await res.json();
      assert.ok(json.error && typeof json.error.message === "string");
      assert.equal(json.error.type, "invalid_request_error");
      assert.equal(json.error.param, testCase.param);
      assert.equal(json.error.code, testCase.code);
    }

    // 1600 characters is the allowed maximum.
    const max = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "a".repeat(1600) }),
    );
    assert.equal(max.status, 200);

    // Broken JSON.
    const badJson = await s.ctx.app.request("/v1/audio/speech", speechRequest(s.key, "{not json"));
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.error.type, "invalid_request_error");
    assert.equal(badJsonBody.error.code, "invalid_json");

    // Non-object JSON.
    const arrayBody = await s.ctx.app.request("/v1/audio/speech", speechRequest(s.key, "[]"));
    assert.equal(arrayBody.status, 400);

    // Unknown /v1 route returns OpenAI error JSON.
    const unknown = await s.ctx.app.request("/v1/nope", {
      headers: { authorization: `Bearer ${s.key}` },
    });
    assert.equal(unknown.status, 404);
    const unknownBody = await unknown.json();
    assert.equal(unknownBody.error.code, "not_found");
    assert.equal(unknownBody.error.param, null);

    // Only the valid 1600-char call reached the backend.
    assert.equal(s.backend.requests.length, 1);
  } finally {
    await s.close();
  }
});

test("backend failures return 502 OpenAI errors without leaking backend URLs", async () => {
  const failing = await startMockVoiceBackend({ failStatus: 500 });
  const mockTurnstile = await startMockTurnstile();
  const ctx = await createTestContext({
    mockTurnstile,
    env: { VOICE_BACKEND_URL: failing.url },
  });
  try {
    const account = await signupUser(ctx.app, { email: "fail@example.com" });
    const { key } = await createApiKeyViaApi(ctx.app, account.cookie, "Failing");

    const res = await ctx.app.request(
      "/v1/audio/speech",
      speechRequest(key, { model: "phonon-31m", input: "Hello" }),
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.type, "api_error");
    assert.equal(body.error.code, "backend_error");
    assert.equal(body.error.param, null);
    const text = JSON.stringify(body);
    assert.ok(!text.includes("127.0.0.1"), "must not leak backend host");
    assert.ok(!text.includes(failing.url), "must not leak backend URL");
    assert.ok(!text.includes("zrok"));

    // Usage is not counted for failed calls.
    const list = await (await ctx.app.request("/api/keys", { headers: { cookie: account.cookie } })).json();
    assert.equal(list.keys[0].requestCount, 0);
    assert.equal(list.keys[0].characterCount, 0);
    assert.equal(list.keys[0].lastUsedAt, null);

    // Unreachable backend.
    await failing.close();
    const down = await ctx.app.request(
      "/v1/audio/speech",
      speechRequest(key, { model: "phonon-31m", input: "Hello" }),
    );
    assert.equal(down.status, 502);
    const downBody = await down.json();
    assert.equal(downBody.error.code, "backend_unavailable");
    assert.ok(!JSON.stringify(downBody).includes("127.0.0.1"));
  } finally {
    ctx.close();
    await mockTurnstile.close();
  }
});

test("per-key rate limit returns OpenAI-style 429 with Retry-After", async () => {
  const s = await setup({ API_KEY_RATE_LIMIT: "2", API_KEY_RATE_WINDOW_MS: "60000" });
  try {
    const ok1 = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "One" }),
    );
    assert.equal(ok1.status, 200);
    const ok2 = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Two" }),
    );
    assert.equal(ok2.status, 200);

    const limited = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(s.key, { model: "phonon-31m", input: "Three" }),
    );
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get("content-type"), /^application\/json/);
    assert.equal(limited.headers.get("access-control-allow-origin"), "*");
    const retryAfter = Number(limited.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
    const body = await limited.json();
    assert.equal(body.error.type, "requests");
    assert.equal(body.error.code, "rate_limit_exceeded");
    assert.equal(body.error.param, null);
    assert.match(body.error.message, /Rate limit reached/);
    assert.equal(s.backend.requests.length, 2, "limited request must not reach the backend");

    // Rate limit is per key: a second key still works.
    const second = await createApiKeyViaApi(s.ctx.app, s.cookie, "Second key");
    const otherKey = await s.ctx.app.request(
      "/v1/audio/speech",
      speechRequest(second.key, { model: "phonon-31m", input: "Other key" }),
    );
    assert.equal(otherKey.status, 200);

    // Usage counters only count successful calls for the first key.
    const list = await (await s.ctx.app.request("/api/keys", { headers: { cookie: s.cookie } })).json();
    const first = list.keys.find((k) => k.id === s.keyId);
    assert.equal(first.requestCount, 2);
    assert.equal(first.characterCount, 6);
  } finally {
    await s.close();
  }
});

test("/v1/models and /v1/voices are OpenAI-friendly and require a key", async () => {
  const s = await setup();
  try {
    const noKey = await s.ctx.app.request("/v1/models");
    assert.equal(noKey.status, 401);

    const modelsRes = await s.ctx.app.request("/v1/models", {
      headers: { authorization: `Bearer ${s.key}` },
    });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get("access-control-allow-origin"), "*");
    const models = await modelsRes.json();
    assert.equal(models.object, "list");
    const ids = models.data.map((m) => m.id);
    assert.ok(ids.includes("phonon-31m"));
    assert.ok(ids.includes("tts-1"));
    assert.ok(ids.includes("tts-1-hd"));
    assert.ok(ids.includes("gpt-4o-mini-tts"));
    for (const model of models.data) {
      assert.equal(model.object, "model");
      assert.equal(typeof model.created, "number");
    }

    const voicesRes = await s.ctx.app.request("/v1/voices", {
      headers: { authorization: `Bearer ${s.key}` },
    });
    assert.equal(voicesRes.status, 200);
    const voices = await voicesRes.json();
    assert.equal(voices.object, "list");
    assert.equal(voices.default_voice, "Delia");
    assert.equal(voices.data.length, 37);
    assert.ok(voices.data.some((v) => v.id === "Delia" && v.object === "voice"));
    assert.ok(voices.data.some((v) => v.id === "Zoey"));
    assert.equal(voices.openai_voices.nova, "Juniper");

    // No usage counted by metadata routes.
    const list = await (await s.ctx.app.request("/api/keys", { headers: { cookie: s.cookie } })).json();
    assert.equal(list.keys[0].requestCount, 0);
  } finally {
    await s.close();
  }
})
