import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VOICE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "voice-info.json");

export const DEFAULT_VOICE = "Delia";
export const DEFAULT_MODEL = "phonon-31m";

// OpenAI speech API voice names mapped to Phonon voices.
export const OPENAI_VOICE_MAP = {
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
};

// Model names accepted for OpenAI SDK compatibility. The voice model is always
// phonon-31m; the model field is accepted and ignored.
export const ACCEPTED_MODELS = [DEFAULT_MODEL, "tts-1", "tts-1-hd", "gpt-4o-mini-tts"];

let cachedVoices = null;

export function loadVoices() {
  if (cachedVoices) return cachedVoices;
  try {
    const parsed = JSON.parse(fs.readFileSync(VOICE_FILE, "utf8"));
    cachedVoices = Array.isArray(parsed) ? parsed : [];
  } catch {
    cachedVoices = [];
  }
  return cachedVoices;
}

export function listVoices() {
  return loadVoices().map((voice) => ({
    id: voice.name,
    object: "voice",
    name: voice.name,
    gender: voice.gender || "",
    locale: voice.locale || "",
    age: voice.age || "",
    description: voice.description || "",
    traits: Array.isArray(voice.traits) ? voice.traits : [],
    use_cases: Array.isArray(voice.useCases) ? voice.useCases : [],
  }));
}

const byLowerName = () => {
  const map = new Map();
  for (const voice of loadVoices()) {
    map.set(String(voice.name).toLowerCase(), voice.name);
  }
  return map;
};

// Resolves an OpenAI voice name, a Phonon voice name (case-insensitive) or the
// default Delia. Unknown names fall back to the default voice.
export function resolveVoice(input) {
  if (input === undefined || input === null) return DEFAULT_VOICE;
  const raw = String(input).trim();
  if (!raw) return DEFAULT_VOICE;
  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(OPENAI_VOICE_MAP, lower)) {
    return OPENAI_VOICE_MAP[lower];
  }
  return byLowerName().get(lower) || DEFAULT_VOICE;
}

export function isKnownVoiceName(input) {
  if (typeof input !== "string") return false;
  const lower = input.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OPENAI_VOICE_MAP, lower) || byLowerName().has(lower);
}
