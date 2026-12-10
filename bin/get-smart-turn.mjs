#!/usr/bin/env node
// Download the Smart Turn v3.2 end-of-turn model (pipecat-ai/smart-turn-v3, BSD-2) into
// storage/models/, where server/app/services/smart_turn.ts looks for it:
//   node bin/get-smart-turn.mjs          the 8 MB int8 CPU model (the default the bridge uses)
//   node bin/get-smart-turn.mjs          the 32 MB fp32 model ("gpu" on Hugging Face; runs fine on a Mac CPU), the default
//   node bin/get-smart-turn.mjs --int8   the 8 MB int8 one (jumpier); use it with SMART_TURN_MODEL=smart-turn-v3.2-cpu.onnx
// Safe to run again: a file that already has the right size and sha256 is left alone.
// storage/ is git-ignored, so the model never ends up in the repo.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Sizes and hashes from the Hugging Face LFS pointers (api/models/pipecat-ai/smart-turn-v3/tree/main, 2026-11-23).
const MODELS = {
  cpu: {
    name: "smart-turn-v3.2-cpu.onnx",
    size: 8679182,
    sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
  },
  fp32: {
    name: "smart-turn-v3.2-gpu.onnx",
    size: 32411198,
    sha256: "ab8dc64b88713f90b571c15b714bd1330e6c883cad8763dacf65c9376dc539be",
  },
};
const {
  name: NAME,
  size: SIZE,
  sha256: SHA256,
} = process.argv.includes("--int8") ? MODELS.cpu : MODELS.fp32; // fp32 by default, like smart_turn.ts (steadier); --int8 for the 8 MB one
const URL = `https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/${NAME}`;

const root =
  process.env.VB_ROOT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(root, "storage", "models", NAME);

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function check(buf) {
  if (buf.length !== SIZE) return `size ${buf.length}, expected ${SIZE}`;
  const got = sha(buf);
  if (got !== SHA256) return `sha256 ${got}, expected ${SHA256}`;
  return null;
}

if (fs.existsSync(file)) {
  const problem = check(fs.readFileSync(file));
  if (!problem) {
    console.log(
      `Already there: ${file}\n  size ${SIZE} bytes\n  sha256 ${SHA256}`,
    );
    process.exit(0);
  }
  console.log(`Replacing ${file} (${problem})`);
}

console.log(`Downloading ${URL}`);
const res = await fetch(URL, { redirect: "follow" }).catch((e) => {
  console.error(`Download failed: ${e.message}`);
  process.exit(1);
});
if (!res.ok) {
  console.error(`Download failed: HTTP ${res.status}`);
  process.exit(1);
}
const buf = Buffer.from(await res.arrayBuffer());
const problem = check(buf);
if (problem) {
  console.error(`Downloaded file is wrong (${problem}); nothing was saved.`);
  process.exit(1);
}

// Write to a temp file then rename, so a half-written model is never picked up by the bridge.
fs.mkdirSync(path.dirname(file), { recursive: true });
const tmp = `${file}.part`;
fs.writeFileSync(tmp, buf);
fs.renameSync(tmp, file);
console.log(`Saved ${file}\n  size ${buf.length} bytes\n  sha256 ${sha(buf)}`);
