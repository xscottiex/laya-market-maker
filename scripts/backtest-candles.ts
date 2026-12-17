import { appendFileSync } from "node:fs";
import { config } from "../src/config";
import { LayaModel, type TradeState } from "../src/model";

/**
 * Quick direction backtest: past HYPE 1-minute candles through the real LayaModel.
 * Answers ONLY whether Laya calls direction better than a coin flip.
 *
 * What is real here: past prices, Laya itself, the exact TradeState shape and question.
 * What is faked: the book (neutral placeholder levels, zero imbalance), taker split
 * (candles carry no buy/sell split, so CVD is zero), prints (none). Fills, queue,
 * spread capture and fees are NOT modeled — that is what the live recorder is for.
 *
 * Usage: bun run scripts/backtest-candles.ts [days=1] [step=10] [horizonCandles=3]
 * Verdict prints at the end: EDGE: YES / EDGE: NO / UNCLEAR.
 */
const days = Number(process.argv[2] ?? 1);
const step = Number(process.argv[3] ?? 10);
const horizon = Number(process.argv[4] ?? 3);

interface Candle { t: number; o: string; h: string; l: string; c: string; v: string; n: number }

async function candles(): Promise<Candle[]> {
  const end = Date.now();
  const start = end - days * 86400_000;
  const res = await fetch(`${config.hlApiUrl}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: config.hlCoin, interval: "1m", startTime: start, endTime: end } }),
  });
  if (!res.ok) throw new Error(`candles ${res.status}`);
  const all = (await res.json()) as Candle[];
  return all.sort((a, b) => a.t - b.t);
}

function stateAt(closes: number[], vols: number[], counts: number[], i: number): TradeState {
  const n = i + 1;
  const ret = (k: number) => (n > k ? ((closes[i]! - closes[i - k]!) / closes[i - k]!) * 10_000 : 0);
  const sampled = closes.slice(Math.max(0, n - 100)).filter((_, j, a) => (a.length - 1 - j) % 5 === 0);
  const mid = closes[i]!;
  // Neutral placeholders: candles carry no book, so bid/ask sit symmetric around mid
  // at a typical HYPE spread and depth is symmetric. Documented limitation, not a fill sim.
  const spread = 0.0001; // ~0.13 bps
  return {
    market: "HYPE-PERP",
    block: i,
    horizonBlocks: 100,
    blockMs: 60_000,
    mid,
    spreadBps: 1.3,
    bookImbalance: 0,
    depth: { "10bps": { bid: 200, ask: 200 }, "25bps": { bid: 600, ask: 600 }, "50bps": { bid: 1500, ask: 1500 } },
    book: {
      bids: [`${(mid * (1 - spread / 2)).toFixed(3)} x 120`],
      asks: [`${(mid * (1 + spread / 2)).toFixed(3)} x 120`],
    },
    returnsBps: { last1: ret(1), last5: ret(5), last20: ret(20), last100: ret(100) },
    recentMids: sampled.map((x) => x.toFixed(3)).join(" "),
    trades: { count: counts[i] ?? 0, buyQty: (vols[i] ?? 0) / 2, sellQty: (vols[i] ?? 0) / 2, cvdQty: 0, vwap: mid, lastPrice: mid, lastSide: null },
    recentTrades: [],
    allowed: { buy: true, sell: true },
  };
}

const all = await candles();
console.log(`${all.length} 1m candles for ${config.hlCoin} over ~${days}d`);
const closes = all.map((c) => Number(c.c));
const vols = all.map((c) => Number(c.v));
const counts = all.map((c) => c.n);
const model = new LayaModel();
console.log(`model=${model.name} step=${step} horizon=${horizon} candles`);
const logPath = "data/backtest-decisions.jsonl";

let n = 0, hits = 0, skipped = 0;
let confSum = 0;
const cal: Record<string, { n: number; hits: number }> = {};
for (let i = 100; i + horizon < closes.length; i += step) {
  const st = stateAt(closes, vols, counts, i);
  let d;
  try {
    d = await model.decide(st);
  } catch (e) {
    skipped++;
    continue;
  }
  const buyP = d.probabilities.buy;
  const up = closes[i + horizon]! > closes[i]!;
  const calledUp = buyP >= 0.5;
  const hit = calledUp === up;
  n++;
  if (hit) hits++;
  confSum += calledUp ? buyP : 1 - buyP;
  appendFileSync(logPath, JSON.stringify({ t: all[i]!.t, close: closes[i], buyP: Math.round(buyP * 1000) / 1000, up }) + "\n");
  const band = `${Math.floor((calledUp ? buyP : 1 - buyP) * 20) * 5}-${Math.floor((calledUp ? buyP : 1 - buyP) * 20) * 5 + 5}`;
  cal[band] = cal[band] ?? { n: 0, hits: 0 };
  cal[band]!.n++;
  if (hit) cal[band]!.hits++;
  if (n % 25 === 0) console.log(`  ${n} calls, acc ${(hits / n).toFixed(3)} so far...`);
}

const acc = n ? hits / n : 0;
const avgConf = n ? confSum / n : 0;
// One-sided binomial z-test vs coin flip.
const z = n ? (hits - n * 0.5) / Math.sqrt(n * 0.25) : 0;
console.log(`\nresolved ${n} calls (${skipped} skipped on timeout), accuracy ${acc.toFixed(3)}, avg confidence ${avgConf.toFixed(3)}, z=${z.toFixed(2)}`);
console.log("calibration (called -> actual):");
for (const k of Object.keys(cal).sort()) console.log(`  ${k}%: ${(cal[k]!.hits / cal[k]!.n).toFixed(2)} (n=${cal[k]!.n})`);

let verdict: string;
if (n < 50) verdict = "UNCLEAR (too few samples — run more days)";
else if (z > 1.64 && acc > 0.52) verdict = "EDGE: YES — Laya beats a coin flip with significance";
else if (acc <= 0.5) verdict = "EDGE: NO — no better than guessing on this data";
else verdict = "UNCLEAR (leans right but not significant — run more days)";
console.log(`\nVERDICT: ${verdict}`);
console.log("NOTE: direction only. Fills, queue, spread capture, fees and funding are NOT in this test — that is what the live recorder is for.");
