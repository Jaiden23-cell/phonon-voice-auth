import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildUserFolder, createMediaService } from "../server/media.js";
import {
  createTestContext,
  startMockTurnstile,
  startMockVoiceBackend,
  signupUser,
  createApiKeyViaApi,
  pcmBase64FromFloats,
  TEST_PCM_FLOATS,
} from "./helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function speakRequest(body, cookie) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = account.cookie;
  return {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  };
}

async function setup(env = {}, options = {}) {
  const mockTurnstile = await startMockTurnstile();
  const backend = await startMockVoiceBackend();
  const ctx = await createTestContext({
    mockTurnstile,
    env: {
      VOICE_BACKEND_URL: backend.url,
      ...env,
    },
    ...options,
  });
  return {
    ctx,
    backend,
    mockTurnstile,
    s3: ctx.s3,
    close: async () => {
      ctx.close();
      await mockTurnstile.close();
      await backend.close();
    },
  };
}


test("media folder naming uses GitHub login, email fallback and safe characters", () => {
  assert.equal(buildUserFolder({ githubLogin: "Jaiden23-cell" }, "user-123"), "jaiden23-cell");
  assert.equal(buildUserFolder({ githubLogin: "  My.User/Name!! " }, "user-123"), "my-user-name");
  assert.equal(
    buildUserFolder({ email: "Kon.With+tag@example.com" }, "abcdef1234567890"),
    "kon-with-tag-abcdef12",
  );
  assert.equal(buildUserFolder({}, "abcdef1234567890"), "user-abcdef12");
  assert.equal(buildUserFolder({ email: "a/b..c@example.com" }, "user-1"), "a-b-c-user-1");
  // Never raw: no slash, uppercase, spaces or special characters survive.
  for (const value of ["../secret", "A B", "x/y", "Üser"]) {
    const folder = buildUserFolder({ githubLogin: value }, "id");
    assert.match(folder, /^[a-z0-9_-]+$/);
  }
});

test("media API requires sign-in and same-origin requests", async () => {
  const s = await setup();
  try {
    for (const pathname of ["/api/media", "/api/media/usage"]) {
      const res = await s.ctx.app.request(pathname);
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.error.code, "unauthorized");
    }
    const del = await s.ctx.app.request("/api/media/some-id", { method: "DELETE" });
    assert.equal(del.status, 401);

    const account = await signupUser(s.ctx.app, { email: "sameorigin@example.com" });
    const cross = await s.ctx.app.request("/api/media", {
      headers: { cookie: account.cookie, "sec-fetch-site": "cross-site" },
    });
    assert.equal(cross.status, 403);
  } finally {
    await s.close();
  }
});

