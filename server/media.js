// Permanent media storage on S3-compatible object storage.
//
// Audio stays in memory. This module never writes media to the server disk.
// Objects are private: the bucket is never made public and clients only get
// owner-checked /api/media/:id URLs, never raw object keys or signed URLs.

import { randomUUID } from "node:crypto";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

export const DEFAULT_USER_STORAGE_QUOTA_BYTES = 209715200; // 200 MB
export const DEFAULT_ADMIN_STORAGE_QUOTA_BYTES = 2147483648; // 2 GB

export const MEDIA_MIME = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pcm: "audio/pcm",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
};

export const MEDIA_EXTENSIONS = {
  mp3: "mp3",
  wav: "wav",
  pcm: "pcm",
  ogg: "ogg",
  opus: "opus",
  flac: "flac",
  aac: "aac",
};

const FOLDER_MAX = 64;

export class MediaError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = "MediaError";
    this.code = code;
    this.status = status;
  }
}

// Keeps folder names to safe characters. Never use raw user input in an S3 key.
export function sanitizeFolderPart(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, FOLDER_MAX);
}

// Picks the user folder name. GitHub login when present, otherwise a stable
// email-local-part + user-id fallback. The result is always safe for a key.
export function buildUserFolder(user, userId) {
  const login = sanitizeFolderPart(user && (user.githubLogin || user.github_login));
  if (login) return login;

  const email = String((user && user.email) || "");
  const local = sanitizeFolderPart(email.includes("@") ? email.split("@")[0] : email);
  const idPart = sanitizeFolderPart(userId).slice(0, 8);
  if (local) {
    const joined = idPart ? `${local}-${idPart}` : local;
    return sanitizeFolderPart(joined).slice(0, FOLDER_MAX) || "user";
  }
  return idPart ? `user-${idPart}` : "user";
}

function asList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

export function isAdminUser(user, env = {}) {
  if (!user) return false;
  const email = String(user.email || "").trim().toLowerCase();
  const login = String(user.githubLogin || user.github_login || "").trim().toLowerCase();
  if (email && asList(env.ADMIN_EMAILS).includes(email)) return true;
  if (login && asList(env.ADMIN_GITHUB_USERS).includes(login)) return true;
  if (String(user.role || "").trim().toLowerCase() === "admin") return true;
  if (user.is_admin === 1 || user.is_admin === true || user.isAdmin === true) return true;
  return false;
}

export function quotaForUser(user, env = {}) {
  const admin = isAdminUser(user, env);
  const fallback = admin ? DEFAULT_ADMIN_STORAGE_QUOTA_BYTES : DEFAULT_USER_STORAGE_QUOTA_BYTES;
  const raw = admin ? env.ADMIN_STORAGE_QUOTA_BYTES : env.USER_STORAGE_QUOTA_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function buildS3Client(env = {}) {
  const accessKeyId = env.S3_ACCESS_KEY_ID || "";
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY || "";
  if (!accessKeyId || !secretAccessKey) return null;
  const config = {
    region: env.S3_REGION || "auto",
    forcePathStyle: env.S3_FORCE_PATH_STYLE !== false,
    credentials: { accessKeyId, secretAccessKey },
  };
  if (env.S3_ENDPOINT) config.endpoint = env.S3_ENDPOINT;
  return new S3Client(config);
}

function normalizeFormat(format) {
  const clean = String(format || "mp3")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return clean.slice(0, 8) || "mp3";
}

function isNotFoundError(error) {
  if (!error) return false;
  if (error.name === "NoSuchKey" || error.name === "NotFound" || error.code === "NoSuchKey") return true;
  const status = error.$metadata && error.$metadata.httpStatusCode;
  if (status === 404) return true;
  const message = String(error.message || "");
  return /NoSuchKey|not found|does not exist/i.test(message);
}

function parseCursor(cursor) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (
      parsed &&
      Number.isFinite(Number(parsed.c)) &&
      typeof parsed.i === "string" &&
      parsed.i
    ) {
      return { createdAt: Number(parsed.c), id: parsed.i };
    }
  } catch {}
  throw new MediaError("INVALID_CURSOR", "The history cursor is not valid.", 400);
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ c: row.created_at, i: row.id })).toString("base64url");
}

