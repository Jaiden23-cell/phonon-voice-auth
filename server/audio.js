import { spawn, spawnSync } from "node:child_process";
import * as lameModule from "@breezystack/lamejs";

const lame = lameModule.default || lameModule;

export const SAMPLE_RATE = 24000;
export const CHANNELS = 1;

export const FORMAT_CONTENT_TYPES = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pcm: "audio/pcm",
  opus: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
};

export const BASE_FORMATS = ["mp3", "wav", "pcm"];
export const EXTENDED_FORMATS = ["opus", "flac", "aac"];
export const ALL_FORMATS = [...BASE_FORMATS, ...EXTENDED_FORMATS];

// The Rust voice server returns base64 little-endian float32, 24 kHz mono.
// Convert it to signed 16-bit little-endian PCM.
export function float32Base64ToInt16(base64) {
  const raw = Buffer.from(String(base64 || ""), "base64");
  const sampleCount = Math.floor(raw.length / 4);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const f = raw.readFloatLE(i * 4);
    if (!Number.isFinite(f)) {
      out[i] = 0;
      continue;
    }
    const clamped = Math.max(-1, Math.min(1, f));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

export function int16ToBuffer(int16) {
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

// Standard 44-byte RIFF/WAVE header around PCM16 data.
export function pcm16ToWav(pcmBuffer, sampleRate = SAMPLE_RATE, channels = CHANNELS) {
  const header = Buffer.alloc(44);
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

// Pure-JS MP3 encoding so no system package is needed.
export function encodeMp3(int16, options = {}) {
  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  const kbps = options.kbps ?? 128;
  const encoder = new lame.Mp3Encoder(CHANNELS, sampleRate, kbps);
  const chunks = [];
  const blockSize = 1152 * 16;
  for (let offset = 0; offset < int16.length; offset += blockSize) {
    const block = int16.subarray(offset, Math.min(offset + blockSize, int16.length));
    const encoded = encoder.encodeBuffer(block);
    if (encoded && encoded.length) chunks.push(Buffer.from(encoded));
  }
  const tail = encoder.flush();
  if (tail && tail.length) chunks.push(Buffer.from(tail));
  return Buffer.concat(chunks);
}

export function isFfmpegAvailable(candidate = "ffmpeg") {
  try {
    const result = spawnSync(candidate, ["-hide_banner", "-version"], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

const FFMPEG_FORMATS = {
  opus: { args: ["-c:a", "libopus", "-b:a", "64k", "-ar", "48000", "-f", "ogg"], contentType: "audio/ogg" },
  flac: { args: ["-c:a", "flac", "-ar", "24000", "-f", "flac"], contentType: "audio/flac" },
  aac: { args: ["-c:a", "aac", "-b:a", "128k", "-ar", "24000", "-f", "adts"], contentType: "audio/aac" },
};

function transcodeWithFfmpeg(wavBuffer, format, ffmpegPath) {
  const spec = FFMPEG_FORMATS[format];
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", ...spec.args, "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const out = [];
    const err = [];
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    proc.on("error", (error) => {
      const wrapped = new Error("ffmpeg is not available");
      wrapped.code = error.code === "ENOENT" ? "FFMPEG_MISSING" : "FFMPEG_FAILED";
      fail(wrapped);
    });
    proc.stdout.on("data", (chunk) => out.push(chunk));
    proc.stderr.on("data", (chunk) => {
      if (err.length < 8) err.push(chunk);
    });
    proc.on("close", (code) => {
      if (settled) return;
      if (code !== 0 || out.length === 0) {
        const wrapped = new Error("ffmpeg could not encode the audio");
        wrapped.code = "FFMPEG_FAILED";
        fail(wrapped);
        return;
      }
      settled = true;
      resolve(Buffer.concat(out));
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(wavBuffer);
  });
}

export class AudioFormatError extends Error {
  constructor(message, code = "UNSUPPORTED_FORMAT") {
    super(message);
    this.code = code;
  }
}

// Converts backend float32 PCM into the requested OpenAI response format.
export async function encodeAudio({ pcmBase64, format = "mp3", ffmpegPath = "ffmpeg", ffmpegAvailable }) {
  const int16 = float32Base64ToInt16(pcmBase64);
  const pcm = int16ToBuffer(int16);

  if (format === "pcm") {
    return { buffer: pcm, contentType: FORMAT_CONTENT_TYPES.pcm };
  }
  if (format === "wav") {
    return { buffer: pcm16ToWav(pcm), contentType: FORMAT_CONTENT_TYPES.wav };
  }
  if (format === "mp3") {
    const buffer = encodeMp3(int16);
    if (!buffer.length) throw new AudioFormatError("MP3 encoding produced no audio.", "ENCODING_FAILED");
    return { buffer, contentType: FORMAT_CONTENT_TYPES.mp3 };
  }
  if (EXTENDED_FORMATS.includes(format)) {
    if (ffmpegAvailable === false) {
      throw new AudioFormatError(
        `response_format "${format}" is not available on this server. Use mp3, wav or pcm.`,
      );
    }
    try {
      const buffer = await transcodeWithFfmpeg(pcm16ToWav(pcm), format, ffmpegPath);
      return { buffer, contentType: FORMAT_CONTENT_TYPES[format] };
    } catch (error) {
      if (error.code === "FFMPEG_MISSING") {
        throw new AudioFormatError(
          `response_format "${format}" is not available on this server. Use mp3, wav or pcm.`,
        );
      }
      throw new AudioFormatError("Could not encode the audio in the requested format.", "ENCODING_FAILED");
    }
  }
  throw new AudioFormatError("Unsupported response_format.");
}
