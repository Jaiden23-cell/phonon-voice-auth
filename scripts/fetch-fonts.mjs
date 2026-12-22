// Downloads the two site fonts into ./fonts for local runs.
// The existing Vercel project already serves these files at /fonts/*.
import fs from "node:fs";
import path from "node:path";

const files = ["fraunces.woff2", "instrument-sans.woff2"];
const base = process.env.FONT_SOURCE_URL || "https://phonon-voice.vercel.app/fonts";
fs.mkdirSync("fonts", { recursive: true });

for (const name of files) {
  const url = `${base.replace(/\/+$/, "")}/${name}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not fetch ${url}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(path.join("fonts", name), data);
  console.log(`Saved fonts/${name} (${data.length} bytes)`);
}