test("signed-out /api/speak is not saved, signed-in /api/speak saves one clip", async () => {
  const s = await setup();
  try {
    // Signed-out demo: same reply shape, no media object and no stored row.
    const demo = await s.ctx.app.request(
      "/api/speak",
      speakRequest({ text: "Hello.", voice: "Delia", speed: 1 }),
    );
    assert.equal(demo.status, 200);
    const demoBody = await demo.json();
    assert.equal(demoBody.ok, true);
    assert.equal(typeof demoBody.pcm, "string");
    assert.equal(demoBody.media, undefined);
    assert.equal(s.ctx.db.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
    assert.equal(s.s3.objects.size, 0);

    const account = await signupUser(s.ctx.app, { email: "speaker@example.com" });
    const res = await s.ctx.app.request(
      "/api/speak",
      speakRequest({ text: "Saved line.", voice: "Delia", speed: 1 }, account.cookie),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.pcm, "string");
    assert.ok(body.media);
    assert.match(body.media.id, /^m_[a-f0-9]+$/);
    assert.equal(body.media.format, "mp3");
    assert.ok(body.media.bytes > 0);
    assert.equal(body.media.storageUsedBytes, body.media.bytes);
    assert.equal(body.media.quotaBytes, 209715200);
    assert.equal(typeof body.media.createdAt, "number");

    const row = s.ctx.db.prepare("SELECT * FROM media WHERE id = ?").get(body.media.id);
    assert.equal(row.user_id, account.user.id);
    assert.equal(row.source, "web");
    assert.equal(row.voice, "Delia");
    assert.equal(row.text, "Saved line.");
    assert.equal(row.bytes, body.media.bytes);
    assert.match(row.object_key, /^users\/speaker-[a-z0-9]{8}\/\d{4}\/\d{2}\/m_[a-f0-9]+\.mp3$/);
    assert.equal(s.s3.objects.size, 1);
    assert.equal(s.s3.objects.get(row.object_key).length, body.media.bytes);

    // List only own clips, metadata only (never the object key).
    const listRes = await s.ctx.app.request("/api/media", {
      headers: { cookie: account.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].id, body.media.id);
    assert.equal(list.items[0].playbackUrl, `/api/media/${body.media.id}`);
    assert.equal(list.items[0].downloadUrl, `/api/media/${body.media.id}?download=1`);
    assert.equal(list.items[0].objectKey, undefined);
    assert.equal(list.items[0].object_key, undefined);

    const usageRes = await s.ctx.app.request("/api/media/usage", {
      headers: { cookie: account.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(usageRes.status, 200);
    const usage = await usageRes.json();
    assert.equal(usage.usedBytes, body.media.bytes);
    assert.equal(usage.quotaBytes, 209715200);
    assert.equal(usage.clipCount, 1);
    assert.equal(usage.isAdmin, false);

    // Stream, range and download.
    const full = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "audio/mpeg");
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.match(full.headers.get("content-disposition"), /^inline; filename="phonon-delia-.*\.mp3"$/);
    const fullBytes = Buffer.from(await full.arrayBuffer());
    assert.deepEqual(fullBytes, s.s3.objects.get(row.object_key));

    const part = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      headers: { cookie: account.cookie, range: "bytes=0-3" },
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 0-3/${row.bytes}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), fullBytes.subarray(0, 4));

    const badRange = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      headers: { cookie: account.cookie, range: `bytes=${row.bytes + 10}-` },
    });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers.get("content-range"), `bytes */${row.bytes}`);

    const download = await s.ctx.app.request(`/api/media/${body.media.id}?download=1`, {
      headers: { cookie: account.cookie },
    });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition"), /^attachment; filename="phonon-delia-.*\.mp3"$/);
    await download.arrayBuffer();

    // Another user can neither see nor delete the clip.
    const other = await signupUser(s.ctx.app, { email: "other@example.com" });
    const otherList = await (
      await s.ctx.app.request("/api/media", { headers: { cookie: other.cookie } })
    ).json();
    assert.equal(otherList.items.length, 0);
    const otherGet = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      headers: { cookie: other.cookie },
    });
    assert.equal(otherGet.status, 404);
    const otherDelete = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      method: "DELETE",
      headers: { cookie: other.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(otherDelete.status, 404);
    assert.ok(s.s3.objects.has(row.object_key), "foreign delete must not remove the object");

    // Owner delete removes both the S3 object and the row and frees the quota.
    const deleted = await s.ctx.app.request(`/api/media/${body.media.id}`, {
      method: "DELETE",
      headers: { cookie: account.cookie, origin: "http://localhost:8091" },
    });
    assert.equal(deleted.status, 200);
    const deletedBody = await deleted.json();
    assert.equal(deletedBody.ok, true);
    assert.equal(deletedBody.usage.usedBytes, 0);
    assert.equal(deletedBody.usage.clipCount, 0);
    assert.equal(s.s3.objects.has(row.object_key), false);
    assert.equal(s.ctx.db.prepare("SELECT COUNT(*) AS n FROM media WHERE id = ?").get(body.media.id).n, 0);
  } finally {
    await s.close();
  }
});

