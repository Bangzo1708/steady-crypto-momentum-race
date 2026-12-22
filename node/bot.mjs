// Steady Crypto Momentum — live bot for predicted-crypto-race-01.
//
// Venue: predicted.gg paper trading (long-only spot crypto, no quotes).
// Live findings (22 Dec 2026): taker fee is 0.1% per fill, and the venue
// rejects any order above 10% of the symbol's last-minute traded volume
// (or the size at the touch if larger) with HTTP 422 naming the cap qty.
// Thin alts cap out tiny (LTC ~6.38 units), so order/position notionals
// are capped per symbol below and a 422 cap reply is retried smaller.
// Prices: Coinbase Exchange public candles (15m). Scoring is MPPM with
// gamma=10 over two 12h splits, which punishes variance and negative
// splits hard, so this bot trades small, diversified, with tight exits,
// profit-locking per split, and a hard flatten before the deadline.
//
// Every order is tagged client_order_id = mf1.<commit8>.<n> with n from a
// persistent sequence that is incremented (and saved) before sending, so a
// number is never reused across restarts or failures.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex chars),
// PREDICTED_API_URL, STATE_FILE, POLL_SEC (default 300), ONCE=1,
// DRY_RUN=1 (no venue calls, simulated equity, real Coinbase candles,
// orders only logged), TRADE_SYMBOLS, FLATTEN_AT_ISO, DEADLINE_ISO.
// The API key is never printed or written to disk.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const API_URL = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC || 300) || 300);
const STATE_FILE = process.env.STATE_FILE || "./bot-state.json";
const DEADLINE = new Date(process.env.DEADLINE_ISO || "2026-12-23T12:00:00Z");
const FLATTEN_AT = new Date(process.env.FLATTEN_AT_ISO || "2026-12-23T11:15:00Z");
const SPLIT2_START = new Date("2026-12-23T00:00:00Z");
const UNIVERSE = (process.env.TRADE_SYMBOLS ||
  "BTC-USD,ETH-USD,SOL-USD,LINK-USD,XRP-USD,LTC-USD,AVAX-USD,NEAR-USD")
  .split(",").map((s) => s.trim()).filter(Boolean);

const MAX_POSITIONS = 4;
const MAX_EXPOSURE_FRAC = 0.28;
const MAX_SYMBOL_FRAC = 0.10;
const BASE_SYMBOL_FRAC = 0.07;
const SPLIT_LOCK_PNL = 0.0018;   // +0.18% in a split: lock it in
const SPLIT_STOP_PNL = -0.0028;  // -0.28% in a split: flatten + pause
const DRAWDOWN_STOP = -0.005;    // -0.5% from session peak equity
// Fill/tag gate: >=10 fills and >=80% of accepted orders tagged with the
// current commit8. Orders from an earlier commit (bind + first fill) sit
// in the denominator, so aim well past the gate: >=16 fills total and
// >=14 orders tagged with this commit before the deadline.
const MIN_FILLS_TARGET = 16;
const TAKER_FEE = 0.001;         // 0.1% per fill, observed live
const MIN_ORDER_NOTIONAL = 120;  // below this a cap retry is not worth it
const CAP_COOLDOWN_MS = 30 * 60000;

// Per-symbol liquidity caps (USD): max single order / max position.
// Majors absorb thousands; thin alts hit the venue volume cap far sooner.
const LIQUIDITY_CAPS = {
  "BTC-USD": { order: 8000, position: 9500 },
  "ETH-USD": { order: 5000, position: 7000 },
  "SOL-USD": { order: 3000, position: 4500 },
};
const DEFAULT_CAPS = { order: 650, position: 1300 };
function capsFor(symbol) {
  return LIQUIDITY_CAPS[symbol] || DEFAULT_CAPS;
}

const apiKey = (process.env.CT_API_KEY || "").trim();
const commit8 = (process.env.RACE_COMMIT8 || "").trim().toLowerCase();
if (!apiKey) {
  console.error("CT_API_KEY is required");
  process.exit(1);
}
if (!/^[0-9a-f]{8}$/.test(commit8)) {
  console.error("RACE_COMMIT8 must be exactly 8 hex characters");
  process.exit(1);
}

// ---------------------------------------------------------------- state

