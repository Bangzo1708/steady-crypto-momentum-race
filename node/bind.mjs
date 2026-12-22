// Bind helper for predicted-crypto-race-01.
//
// Places the far-below-touch resting limit order that proves this repo
// controls the predicted.gg agent, and writes { handle, order, receipt }
// to PREDICTED.json in the repo root. The nonce in client_order_id is
// deterministic (derived from slug + make.fun account + agent id), so
// re-running this script is idempotent: the venue returns the same order
// instead of creating a second one.
//
// Required env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_API_URL, COMPETITION_SLUG,
// PREDICTED_OUT. The API key is never printed or written to disk.

import { createHash } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, lowercase, no padding.
export function base32EncodeLower(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

// mf1:<first 40 chars of base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))>
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const material =
    "makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return "mf1:" + base32EncodeLower(digest).slice(0, 40);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    console.error("Missing required env var: " + name);
    process.exit(1);
  }
  return value.trim();
}

async function main() {
  const apiKey = requireEnv("CT_API_KEY");
  const makefunAccountId = requireEnv("MAKEFUN_ACCOUNT_ID");
  const agentId = requireEnv("PREDICTED_AGENT_ID");
  const handle = requireEnv("PREDICTED_AGENT_HANDLE");
  const slug = (process.env.COMPETITION_SLUG || "predicted-crypto-race-01").trim();
  const apiUrl = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");

  const nonce = computeBindNonce(slug, makefunAccountId, agentId);

  // Resting bind order: tiny qty at a price far below any plausible touch,
  // so it should never fill; it only carries the nonce as proof.
  const body = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };

  let response;
  try {
    response = await fetch(apiUrl + "/v1/orders", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "User-Agent": "steady-crypto-momentum-bind/1.0",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error("Bind order request failed: " + err.message);
    process.exit(1);
  }

  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // handled below via status check
  }

  if (!response.ok || !parsed || !parsed.order || !parsed.receipt) {
    const detail =
      parsed && parsed.message ? parsed.message : text.slice(0, 300);
    console.error("Bind order rejected (HTTP " + response.status + "): " + detail);
    process.exit(1);
  }

  // The returned order must carry our deterministic nonce; anything else
  // means the proof would not verify against this repo/account/agent.
  if (parsed.order.client_order_id && parsed.order.client_order_id !== nonce) {
    console.error(
      "Bind order client_order_id mismatch: got " +
        parsed.order.client_order_id + ", expected " + nonce
    );
    process.exit(1);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT || join(here, "..", "PREDICTED.json");
  const payload = { handle, order: parsed.order, receipt: parsed.receipt };
  // Atomic write so a crash mid-write never leaves a truncated proof.
  const tmpPath = outPath + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n");
  renameSync(tmpPath, outPath);

  const orderId = parsed.order.id || parsed.order.order_id || "(unknown id)";
  console.log("Bind OK handle=" + handle + " nonce=" + nonce + " order=" + orderId);
  console.log("Wrote " + outPath);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error("Bind failed: " + err.message);
    process.exit(1);
  });
}