test("API-key generation saves exact response bytes and uses the GitHub folder", async () => {
  const s = await setup();
  try {
    const account = await signupUser(s.ctx.app, { email: "gh@example.com" });
    s.ctx.db
      .prepare('UPDATE "user" SET githubLogin = ? WHERE id = ?')
      .run("Jaiden23-cell", account.user.id);
    const created = await createApiKeyViaApi(s.ctx.app, account.cookie, "Media test");

    for (const [format, mime] of [
      ["wav", "audio/wav"],
      ["mp3", "audio/mpeg"],
    ]) {
      const res = await s.ctx.app.request("/v1/audio/speech", {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "phonon-31m", input: `Saved ${format}`, response_format: format }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), mime);
      const audio = Buffer.from(await res.arrayBuffer());
      const row = s.ctx.db
        .prepare("SELECT * FROM media WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
        .get(account.user.id);
      assert.equal(row.format, format);
      assert.equal(row.source, "api");
      assert.equal(row.bytes, audio.length);
      assert.equal(row.text, `Saved ${format}`);
      assert.match(row.object_key, /^users\/jaiden23-cell\/\d{4}\/\d{2}\/m_[a-f0-9]+\.(wav|mp3)$/);
      assert.deepEqual(s.s3.objects.get(row.object_key), audio);
    }

    const list = await (
      await s.ctx.app.request("/api/media", {
        headers: { cookie: account.cookie, origin: "http://localhost:8091" },
      })
    ).json();
    assert.equal(list.items.length, 2);
    assert.ok(list.items.every((item) => item.source === "api"));
  } finally {
    await s.close();
  }
});

test("quotas: user and admin limits, exact byte accounting, 413 before audio", async () => {
  const s = await setup({
    USER_STORAGE_QUOTA_BYTES: "100",
    ADMIN_STORAGE_QUOTA_BYTES: "300",
    ADMIN_EMAILS: "admin@example.com",
  });
  try {
    const user = await signupUser(s.ctx.app, { email: "regular@example.com" });
    const admin = await signupUser(s.ctx.app, { email: "admin@example.com" });
    const service = createMediaService({
      db: s.ctx.db,
      env: s.ctx.env,
      s3Client: s.s3,
      s3Bucket: "test-bucket",
    });

    assert.equal(service.usageFor(user.user.id).quotaBytes, 100);
    assert.equal(service.usageFor(user.user.id).isAdmin, false);
    assert.equal(service.usageFor(admin.user.id).quotaBytes, 300);
    assert.equal(service.usageFor(admin.user.id).isAdmin, true);

    const a = await service.saveGenerated({
      userId: user.user.id,
      buffer: Buffer.alloc(60, 1),
      format: "mp3",
      text: "first",
      source: "web",
    });
    assert.equal(a.bytes, 60);
    assert.equal(a.storageUsedBytes, 60);
    assert.equal(service.usedBytes(user.user.id), 60);

    // Would exceed the 100-byte limit: reject and leave accounting untouched.
    await assert.rejects(
      () =>
        service.saveGenerated({
          userId: user.user.id,
          buffer: Buffer.alloc(41, 2),
          format: "mp3",
          text: "over",
          source: "web",
        }),
      (error) => error.code === "STORAGE_LIMIT_REACHED" && error.status === 413,
    );
    assert.equal(service.usedBytes(user.user.id), 60);
    assert.equal(service.clipCount(user.user.id), 1);
    assert.equal(s.s3.requests.filter((r) => r.name === "PutObjectCommand").length, 1);

    // Exact fit is allowed.
    const exact = await service.saveGenerated({
      userId: user.user.id,
      buffer: Buffer.alloc(60, 1),
      format: "mp3",
      text: "first",
      source: "web",
    });
    assert.equal(exact.bytes, 60);
    assert.equal(exact.storageUsedBytes, 120);
    assert.equal(service.usedBytes(user.user.id), 120);
    assert.equal(service.clipCount(user.user.id), 2);
    // Exact fit is allowed.
    const exact = await service.saveGenerated({
      userId: user.user.id,
      buffer: Buffer.alloc(40, 3),
      format: "mp3",
      text: "exact",
      source: "web",
    });
    assert.equal(exact.storageUsedBytes, 100);
    assert.equal(service.usageFor(user.user.id).percent, 100);

    // Admin has the larger quota.
    const adminClip = await service.saveGenerated({
      userId: admin.user.id,
      buffer: Buffer.alloc(250, 4),
      format: "mp3",
      text: "admin",
      source: "web",
    });
    assert.equal(adminClip.bytes, 250);
    assert.equal(service.usageFor(admin.user.id).usedBytes, 250);

    // Signed-in /api/speak returns 413 and no audio when the encoded clip
    // would pass the quota.
    const tiny = await setup({ USER_STORAGE_QUOTA_BYTES: "100" });
    try {
      const tinyUser = await signupUser(tiny.ctx.app, { email: "tiny@example.com" });
      const res = await tiny.ctx.app.request(
        "/api/speak",
        speakRequest({ text: "A line that makes a clip.", voice: "Delia", speed: 1 }, tinyUser.cookie),
      );
      assert.equal(res.status, 413);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.pcm, undefined);
      assert.match(body.error, /Storage limit/i);
      assert.equal(tiny.ctx.db.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
      assert.equal(tiny.s3.objects.size, 0);

      // API-key generation returns an OpenAI-style 413 with the quota code.
      const key = await createApiKeyViaApi(tiny.ctx.app, tinyUser.cookie, "Tiny quota");
      const apiRes = await tiny.ctx.app.request("/v1/audio/speech", {
        method: "POST",
        headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "phonon-31m", input: "A line that makes a clip." }),
      });
      assert.equal(apiRes.status, 413);
      const apiBody = await apiRes.json();
      assert.equal(apiBody.error.code, "storage_limit_reached");
      assert.match(apiBody.error.message, /Storage limit/i);
      assert.equal(tiny.s3.objects.size, 0);
    } finally {
      await tiny.close();
    }
  } finally {
    await s.close();
  }
});