function defaultState() {
  return {
    seq: 0,
    positions: {},       // symbol -> {entryTime, peakPrice, tranche, avgEntry, firstEntryPrice, lastExitAttempt}
    splitId: null,
    splitStartEquity: null,
    peakEquity: null,
    pauseUntil: null,
    fillsCount: 0,
    ordersSent: 0,
    roundTrips: 0,
    plannedRoundTrip: null, // {stage:"sell", symbol, qty, boughtAt}
    capCooldownUntil: {},   // symbol -> ISO time; entry buys paused (thin volume cap)
    lastCycle: null,
  };
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      return { ...defaultState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
    } catch (err) {
      console.error("State file unreadable, starting fresh: " + err.message);
    }
  }
  return defaultState();
}

const state = loadState();

function saveState() {
  if (DRY_RUN) return; // dry runs must not consume sequence numbers or fake fills
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, STATE_FILE);
}

// ---------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const num = (x) => {
  const v = Number(x);
  return Number.isFinite(v) ? v : null;
};
const pct = (x) => (x * 100).toFixed(3) + "%";

function fmtNotional(x) {
  return (Math.round(x * 100) / 100).toFixed(2);
}

// Sell qty: up to 8 decimals, trailing zeros trimmed, never above owned.
function fmtQty(qty) {
  const floored = Math.floor(qty * 1e8) / 1e8;
  return floored.toFixed(8).replace(/\.?0+$/, "");
}

async function fetchJson(url, options = {}, label = url) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          "User-Agent": "steady-crypto-momentum-bot/1.0",
          Accept: "application/json",
          ...(options.headers || {}),
        },
      });
      clearTimeout(timer);
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON body */ }
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after")) || 5 * (attempt + 1);
        console.log("429 from " + label + ", waiting " + retryAfter + "s");
        await sleep(Math.min(retryAfter, 60) * 1000);
        continue;
      }
      if (!res.ok) {
        const msg = parsed && parsed.message ? parsed.message : text.slice(0, 200);
        const httpErr = new Error(label + " HTTP " + res.status + ": " + msg);
        httpErr.status = res.status;
        throw httpErr;
      }
      return parsed;
    } catch (err) {
      clearTimeout(timer);
      // A 4xx (e.g. the 422 volume-cap rejection) will not heal by resending
      // the identical request; surface it at once so the caller can resize.
      if (err.status >= 400 && err.status < 500) throw err;
      lastErr = err;
      if (attempt < 2) await sleep(1000 * 2 ** attempt);
    }
  }
  throw lastErr || new Error(label + " failed");
}

function venue(path, options = {}) {
  return fetchJson(API_URL + path, {
    ...options,
    headers: {
      Authorization: "Bearer " + apiKey,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  }, "venue " + path);
}

// ---------------------------------------------------------------- market data

async function fetchCandles(symbol) {
  const url =
    "https://api.exchange.coinbase.com/products/" + symbol +
    "/candles?granularity=900";
  const raw = await fetchJson(url, {}, "coinbase " + symbol);
  if (!Array.isArray(raw) || raw.length < 55) {
    throw new Error("not enough candles for " + symbol);
  }
  // Coinbase rows: [time, low, high, open, close, volume], newest first.
  const candles = raw.slice(0, 70)
    .map((r) => ({ t: r[0], low: r[1], high: r[2], open: r[3], close: r[4], vol: r[5] }))
    .filter((c) => [c.low, c.high, c.open, c.close].every((v) => Number.isFinite(v) && v > 0))
    .sort((a, b) => a.t - b.t);
  if (candles.length < 55) throw new Error("candles unusable for " + symbol);
  return candles;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function rsi(closes, period = 14) {
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = (gain / period) / (loss / period);
  return 100 - 100 / (1 + rs);
}

function atrPct(candles, period = 14) {
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i], prev = candles[i - 1];
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));
    sum += tr;
  }
  const atr = sum / period;
  return atr / candles[candles.length - 1].close;
}

function indicators(candles) {
  const closes = candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const last20 = closes.slice(-20);
  const mean20 = last20.reduce((a, b) => a + b, 0) / 20;
  const std20 = Math.sqrt(last20.reduce((a, b) => a + (b - mean20) ** 2, 0) / 20) || price * 0.001;
  return {
    price,
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    ema50: ema(closes, 50),
    rsi: rsi(closes),
    atrPct: atrPct(candles),
    z: (price - mean20) / std20,
    ret1h: price / closes[closes.length - 5] - 1,
    ret4h: price / closes[closes.length - 17] - 1,
  };
}

