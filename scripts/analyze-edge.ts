import { readFileSync, existsSync } from "node:fs";

/**
 * Edge analysis over saved backtest decisions (data/backtest-decisions.jsonl).
 * Scores the normal side AND the fade (opposite) side, plus drift attribution:
 * what buy-and-hold did over the same stretch, so a trend can't masquerade as skill.
 *
 * Usage: bun run scripts/analyze-edge.ts
 * Verdicts print as EDGE: YES / EDGE: NO for both directions.
 */
const path = "data/backtest-decisions.jsonl";
if (!existsSync(path)) {
  console.log("no decisions logged yet — run scripts/backtest-candles.ts first");
  process.exit(1);
}
const rows = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { t: number; close: number; buyP: number; up: boolean });

function score(flips: boolean) {
  let hits = 0;
  const bands: Record<string, { n: number; hits: number }> = {};
  for (const r of rows) {
    const calledUp = flips ? r.buyP < 0.5 : r.buyP >= 0.5;
    const hit = calledUp === r.up;
    if (hit) hits++;
    const conf = flips ? 1 - r.buyP : r.buyP;
    const band = `${Math.floor(conf * 20) * 5}-${Math.floor(conf * 20) * 5 + 5}`;
    bands[band] = bands[band] ?? { n: 0, hits: 0 };
    bands[band]!.n++;
    if (hit) bands[band]!.hits++;
  }
  const acc = rows.length ? hits / rows.length : 0;
  const z = rows.length ? ((hits - rows.length * 0.5) / Math.sqrt(rows.length * 0.25)) : 0;
  return { n: rows.length, hits, acc, z, bands };
}

function verdict(label: string, s: { n: number; acc: number; z: number }) {
  let v: string;
  if (s.n < 50) v = "UNCLEAR (too few samples)";
  else if (s.z > 1.64 && s.acc > 0.52) v = "EDGE: YES";
  else if (s.acc <= 0.5) v = "EDGE: NO";
  else v = "UNCLEAR (leans right, not significant)";
  console.log(`${label}: n=${s.n} acc=${s.acc.toFixed(3)} z=${s.z.toFixed(2)} -> ${v}`);
}

const drift = (rows[rows.length - 1]!.close - rows[0]!.close) / rows[0]!.close;
console.log(`${rows.length} decisions, market drift ${drift >= 0 ? "+" : ""}${(drift * 100).toFixed(2)}% over the stretch`);
verdict("normal (follow Laya) ", score(false));
verdict("inverse (fade Laya)   ", score(true));
console.log("\ncalibration (normal direction):");
const s = score(false);
for (const k of Object.keys(s.bands).sort()) console.log(`  ${k}%: ${(s.bands[k]!.hits / s.bands[k]!.n).toFixed(2)} (n=${s.bands[k]!.n})`);
