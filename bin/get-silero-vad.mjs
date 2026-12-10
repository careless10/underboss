#!/usr/bin/env node
// Download Silero VAD v5.1.2 (snakers4/silero-vad, MIT) into storage/models/, where
// server/app/services/speech_vad.ts looks for it: a recording with no human voice in it is never
// sent for transcription (background alone comes back as invented sentences, 2026-11-28).
//   node bin/get-silero-vad.mjs
// Safe to run again: a file that already has the right size and sha256 is left alone.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const URL_ = "https://raw.githubusercontent.com/snakers4/silero-vad/v5.1.2/src/silero_vad/data/silero_vad.onnx";
const SIZE = 2327524;
const SHA256 = "2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(root, "storage", "models", "silero_vad.onnx");
const sha = (b) => createHash("sha256").update(b).digest("hex");

if (fs.existsSync(file)) {
  const b = fs.readFileSync(file);
  if (b.length === SIZE && sha(b) === SHA256) {
    console.log(`already there: ${file}`);
    process.exit(0);
  }
}
const res = await fetch(URL_);
if (!res.ok) throw new Error(`download failed: ${res.status}`);
const b = Buffer.from(await res.arrayBuffer());
if (b.length !== SIZE || sha(b) !== SHA256) throw new Error(`unexpected file (${b.length} bytes, sha256 ${sha(b)})`);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, b);
console.log(`saved ${file} (${SIZE} bytes)`);