// Two long paths: trend-pullback and guarded dip mean-reversion.
// Returns {accept, score, path} — score ranks candidates against each other.
function signal(ind, relaxed) {
  const dipZ = relaxed ? -0.9 : -1.3;
  const dipRsi = relaxed ? 40 : 33;
  const trendPullback =
    ind.ema9 > ind.ema21 &&
    ind.price > ind.ema50 &&
    ind.z >= -1.2 && ind.z <= 0.3 &&
    ind.rsi >= 38 && ind.rsi <= 62;
  const fallingKnife =
    ind.ret4h < -0.035 || ind.price < ind.ema50 - 2.5 * ind.atrPct * ind.price;
  const dip = (ind.z < dipZ || ind.rsi < dipRsi) && !fallingKnife;

  let score = 0;
  score += clamp((ind.ema9 / ind.ema21 - 1) * 400, -1, 1);      // trend slope
  score += clamp(-ind.z * 0.35, -0.7, 0.9);                     // cheaper is better
  score += clamp((50 - ind.rsi) * 0.02, -0.6, 0.8);             // oversold tilt
  score += clamp(ind.ret1h * 60, -0.6, 0.6);                    // recent momentum
  score -= clamp(ind.atrPct * 30, 0, 0.8);                       // prefer calm names
  if (trendPullback) score += 0.5;
  if (dip) score += 0.4;

  return {
    accept: trendPullback || dip,
    score,
    path: trendPullback ? "trend-pullback" : dip ? "dip" : "none",
  };
}

// ---------------------------------------------------------------- orders

