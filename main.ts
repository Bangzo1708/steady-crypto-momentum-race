// Sandbox entrypoint for the predicted-crypto-race-01 entry.
//
// The grader runs this file with no network and no secrets. Its only job is
// to copy PREDICTED.json (the signed bind proof committed in the repo) into
// the output directory, byte for byte. All live trading happens outside the
// sandbox in node/bot.mjs; nothing here talks to predicted.gg.
//
// Written as plain JavaScript syntax so Node's type stripping can run it
// directly as main.ts, and so the copy stays trivially deterministic.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const botDir = process.env.MAKEFUN_BOT_DIR || "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// Prefer the bot directory the grader mounts; fall back to the directory
// this file lives in (local runs, where PREDICTED.json sits next to main.ts).
let sourcePath = join(botDir, "PREDICTED.json");
if (!existsSync(sourcePath)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const localPath = join(here, "PREDICTED.json");
  if (existsSync(localPath)) {
    sourcePath = localPath;
  }
}

if (!existsSync(sourcePath)) {
  console.error(
    "PREDICTED.json not found (looked in " +
      botDir +
      " and next to main.ts); cannot produce bind proof output."
  );
  process.exit(1);
}

let payload;
try {
  payload = readFileSync(sourcePath);
} catch (err) {
  console.error("Failed to read " + sourcePath + ": " + err.message);
  process.exit(1);
}

if (payload.length === 0) {
  console.error("PREDICTED.json at " + sourcePath + " is empty; refusing to copy.");
  process.exit(1);
}

// Sanity-check the bind proof before copying: it must be JSON carrying the
// agent handle plus the signed order and receipt. Catching a truncated or
// placeholder file here fails loudly instead of scoring a broken proof.
let proof;
try {
  proof = JSON.parse(payload.toString("utf8"));
} catch (err) {
  console.error("PREDICTED.json at " + sourcePath + " is not valid JSON: " + err.message);
  process.exit(1);
}
if (!proof || typeof proof.handle !== "string" || !proof.order || !proof.receipt) {
  console.error(
    "PREDICTED.json at " + sourcePath + " lacks handle/order/receipt; refusing to copy."
  );
  process.exit(1);
}

// Create the output directory only when it does not exist yet. In the
// grader /output is a mount owned by another user: never rm, mkdir over,
// or chmod the directory itself, only write the file inside it.
try {
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }
} catch (err) {
  console.error("Failed to create output directory " + outputDir + ": " + err.message);
  process.exit(1);
}

const destPath = join(outputDir, "PREDICTED.json");
try {
  writeFileSync(destPath, payload);
} catch (err) {
  console.error("Failed to write " + destPath + ": " + err.message);
  process.exit(1);
}

// Read back and compare bytes so a short/partial write is caught here
// rather than by the grader.
const written = readFileSync(destPath);
if (!written.equals(payload)) {
  console.error("Verification failed: " + destPath + " does not match " + sourcePath);
  process.exit(1);
}

console.log("Copied PREDICTED.json (" + payload.length + " bytes) to " + destPath);