// Converts an AWS SDK v3 streaming Body into a Buffer. Audio clips are small,
// so buffering in memory keeps range handling simple and avoids disk writes.
export async function bodyToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  if (typeof body.transformToByteArray === "function") {
    return Buffer.from(await body.transformToByteArray());
  }
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Unsupported S3 response body.");
}

export function createMediaService({
  db,
  env = {},
  s3Client,
  s3Bucket,
  now = () => Date.now(),
} = {}) {
  if (!db) throw new Error("createMediaService requires a database.");

  const bucket = s3Bucket || env.S3_BUCKET || "";
  const client = s3Client === undefined ? buildS3Client(env) : s3Client;

  const selectUser = db.prepare('SELECT * FROM "user" WHERE id = ?');
  const selectUsed = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS used FROM media WHERE user_id = ?");
  const selectCount = db.prepare("SELECT COUNT(*) AS n FROM media WHERE user_id = ?");
  const selectOwned = db.prepare("SELECT * FROM media WHERE id = ? AND user_id = ?");
  const insertMedia = db.prepare(`
    INSERT INTO media
      (id, user_id, object_key, format, bytes, duration_sec, voice, text, speed, source, created_at)
    VALUES
      (@id, @user_id, @object_key, @format, @bytes, @duration_sec, @voice, @text, @speed, @source, @created_at)
  `);
  const deleteRow = db.prepare("DELETE FROM media WHERE id = ? AND user_id = ?");

  function getUser(userId) {
    if (!userId) return null;
    return selectUser.get(String(userId)) || null;
  }

  function ensureStorage() {
    if (!client || !bucket) {
      throw new MediaError(
        "STORAGE_NOT_CONFIGURED",
        "Media storage is not available right now. Try again later.",
        503,
      );
    }
  }

  function usedBytes(userId) {
    const row = selectUsed.get(String(userId));
    return Number(row && row.used ? row.used : 0);
  }

  function clipCount(userId) {
    const row = selectCount.get(String(userId));
    return Number(row && row.n ? row.n : 0);
  }

  function folderForUser(userId) {
    const user = getUser(userId);
    return buildUserFolder(user, userId);
  }

  function isAdmin(userId) {
    return isAdminUser(getUser(userId), env);
  }

  function quotaFor(userId) {
    return quotaForUser(getUser(userId), env);
  }

  // Synchronous pre-flight check before calling the voice engine. The exact
  // encoded size is checked again in saveGenerated().
  function precheck(userId) {
    ensureStorage();
    const user = getUser(userId);
    if (!user) {
      throw new MediaError("STORAGE_ERROR", "Could not find the account for media storage.", 502);
    }
    const quota = quotaForUser(user, env);
    const used = usedBytes(userId);
    if (used >= quota) {
      throw new MediaError(
        "STORAGE_LIMIT_REACHED",
        "Storage limit reached. Delete some clips in History to free space.",
        413,
      );
    }
    return { usedBytes: used, quotaBytes: quota };
  }

  async function saveGenerated({
    userId,
    buffer,
    format = "mp3",
    durationSec = null,
    voice = null,
    text = null,
    speed = null,
    source = "web",
  }) {
    ensureStorage();
    const user = getUser(userId);
    if (!user) {
      throw new MediaError("STORAGE_ERROR", "Could not find the account for media storage.", 502);
    }
    if (!buffer || !(Buffer.isBuffer(buffer) || buffer instanceof Uint8Array)) {
      throw new MediaError("STORAGE_ERROR", "The audio data is not valid.", 500);
    }
    const data = Buffer.from(buffer);
    if (!data.length) {
      throw new MediaError("STORAGE_ERROR", "The audio clip is empty.", 500);
    }

    const quota = quotaForUser(user, env);
    const used = usedBytes(userId);
    if (used + data.length > quota) {
      throw new MediaError(
        "STORAGE_LIMIT_REACHED",
        "Storage limit reached. Delete some clips in History to free space.",
        413,
      );
    }

    const ext = normalizeFormat(format);
    const folder = buildUserFolder(user, userId);
    const when = new Date(Number(now()));
    const year = String(when.getUTCFullYear());
    const month = String(when.getUTCMonth() + 1).padStart(2, "0");
    const id = `m_${randomUUID().replace(/-/g, "")}`;
    const objectKey = `users/${folder}/${year}/${month}/${id}.${ext}`;
    const createdAt = when.getTime();
    const contentType = MEDIA_MIME[ext] || "application/octet-stream";

    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          Body: data,
          ContentType: contentType,
          ContentLength: data.length,
          CacheControl: "private, max-age=3600",
        }),
      );
    } catch {
      throw new MediaError(
        "STORAGE_ERROR",
        "Could not save the audio to permanent storage. Try again in a moment.",
        502,
      );
    }

    const row = {
      id,
      user_id: String(userId),
      object_key: objectKey,
      format: ext,
      bytes: data.length,
      duration_sec: durationSec === null || durationSec === undefined ? null : Number(durationSec),
      voice: voice === null || voice === undefined ? null : String(voice),
      text: text === null || text === undefined ? null : String(text),
      speed: speed === null || speed === undefined ? null : Number(speed),
      source: String(source || "web"),
      created_at: createdAt,
    };

    try {
      insertMedia.run(row);
    } catch {
      // Do not leave an orphan object if the database write fails.
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
      } catch {}
      throw new MediaError(
        "STORAGE_ERROR",
        "Could not record the saved audio. Try again in a moment.",
        502,
      );
    }

    return {
      ...row,
      storageUsedBytes: used + data.length,
      quotaBytes: quota,
    };
  }

  function toPublic(row) {
    return {
      id: row.id,
      format: row.format,
      bytes: Number(row.bytes),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      voice: row.voice,
      text: row.text,
      speed: row.speed === null ? null : Number(row.speed),
      source: row.source,
      createdAt: Number(row.created_at),
      playbackUrl: `/api/media/${row.id}`,
      downloadUrl: `/api/media/${row.id}?download=1`,
    };
  }

  function list(userId, { limit = 30, cursor = null } = {}) {
    const n = Math.min(100, Math.max(1, Number(limit) || 30));
    const parsed = parseCursor(cursor);
    let rows;
    if (parsed) {
      rows = db
        .prepare(
          `SELECT * FROM media
           WHERE user_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(String(userId), parsed.createdAt, parsed.createdAt, parsed.id, n + 1);
    } else {
      rows = db
        .prepare(
          `SELECT * FROM media
           WHERE user_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(String(userId), n + 1);
    }
    const hasMore = rows.length > n;
    const page = hasMore ? rows.slice(0, n) : rows;
    return {
      items: page.map(toPublic),
      nextCursor: hasMore && page.length ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  function getOwned(userId, id) {
    if (!id) return null;
    return selectOwned.get(String(id), String(userId)) || null;
  }

  async function streamObject({ key, range }) {
    ensureStorage();
    const input = { Bucket: bucket, Key: key };
    if (range) input.Range = range;
    let response;
    try {
      response = await client.send(new GetObjectCommand(input));
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new MediaError("MEDIA_NOT_FOUND", "Clip not found.", 404);
      }
      throw new MediaError("STORAGE_ERROR", "Could not read the clip. Try again in a moment.", 502);
    }
    return {
      body: response.Body,
      contentRange: response.ContentRange || null,
      contentLength: response.ContentLength ?? null,
      contentType: response.ContentType || null,
    };
  }

  async function deleteMedia(userId, id) {
    const row = getOwned(userId, id);
    if (!row) return null;
    ensureStorage();
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: row.object_key }));
    } catch {
      throw new MediaError("STORAGE_ERROR", "Could not delete the clip. Try again in a moment.", 502);
    }
    try {
      deleteRow.run(row.id, String(userId));
    } catch {
      throw new MediaError("STORAGE_ERROR", "Could not remove the clip record. Try again.", 502);
    }
    return toPublic(row);
  }

  function usageFor(userId) {
    const user = getUser(userId);
    const used = usedBytes(userId);
    const quota = quotaForUser(user, env);
    const percent = quota > 0 ? Math.min(100, Number(((used / quota) * 100).toFixed(2))) : 0;
    return {
      usedBytes: used,
      quotaBytes: quota,
      percent,
      clipCount: clipCount(userId),
      isAdmin: isAdminUser(user, env),
    };
  }

  return {
    configured: Boolean(client && bucket),
    bucket,
    folderForUser,
    isAdmin,
    quotaFor,
    usedBytes,
    clipCount,
    precheck,
    saveGenerated,
    list,
    getOwned,
    toPublic,
    streamObject,
    deleteMedia,
    usageFor,
  };
}
