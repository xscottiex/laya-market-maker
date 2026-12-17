import { config } from "./config";

export interface Book {
  block: number;
  bid: number;
  ask: number;
  mid: number;
  spreadBps: number;
  /** (bidDepth - askDepth) / (bidDepth + askDepth) within 1% of mid. -1..1 */
  imbalance: number;
  /** Top 5 levels each side, best first: [price, size]. */
  levels: { bids: [number, number][]; asks: [number, number][] };
  /** Cumulative base-asset depth within N bps of mid, per side. */
  depthBps: { [band: string]: { bid: number; ask: number } };
}

export type Side = "buy" | "sell";

/**
 * This interval's order. Paper only for now: `sim` orders rest one interval and
 * fill when a real print crosses their price. Live Hyperliquid orders come later.
 */
export interface Quote {
  side: Side;
  price: number; // quote currency per HYPE
  size: number; // HYPE
  txHash: null;
  gasMon: number; // always 0 on Hyperliquid: no gas, and paper spends nothing
  cancel: number[]; // resting sim ids this interval's order replaces
  status: "sim";
  orderId: number | null;
  capped: boolean;
}

/** A maker fill: someone hit one of our resting orders. */
export interface Fill {
  side: Side;
  size: number;
  price: number;
  txHash: string | null; // the taker's transaction (real prints carry it)
  orderId: number;
  simulated: boolean;
}

export interface QuoteResult { block: number; quote: Quote; canceled: number[] }

interface L2Level { px: string; sz: string; n: number }
interface L2Book { levels: [L2Level[], L2Level[]] }
interface HlPrint { coin: string; side: "A" | "B"; px: string; sz: string; time: number; hash: string }

async function info<T>(body: unknown): Promise<T> {
  const res = await fetch(`${config.hlApiUrl}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`hyperliquid info ${res.status}`);
  return (await res.json()) as T;
}

/** Read the live book and shape it exactly like the trader expects. */
export async function readBook(block: number): Promise<Book> {
  const raw = await info<L2Book>({ type: "l2Book", coin: config.hlCoin });
  const bids: [number, number][] = raw.levels[0].slice(0, 5).map((l) => [Number(l.px), Number(l.sz)]);
  const asks: [number, number][] = raw.levels[1].slice(0, 5).map((l) => [Number(l.px), Number(l.sz)]);
  if (!bids.length || !asks.length) throw new Error(`empty book side at block ${block} (bids=${bids.length} asks=${asks.length})`);
  const bid = bids[0]![0], ask = asks[0]![0];
  const mid = (bid + ask) / 2;
  const depth = (levels: [number, number][], bps: number) => {
    const lim = mid * (bps / 1e4);
    return levels.reduce((s, [p, sz]) => (Math.abs(p - mid) <= lim ? s + sz : s), 0);
  };
  const depthBps: Book["depthBps"] = {};
  for (const band of [10, 25, 50]) depthBps[String(band)] = { bid: depth(bids, band), ask: depth(asks, band) };
  const near = (levels: [number, number][]) =>
    levels.reduce((s, [p, sz]) => (Math.abs(p - mid) / mid <= 0.01 ? s + sz : s), 0);
  const b = near(bids), a = near(asks);
  return {
    block, bid, ask, mid,
    spreadBps: Math.round(((ask - bid) / mid) * 1e6) / 100,
    imbalance: b + a > 0 ? Math.round(((b - a) / (b + a)) * 1000) / 1000 : 0,
    levels: { bids, asks },
    depthBps,
  };
}

export interface TradePrint { block: number; price: number; size: number; side: "buy" | "sell" }

/**
 * Taker prints from the public API. `poll` tags fresh prints with the current
 * block; the trader's normal dry-run logic fills sim orders off them.
 * Hyperliquid marks the resting side: "A" (ask lifted) means the taker bought.
 */
export class HlPrints {
  private prints: TradePrint[] = [];
  private fresh: TradePrint[] = [];
  private lastTime = 0;

  async poll(block: number): Promise<void> {
    try {
      const raw = await info<HlPrint[]>({ type: "recentTrades", coin: config.hlCoin });
      const rows = raw.filter((t) => t.time > this.lastTime).reverse(); // oldest first
      for (const t of rows) {
        this.lastTime = Math.max(this.lastTime, t.time);
        const p = { block, price: Number(t.px), size: Number(t.sz), side: (t.side === "A" ? "buy" : "sell") as "buy" | "sell" };
        this.prints.push(p);
        this.fresh.push(p);
      }
      if (this.prints.length > 500) this.prints.splice(0, this.prints.length - 500);
    } catch {
      // a failed poll just means no new prints this interval; next one retries
    }
  }

  summary(horizon: number, current: number) {
    const win = this.prints.filter((p) => p.block > current - horizon);
    let buyQty = 0, sellQty = 0, notional = 0;
    for (const p of win) {
      if (p.side === "buy") buyQty += p.size; else sellQty += p.size;
      notional += p.size * p.price;
    }
    const vol = buyQty + sellQty;
    const last = win[win.length - 1];
    return {
      count: win.length, buyQty, sellQty, cvdQty: buyQty - sellQty,
      vwap: vol > 0 ? notional / vol : null,
      lastPrice: last ? last.price : null, lastSide: last ? last.side : null,
    };
  }

  recent(n: number): TradePrint[] {
    return this.prints.slice(-n);
  }

  drainPrints(): TradePrint[] {
    const out = this.fresh;
    this.fresh = [];
    return out;
  }
}

/**
 * Paper market on the live Hyperliquid book. Reads are real; orders are
 * simulated (rest one interval, fill when a real print crosses their price).
 * Live orders need a wallet + signatures and are not implemented yet.
 */
export class HlPaperMarket {
  readonly wallet = null;
  readonly margin = { mon: 0, usdc: 0 };
  readonly address: string | null = null;
  private simId = 0;

  async readBook(block: number): Promise<Book> {
    return readBook(block);
  }

  /** Where this interval's order rests: one tick inside the touch, never crossing. */
  quotePrice(side: Side, book: Book): number {
    const tick = config.quoteInsideTicks * 0.001; // HYPE tick is 0.001
    let p = side === "buy" ? book.bid + tick : book.ask - tick;
    if (side === "buy" && p >= book.ask) p = book.bid;
    if (side === "sell" && p <= book.bid) p = book.ask;
    return Math.round(p * 1000) / 1000;
  }

  async send(block: number, side: Side, size: number, book: Book, _cancel: number[], capped: boolean): Promise<Quote> {
    void block;
    return { side, price: this.quotePrice(side, book), size, txHash: null, gasMon: 0, cancel: [], status: "sim", orderId: null, capped };
  }

  async pollPending(_block: number): Promise<QuoteResult[]> {
    return [];
  }

  async refresh(): Promise<void> {}
}