test("S3 failure blocks signed-in speak and API audio and leaves no media row", async () => {
  const s = await setup({}, { s3Options: { failPut: true } });
  try {
    const account = await signupUser(s.ctx.app, { email: "s3fail@example.com" });
    const res = await s.ctx.app.request(
      "/api/speak",
      speakRequest({ text: "Will not be saved.", voice: "Delia", speed: 1 }, account.cookie),
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.pcm, undefined);
    assert.match(body.error, /save|storage/i);
    assert.equal(s.ctx.db.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
    assert.equal(s.s3.objects.size, 0);

    const created = await createApiKeyViaApi(s.ctx.app, account.cookie, "S3 fail");
    const apiRes = await s.ctx.app.request("/v1/audio/speech", {
      method: "POST",
      headers: {
        authorization: `Bearer ${created.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "phonon-31m", input: "Will not be saved." }),
    });
    assert.equal(apiRes.status, 404);
    const apiBody = await apiRes.json();
    assert.equal(apiBody.error.code, "storage_error");
    assert.equal(s.ctx.db.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
    assert.ok(s.s3.requests.some((r) => r.name === "PutObjectCommand"));
  } finally {
    await s.close();
  }
});

test("media code never writes audio to the server disk", () => {
  for (const file of ["media.js", "media-api.js"]) {
    const source = fs.readFileSync(path.join(HERE, "..", "server", file), "utf8");
    assert.doesNotMatch(source, /node:fs/);
    assert.doesNotMatch(source, /writeFile|createWriteStream|appendFile/);
    assert.doesNotMatch(source, /tmpdir|os\.tmp/);
  }
});

// Keep the mock PCM helper referenced so a future edit that changes the
// default test clip still explains the expected duration source.
void pcmBase64FromFloats;
void TEST_PCM_FLOATS;
