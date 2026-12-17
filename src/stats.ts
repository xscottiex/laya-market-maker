import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

export interface EquityPoint { t: number; b: number; e: number; r: number; f: number; n: number }
export interface CalibBucket { lo: number; hi: number; n: number; hits: number; acc: number }

const BUCKET = 0.05;
const MAX_KEEP = 20000;

/** Persistent stats: resolved calibration outcomes and the equity curve live in
 *  data/*.jsonl, so restarts keep everything. Only in-flight (unresolved) calibration
 *  records are lost on a restart — at most one horizon window (~3 min). */
export class Stats {
  private pending: { resolveAt: number; p: number; midThen: number }[] = [];
  private resolved: { p: number; hit: boolean }[] = [];
  private curve: EquityPoint[] = [];

  constructor(private dir = "data") {
    mkdirSync(dir, { recursive: true });
    for (const line of readLines(`${dir}/calibration.jsonl`)) {
      try {
        const o = JSON.parse(line);
        if (typeof o.p === "number" && typeof o.hit === "boolean") this.resolved.push(o);
      } catch { /* a torn last line after a crash is skipped */ }
    }
    for (const line of readLines(`${dir}/equity.jsonl`)) {
      try {
        const o = JSON.parse(line);
        if (typeof o.e === "number" && typeof o.b === "number") this.curve.push(o as EquityPoint);
      } catch { /* same */ }
    }
  }

  /** A model decision; resolved once the horizon passes. */
  recordDecision(block: number, horizon: number, probBuy: number, midThen: number) {
    this.pending.push({ resolveAt: block + horizon, p: Math.round(probBuy * 1000) / 1000, midThen });
  }

  /** Resolve everything due using the nearest recorded mid at/after each target block. */
  settle(currentBlock: number, midAt: (b: number) => number | null, fallbackMid: number) {
    const still: typeof this.pending = [];
    for (const p of this.pending) {
      if (p.resolveAt > currentBlock) {
        still.push(p);
        continue;
      }
      const mid = midAt(p.resolveAt) ?? fallbackMid;
      const hit = mid > p.midThen;
      this.resolved.push({ p: p.p, hit });
      if (this.resolved.length > MAX_KEEP) this.resolved.splice(0, this.resolved.length - MAX_KEEP);
      appendFileSync(`${this.dir}/calibration.jsonl`, JSON.stringify({ t: Date.now(), p: p.p, hit }) + "\n");
    }
    this.pending = still;
  }

  recordEquity(point: EquityPoint) {
    this.curve.push(point);
    if (this.curve.length > MAX_KEEP) this.curve.splice(0, this.curve.length - MAX_KEEP);
    appendFileSync(`${this.dir}/equity.jsonl`, JSON.stringify(point) + "\n");
  }

  /** Calibration buckets over confidence (mirrored so sell calls count too):
   *  a 0.40 buy call is a 0.60 sell call; a hit means the called direction won. */
  calibration(): { buckets: CalibBucket[]; n: number; hits: number; acc: number; pending: number } {
    const buckets = new Map<string, { lo: number; hi: number; n: number; hits: number }>();
    for (let lo = 0.5; lo < 1; lo += BUCKET) {
      const k = lo.toFixed(2);
      buckets.set(k, { lo, hi: Math.round((lo + BUCKET) * 100) / 100, n: 0, hits: 0 });
    }
    let n = 0, hits = 0;
    for (const r of this.resolved) {
      const conf = r.p >= 0.5 ? r.p : 1 - r.p;
      const hit = r.p >= 0.5 ? r.hit : !r.hit;
      const lo = Math.min(0.95, Math.floor(conf / BUCKET) * BUCKET);
      const b = buckets.get(lo.toFixed(2))!;
      b.n++;
      if (hit) b.hits++;
      n++;
      if (hit) hits++;
    }
    return {
      buckets: [...buckets.values()].map((b) => ({ ...b, acc: b.n ? b.hits / b.n : 0 })),
      n, hits, acc: n ? hits / n : 0, pending: this.pending.length,
    };
  }

  equitySeries(): EquityPoint[] {
    return this.curve.slice(-5000);
  }
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim().length > 0);
}
