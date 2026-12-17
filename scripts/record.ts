import { appendFileSync } from "node:fs";
import { config } from "../src/config";

/**
 * Live recorder for the proper backtest: every interval it saves the real book
 * (top 10 levels each side) plus all fresh taker prints to data/record-*.jsonl.
 * A later replay script will feed these exact days through the same trader code —
 * same fills, same queue, same fees, same liquidation logic.
 *
 * Usage: bun run scripts/record.ts   (leave it running; ~50 MB per day)
 */
const day = new Date().toISOString().slice(0, 10);
const out = `data/record-${day}.jsonl`;
let block = 0;
let lastPrintTime = 0;

async function snap() {
  const [bookRes, printsRes] = await Promise.all([
    fetch(`${config.hlApiUrl}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "l2Book", coin: config.hlCoin }),
    }),
    fetch(`${config.hlApiUrl}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "recentTrades", coin: config.hlCoin }),
    }),
  ]);
  if (!bookRes.ok || !printsRes.ok) throw new Error(`info ${bookRes.status}/${printsRes.status}`);
  const book = (await bookRes.json()) as { levels: { px: string; sz: string }[][] };
  const prints = (await printsRes.json()) as { side: string; px: string; sz: string; time: number; hash: string }[];
  const fresh = prints.filter((p) => p.time > lastPrintTime);
  for (const p of prints) lastPrintTime = Math.max(lastPrintTime, p.time);
  appendFileSync(
    out,
    JSON.stringify({
      t: Date.now(),
      b: block++,
      bids: book.levels[0].slice(0, 10).map((l) => [Number(l.px), Number(l.sz)]),
      asks: book.levels[1].slice(0, 10).map((l) => [Number(l.px), Number(l.sz)]),
      prints: fresh.map((p) => ({ side: p.side, px: Number(p.px), sz: Number(p.sz), time: p.time, hash: p.hash })),
    }) + "\n",
  );
}

console.log(`recording ${config.hlCoin} book + prints -> ${out} every ${config.feedIntervalMs}ms`);
setInterval(async () => {
  try {
    await snap();
  } catch (e) {
    console.error("record miss:", (e as Error).message);
  }
}, config.feedIntervalMs);