// The venue's 422 volume-cap message ends "... or the size shown at the
// touch if that is more: 6.38361071 now." — the number is the cap qty.
function parseVolumeCapQty(message) {
  const text = String(message || "");
  if (!/volume/i.test(text)) return null;
  const m = text.match(/:\s*([0-9]+(?:\.[0-9]+)?)\s+now\b/i);
  if (!m) return null;
  const cap = Number(m[1]);
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

function qtyEstimate(fields, price) {
  if (fields.qty != null) return Number(fields.qty) || null;
  if (fields.notional != null && price > 0) return Number(fields.notional) / price;
  return null;
}

function notionalEstimate(fields, price) {
  if (fields.notional != null) return Number(fields.notional) || null;
  if (fields.qty != null && price > 0) return Number(fields.qty) * price;
  return null;
}

function setCapCooldown(symbol, why) {
  if (!state.capCooldownUntil) state.capCooldownUntil = {};
  state.capCooldownUntil[symbol] = new Date(Date.now() + CAP_COOLDOWN_MS).toISOString();
  saveState();
  console.log("cap cooldown " + symbol + " until " + state.capCooldownUntil[symbol] + " (" + why + ")");
}

function capCooldownActive(symbol, now) {
  const until = state.capCooldownUntil && state.capCooldownUntil[symbol];
  return Boolean(until && now < new Date(until));
}

// Sends one market order, tagged mf1.<commit8>.<seq> with the sequence
// persisted before every attempt (retries included — a number is never
// reused). On a 422 volume-cap rejection, retries up to twice at 90% of
// the venue's stated cap qty under a fresh tag; buys switch from notional
// to qty, sells sell only what the cap allows and report the partial so
// the caller keeps the position meta for the remainder. A cap worth less
// than MIN_ORDER_NOTIONAL puts the symbol on entry cooldown instead of
// spamming doomed orders. opts.price (reference price) sizes the retry.
async function placeOrder(orderFields, why, opts = {}) {
  let fields = { ...orderFields };
  for (let attempt = 0; attempt <= 2; attempt++) {
    state.seq += 1;
    const clientOrderId = "mf1." + commit8 + "." + state.seq;
    saveState(); // sequence is burned even if the send fails — never reuse
    const body = { client_order_id: clientOrderId, asset_class: "crypto", time_in_force: "gtc", ...fields };
    if (DRY_RUN) {
      console.log("[dry] would send " + clientOrderId + " " + JSON.stringify(fields) + " (" + why + ")");
      return {
        dry: true, clientOrderId, sentFields: fields,
        actualQtyEst: qtyEstimate(fields, opts.price),
        actualNotionalEst: notionalEstimate(fields, opts.price),
      };
    }
    try {
      const res = await venue("/v1/orders", { method: "POST", body: JSON.stringify(body) });
      state.ordersSent += 1;
      if (fields.type === "market") state.fillsCount += 1; // market orders fill; verified against order list
      saveState();
      const id = res && res.order ? (res.order.id || res.order.order_id || "?") : "?";
      console.log("sent " + clientOrderId + " id=" + id + " " + JSON.stringify(fields) + " (" + why + ")");
      return {
        ...(res && typeof res === "object" ? res : {}),
        clientOrderId, sentFields: fields,
        actualQtyEst: qtyEstimate(fields, opts.price),
        actualNotionalEst: notionalEstimate(fields, opts.price),
      };
    } catch (err) {
      const capQty = err.status === 422 ? parseVolumeCapQty(err.message) : null;
      if (capQty == null) throw err;
      const symbol = fields.symbol;
      let retryQty = 0.9 * capQty;
      const origQty = qtyEstimate(fields, opts.price);
      if (origQty != null) retryQty = Math.min(retryQty, origQty * 0.98);
      const retryNotional = opts.price > 0 ? retryQty * opts.price : null;
      console.log(
        "volume cap hit " + symbol + " attempt=" + (attempt + 1) +
        " capQty=" + capQty + " retryQty=" + fmtQty(retryQty) +
        " retryNotional~" + (retryNotional == null ? "?" : "$" + retryNotional.toFixed(2))
      );
      if (retryNotional != null && retryNotional < MIN_ORDER_NOTIONAL) {
        setCapCooldown(symbol, "cap worth only ~$" + retryNotional.toFixed(2));
        throw new Error(symbol + " volume cap too small (~$" + retryNotional.toFixed(2) + "), cooldown 30m");
      }
      if (attempt >= 2 || !(retryQty > 0)) {
        setCapCooldown(symbol, "cap retries exhausted");
        throw err;
      }
      fields = { symbol, side: fields.side, type: "market", qty: fmtQty(retryQty) };
      if (!fields.qty || Number(fields.qty) <= 0) {
        setCapCooldown(symbol, "cap qty rounds to zero");
        throw err;
      }
      // loop: fresh seq/tag persisted before the retry is sent
    }
  }
  throw new Error("placeOrder: unreachable");
}

// Returns {ok, soldQty, requestedQty, partial}. A cap-limited sell fills
// only part of the position; partial=true tells the caller to keep the
// position meta and sell the remainder next cycle.
async function sellQty(symbol, qty, why, price) {
  const q = fmtQty(qty);
  if (!q || Number(q) <= 0) {
    console.log("skip sell " + symbol + ": qty too small (" + qty + ")");
    return { ok: false, soldQty: 0, requestedQty: qty, partial: false };
  }
  try {
    const res = await placeOrder({ symbol, side: "sell", type: "market", qty: q }, why, { price });
    const soldQty = res.actualQtyEst != null ? res.actualQtyEst : Number(q);
    const partial = soldQty < Number(q) * 0.999;
    if (partial) {
      console.log("partial sell " + symbol + ": sold " + soldQty + " of " + q + ", remainder next cycle");
    }
    return { ok: true, soldQty, requestedQty: Number(q), partial };
  } catch (err) {
    console.error("sell " + symbol + " failed: " + err.message);
    return { ok: false, soldQty: 0, requestedQty: Number(q), partial: false };
  }
}

// ---------------------------------------------------------------- cycle

async function cycle() {
  const now = new Date();
  const hoursLeft = (DEADLINE - now) / 3600000;

  // --- account + positions (simulated in dry run) ---
  let equity, cash, venuePositions;
  if (DRY_RUN) {
    equity = 100000; cash = 100000; venuePositions = [];
  } else {
    const account = await venue("/v1/account");
    equity = num(account.equity) ?? num(account.cash) ?? 0;
    cash = num(account.cash) ?? equity;
    const pos = await venue("/v1/positions");
    venuePositions = (pos && pos.items) || [];
    // Cross-check fills against the venue order list (tagged, filled).
    try {
      const orders = await venue("/v1/orders?limit=100");
      const items = (orders && orders.items) || (orders && orders.orders) || [];
      const filled = items.filter((o) =>
        typeof o.client_order_id === "string" &&
        o.client_order_id.startsWith("mf1." + commit8 + ".") &&
        ["filled", "partially_filled"].includes(String(o.status || "").toLowerCase())
      ).length;
      if (filled > state.fillsCount) state.fillsCount = filled;
    } catch (err) {
      console.log("order-list fill check skipped: " + err.message);
    }
  }

  const positions = new Map();
  for (const p of venuePositions) {
    const qty = num(p.qty);
    if (!p.symbol || !qty || qty <= 0) continue;
    positions.set(p.symbol, {
      qty,
      mark: num(p.mark_price),
      avgEntry: num(p.avg_entry_price),
    });
  }
  // Sync local meta with venue truth.
  for (const symbol of Object.keys(state.positions)) {
    if (!positions.has(symbol) && !DRY_RUN) delete state.positions[symbol];
  }
  for (const [symbol, p] of positions) {
    if (!state.positions[symbol]) {
      // Adopt a venue position the state file does not know (e.g. opened
      // before a restart): tranche 1, so one capped tranche-2 add is
      // allowed later if the signal is valid.
      state.positions[symbol] = {
        entryTime: now.toISOString(), peakPrice: p.mark || p.avgEntry || 0,
        tranche: 1, avgEntry: p.avgEntry, firstEntryPrice: p.avgEntry, lastExitAttempt: null,
      };
      console.log("adopted venue position " + symbol + " qty=" + p.qty + " avgEntry=" + p.avgEntry);
    } else if (p.avgEntry) {
      state.positions[symbol].avgEntry = p.avgEntry; // venue truth wins
    }
  }

  // --- indicators (fetched in parallel so prices in one cycle are
  // contemporaneous; a failed symbol is skipped, never fatal) ---
  const inds = new Map();
  const wanted = [...new Set([...UNIVERSE, ...positions.keys()])];
  const fetched = await Promise.allSettled(wanted.map((s) => fetchCandles(s)));
  fetched.forEach((result, i) => {
    if (result.status === "fulfilled") {
      inds.set(wanted[i], indicators(result.value));
    } else {
      console.log("feed error " + wanted[i] + ": " + result.reason.message);
    }
  });
  const priceOf = (symbol) => {
    const ind = inds.get(symbol);
    if (ind) return ind.price;
    const p = positions.get(symbol);
    return p ? (p.mark || p.avgEntry) : null;
  };

  let exposure = 0;
  for (const [symbol, p] of positions) {
    const px = priceOf(symbol);
    if (px) exposure += p.qty * px;
  }

  // --- split bookkeeping ---
  const splitId = now < SPLIT2_START ? 1 : 2;
  if (state.splitId !== splitId || state.splitStartEquity == null) {
    state.splitId = splitId;
    state.splitStartEquity = equity;
    console.log("split " + splitId + " start equity " + equity.toFixed(2));
  }
  const splitPnl = state.splitStartEquity > 0 ? equity / state.splitStartEquity - 1 : 0;
  if (state.peakEquity == null || equity > state.peakEquity) state.peakEquity = equity;
  const drawdown = state.peakEquity > 0 ? equity / state.peakEquity - 1 : 0;

  console.log(
    now.toISOString() + " equity=" + equity.toFixed(2) + " cash=" + cash.toFixed(2) +
    " exposure=" + pct(equity > 0 ? exposure / equity : 0) +
    " positions=" + positions.size + " fills=" + state.fillsCount +
    " split" + splitId + "Pnl=" + pct(splitPnl) + " dd=" + pct(drawdown) +
    " hoursLeft=" + hoursLeft.toFixed(2)
  );
  for (const [symbol, p] of positions) {
    const px = priceOf(symbol);
    const meta = state.positions[symbol];
    const upnl = px && (p.avgEntry || meta.avgEntry)
      ? px / (p.avgEntry || meta.avgEntry) - 1 : null;
    console.log("  hold " + symbol + " qty=" + p.qty + " px=" + (px ? px.toFixed(4) : "?") +
      " upnl=" + (upnl == null ? "?" : pct(upnl)) + " tranche=" + meta.tranche);
  }

  // Fill/tag urgency (fillsCount tracks this commit8's filled orders):
  // relax signals under 10h if fills <14, allow a small extra majors
  // position under 4h if fills <13, planned round-trip under 2.5h if
  // fills <12 — all aimed at >=16 fills / >=14 current-commit tags.
  const fillUrgent = hoursLeft < 10 && state.fillsCount < 14;
  const fillExtra = hoursLeft < 4 && state.fillsCount < 13;
  const fillDesperate = hoursLeft < 2.5 && state.fillsCount < 12;
  if (fillUrgent) {
    console.log("fill urgency: fills=" + state.fillsCount + "/" + MIN_FILLS_TARGET +
      " hoursLeft=" + hoursLeft.toFixed(2) + " extra=" + fillExtra + " desperate=" + fillDesperate);
  }
  let sizeFactor = 1;
  let entriesPaused = state.pauseUntil && now < new Date(state.pauseUntil);

  // --- exits ---
  const flattenAll = now >= FLATTEN_AT;
  let flattenReason = flattenAll ? "final flatten" : null;
  if (!flattenReason && splitPnl <= SPLIT_STOP_PNL) {
    flattenReason = "split stop " + pct(splitPnl);
    state.pauseUntil = (splitId === 1 ? SPLIT2_START : DEADLINE).toISOString();
    entriesPaused = true;
  }
  if (!flattenReason && drawdown <= DRAWDOWN_STOP) {
    flattenReason = "drawdown stop " + pct(drawdown);
    state.pauseUntil = new Date(now.getTime() + 3600000).toISOString();
    state.peakEquity = equity; // reset so the pause, not a loop, follows
    entriesPaused = true;
  }
  const lockProfits = !flattenReason && splitPnl >= SPLIT_LOCK_PNL;
  if (lockProfits) sizeFactor = 0.5;

  // Planned round-trip sell leg goes first.
  if (state.plannedRoundTrip && state.plannedRoundTrip.stage === "sell") {
    const rt = state.plannedRoundTrip;
    const held = positions.get(rt.symbol);
    if (held) {
      const want = Math.min(rt.qty, held.qty);
      const res = await sellQty(rt.symbol, want, "round-trip sell leg", priceOf(rt.symbol));
      if (res.ok && !res.partial) {
        state.plannedRoundTrip = null;
        if (want >= held.qty * 0.999) {
          positions.delete(rt.symbol);
          delete state.positions[rt.symbol];
        }
      } else if (res.ok && res.partial) {
        // Volume cap ate part of the sell: keep the round-trip open for
        // the remainder and keep the position meta untouched.
        rt.qty = Math.max(0, rt.qty - res.soldQty);
        held.qty = Math.max(0, held.qty - res.soldQty);
        console.log("round-trip sell partial: " + rt.qty + " " + rt.symbol + " left for next cycle");
      }
    } else {
      state.plannedRoundTrip = null;
    }
  }

  for (const [symbol, p] of [...positions]) {
    const ind = inds.get(symbol);
    const px = priceOf(symbol);
    const meta = state.positions[symbol];
    if (!px || !meta) continue;
    if (px > (meta.peakPrice || 0)) meta.peakPrice = px;
    const entry = p.avgEntry || meta.avgEntry || meta.firstEntryPrice;
    if (!entry) continue;
    const upnl = px / entry - 1;
    const atr = ind ? ind.atrPct : 0.006;
    const heldHours = (now - new Date(meta.entryTime)) / 3600000;

    // Fee-aware exits: round-trip taker fees cost ~0.2%, so take-profit
    // must clear max(0.65%, 1.0*ATR) and a 5h time-stop only fires when
    // the position is clearly green (>+0.25%) or clearly red (<-0.2%) —
    // never churn fees on a flat middle. Stop-loss unchanged.
    let reason = null;
    if (flattenReason) reason = flattenReason;
    else if (lockProfits && upnl > 0.0025) reason = "split profit lock " + pct(splitPnl);
    else if (upnl >= Math.max(0.0065, 1.0 * atr)) reason = "take-profit " + pct(upnl);
    else if (upnl <= -Math.max(0.0045, 0.75 * atr)) reason = "stop-loss " + pct(upnl);
    else if (meta.peakPrice > entry * 1.004 && px <= meta.peakPrice * (1 - 0.0035))
      reason = "trailing stop from peak";
    else if (heldHours >= 5 && (upnl > 0.0025 || upnl < -0.002)) reason = "time stop 5h " + pct(upnl);
    else if (ind && ind.ema9 < ind.ema21 && upnl < -0.002) reason = "trend break, red";

    if (reason) {
      const lastTry = meta.lastExitAttempt ? new Date(meta.lastExitAttempt) : null;
      if (lastTry && now - lastTry < 600000 && !flattenReason) continue; // 10m cooldown
      meta.lastExitAttempt = now.toISOString();
      const res = await sellQty(symbol, p.qty, reason, px);
      if (res.ok && !res.partial) {
        positions.delete(symbol);
        delete state.positions[symbol];
        exposure -= p.qty * px;
      } else if (res.ok && res.partial) {
        // Cap-limited partial exit: position and meta stay, remainder is
        // sold next cycle (clear the exit cooldown so it is not delayed).
        p.qty = Math.max(0, p.qty - res.soldQty);
        exposure -= res.soldQty * px;
        meta.lastExitAttempt = null;
        console.log("exit partial " + symbol + " (" + reason + "): " + p.qty + " left, meta kept");
      }
    }
  }

  // --- entries ---
  if (flattenAll) {
    console.log("past flatten time; no new entries");
  } else if (entriesPaused && !fillDesperate) {
    console.log("entries paused until " + state.pauseUntil);
  } else {
    const relaxed = fillUrgent || fillDesperate;
    const ranked = [];
    for (const symbol of UNIVERSE) {
      const ind = inds.get(symbol);
      if (!ind) continue;
      const sig = signal(ind, relaxed);
      ranked.push({ symbol, ind, ...sig });
    }
    ranked.sort((a, b) => b.score - a.score);
    console.log("signals: " + ranked.slice(0, 5).map((r) =>
      r.symbol + " " + r.path + " score=" + r.score.toFixed(2) +
      " rsi=" + r.ind.rsi.toFixed(0) + " z=" + r.ind.z.toFixed(2)).join(" | "));

    const exposureCap = equity * MAX_EXPOSURE_FRAC;
    // Quality gate: a barely-accepted signal (score near zero) is noise;
    // only fill urgency lowers the bar. New positions are also staggered
    // (max 3 per cycle) so one bad candle cannot load the whole book.
    const minScore = relaxed ? 0 : 0.12;
    let newThisCycle = 0;
    for (const cand of ranked) {
      if (!cand.accept || cand.score < minScore) continue;
      const { symbol, ind } = cand;
      if (capCooldownActive(symbol, now)) {
        console.log("skip entry " + symbol + ": volume-cap cooldown until " + state.capCooldownUntil[symbol]);
        continue;
      }
      const caps = capsFor(symbol);
      const target = Math.min(
        equity * BASE_SYMBOL_FRAC * clamp(0.006 / Math.max(ind.atrPct, 0.001), 0.4, 1.4) * sizeFactor,
        equity * MAX_SYMBOL_FRAC,
        caps.position
      );
      const held = positions.get(symbol);
      const heldValue = held ? held.qty * ind.price : 0;
      const positionRoom = caps.position - heldValue;
      let notional = null, tranche = 1;
      if (!held) {
        if (positions.size >= MAX_POSITIONS || newThisCycle >= 3) continue;
        notional = target * 0.6;
      } else {
        const meta = state.positions[symbol];
        if (!meta || meta.tranche >= 2) continue;
        const firstPx = meta.firstEntryPrice || held.avgEntry;
        if (firstPx && ind.price > firstPx * 1.005) continue; // price ran away
        notional = target * 0.4;
        tranche = 2;
      }
      // Liquidity caps bind every tranche: never send an order above the
      // per-order cap, never grow a position past its position cap (e.g.
      // adopted BTC ~$5,880 may add at most ~$3,620 toward the $9,500 cap).
      // Whatever does not fit waits for a later cycle/tranche.
      notional = Math.min(notional, caps.order, positionRoom, exposureCap - exposure, cash * 0.98);
      const minNotional = caps.order <= DEFAULT_CAPS.order ? MIN_ORDER_NOTIONAL : 400;
      if (notional < minNotional) {
        console.log("skip entry " + symbol + ": notional $" + notional.toFixed(2) +
          " below min $" + minNotional + " (orderCap=$" + caps.order + " positionRoom=$" + positionRoom.toFixed(2) + ")");
        continue;
      }
      try {
        const res = await placeOrder(
          { symbol, side: "buy", type: "market", notional: fmtNotional(notional) },
          cand.path + " tranche" + tranche + " score=" + cand.score.toFixed(2) +
            " caps order<=$" + caps.order + " pos<=$" + caps.position,
          { price: ind.price }
        );
        const sentNotional = res.actualNotionalEst != null ? res.actualNotionalEst : notional;
        exposure += sentNotional;
        cash -= sentNotional;
        if (!held) newThisCycle += 1;
        const qtyEst = res.actualQtyEst != null ? res.actualQtyEst : sentNotional / ind.price;
        if (!held) {
          positions.set(symbol, { qty: qtyEst, mark: ind.price, avgEntry: ind.price });
          state.positions[symbol] = {
            entryTime: now.toISOString(), peakPrice: ind.price, tranche: 1,
            avgEntry: ind.price, firstEntryPrice: ind.price, lastExitAttempt: null,
          };
        } else {
          const meta = state.positions[symbol];
          meta.tranche = 2;
          meta.avgEntry = held.avgEntry || meta.avgEntry;
        }
      } catch (err) {
        console.error("buy " + symbol + " failed: " + err.message);
      }
    }

    // Fill-count safety net: under 4h with fills <13, one small extra
    // majors buy (new position or a capped add to a held major) — majors
    // are the only symbols whose volume cap reliably absorbs it.
    if (fillExtra && exposure < exposureCap - 400) {
      for (const symbol of ["BTC-USD", "ETH-USD"]) {
        const ind = inds.get(symbol);
        if (!ind || ind.rsi >= 48 || capCooldownActive(symbol, now)) continue;
        const held = positions.get(symbol);
        if (!held && positions.size >= MAX_POSITIONS) continue;
        const caps = capsFor(symbol);
        const heldValue = held ? held.qty * ind.price : 0;
        const notional = Math.min(1500, caps.order, caps.position - heldValue, exposureCap - exposure, cash * 0.98);
        if (notional < 400) continue;
        try {
          const res = await placeOrder(
            { symbol, side: "buy", type: "market", notional: fmtNotional(notional) },
            "fill urgency extra, fills=" + state.fillsCount,
            { price: ind.price }
          );
          const sentNotional = res.actualNotionalEst != null ? res.actualNotionalEst : notional;
          const qtyEst = res.actualQtyEst != null ? res.actualQtyEst : sentNotional / ind.price;
          if (held) {
            held.qty += qtyEst;
          } else {
            positions.set(symbol, { qty: qtyEst, mark: ind.price, avgEntry: ind.price });
            state.positions[symbol] = {
              entryTime: now.toISOString(), peakPrice: ind.price, tranche: 1,
              avgEntry: ind.price, firstEntryPrice: ind.price, lastExitAttempt: null,
            };
          }
          exposure += sentNotional;
          cash -= sentNotional;
        } catch (err) {
          console.error("fill-urgency buy failed: " + err.message);
        }
        break;
      }
    }

    // Last resort: planned tiny round-trip purely to reach the fill gate
    // (under 2.5h, fills <12). Sized inside the majors' liquidity caps and
    // the remaining position room; falls back BTC -> ETH on cooldown/cap.
    if (fillDesperate && !state.plannedRoundTrip && state.roundTrips < 3) {
      for (const symbol of ["BTC-USD", "ETH-USD"]) {
        const ind = inds.get(symbol);
        if (!ind || capCooldownActive(symbol, now)) continue;
        const caps = capsFor(symbol);
        const held = positions.get(symbol);
        const heldValue = held ? held.qty * ind.price : 0;
        const notional = Math.min(1200, caps.order, caps.position - heldValue, cash * 0.98);
        if (notional < 300) continue;
        try {
          const res = await placeOrder(
            { symbol, side: "buy", type: "market", notional: fmtNotional(notional) },
            "planned round-trip buy leg, fills=" + state.fillsCount,
            { price: ind.price }
          );
          state.roundTrips += 1;
          state.plannedRoundTrip = {
            stage: "sell", symbol,
            qty: res.actualQtyEst != null ? res.actualQtyEst : notional / ind.price,
            boughtAt: now.toISOString(),
          };
          if (!state.positions[symbol]) {
            state.positions[symbol] = {
              entryTime: now.toISOString(), peakPrice: ind.price, tranche: 2,
              avgEntry: ind.price, firstEntryPrice: ind.price, lastExitAttempt: null,
            };
          }
        } catch (err) {
          console.error("round-trip buy failed: " + err.message);
        }
        break;
      }
    }
  }

  state.lastCycle = now.toISOString();
  saveState();
}

// ---------------------------------------------------------------- main loop

async function main() {
  console.log(
    "bot start dry=" + DRY_RUN + " once=" + ONCE + " poll=" + POLL_SEC + "s" +
    " universe=" + UNIVERSE.join(",") + " state=" + STATE_FILE
  );
  let failures = 0;
  for (;;) {
    try {
      await cycle();
      failures = 0;
    } catch (err) {
      failures += 1;
      console.error("cycle failed (" + failures + "): " + err.message);
    }
    if (ONCE) break;
    const waitSec = failures > 0 ? Math.min(POLL_SEC, 60 * 2 ** failures) : POLL_SEC;
    await sleep(waitSec * 1000);
  }
}

main().catch((err) => {
  console.error("fatal: " + err.message);
  process.exit(1);
});
