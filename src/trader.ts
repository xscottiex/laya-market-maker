import { appendFileSync, mkdirSync } from "node:fs";
import { config } from "./config";
import { HlPaperMarket, HlPrints, type Book, type Fill, type Quote, type Side, type TradePrint } from "./hl";
import type { Action, Decision, Model, TradeState } from "./model";
import { Stats } from "./stats";

export interface Regime { suitable: boolean; reasons: string[] }

export interface BlockEvent {
  block: number;
  ts: number;
  mid: number;
  bestBid: number;
  bestAsk: number;
  spreadBps: number;
  /** Market suitability that interval. Unsuitable + enforced = decision stands, quote stands down. */
  regime: Regime;
  decision: { action: Action; probabilities: Record<Action, number>; upIn10: number; latencyMs: number; late: boolean } | null;
  /** The order this interval put on the book. */
  quote: Quote | null;
  /** Maker fills that landed in this interval (aggregated), attached when the prints feed reports them. */
  fill: Fill | null;
  /** Our size known to be resting on the book after this interval's order. */
  resting: { bidQty: number; askQty: number };
  position: { side: "long" | "short" | "flat"; size: number; entryPrice: number | null; unrealizedUsd: number; unrealizedQty: number };
  totals: Totals;
}

/** Per-interval latency: the book read, and read + decide + send end to end. */
export interface Timing { readMs: number; loopMs: number }

export interface Totals {
  blocks: number;
  decisions: number;
  quotes: number;
  fills: number;
  reverted: number;
  lateBlocks: number;
  liquidations: number;
  jevUsd: number;
  gasMon: number;
  gasUsd: number;
  feesUsd: number;
  realizedUsd: number;
  pnlUsd: number;
  pnlQty: number;
  pnlPct: number;
}

interface Resting { side: Side; price: number; size: number; block: number; ahead: number }

/**
 * Every interval: read the Hyperliquid book, ask the model buy or sell, and rest
 * one post-only limit order on that side (a tick inside the touch), replacing
 * whatever we had resting. One request in flight; an interval that arrives while
 * the previous one is still running is emitted as late.
 *
 * Paper only: quotes are simulated and fill when a real taker print crosses
 * their price. There is no gas on Hyperliquid and no exchange fee for makers,
 * so the only bleed is adverse selection, visible in unrealized P&L.
 */
export class Trader {
  readonly history: BlockEvent[] = [];
  private mids: number[] = [];
  private busy = false;
  private lastBook: Book | null = null;
  private trades: HlPrints | null = null;
  /** Orders we know are resting on the book (simulated; negative ids). */
  private orders = new Map<number, Resting>();
  private simId = 0;
  private halted = false;
  /** True once a liquidation halted quoting. The feed keeps serving history, but no new orders go out. */
  get isHalted() {
    return this.halted;
  }

  /** Last interval a decision was attempted on. Intervals inside the cadence window are sat out. */
  private lastDecidedBlock = 0;
  /** Last loop error, so a persistent condition (e.g. an empty book) logs once instead of every interval. */
  private lastError: string | null = null;
  /** Last stand-down reason logged; reset only when the market is suitable again. */
  private lastRegimeMsg: string | null = null;
  private position = { qty: 0, costUsd: 0 }; // signed inventory and its cost basis
  /** Persistent paper-trading stats: calibration outcomes and the equity curve. Survives restarts. */
  readonly stats = new Stats();
  private totals: Totals = { blocks: 0, decisions: 0, quotes: 0, fills: 0, reverted: 0, lateBlocks: 0, liquidations: 0, jevUsd: 0, gasMon: 0, gasUsd: 0, feesUsd: 0, realizedUsd: 0, pnlUsd: 0, pnlQty: 0, pnlPct: 0 };

  constructor(
    private market: HlPaperMarket,
    private model: Model,
    private onEvent: (e: BlockEvent, timing?: Timing) => void,
    private onFill: (block: number, fill: Fill) => void = () => {},
  ) {
    mkdirSync("data", { recursive: true });
  }

  /** Attach the prints feed. Without it `trades` in the state is all zeros and no fills are ever seen. */
  attachTradeFeed() {
    this.trades = new HlPrints();
  }

  async onBlock(block: number) {
    this.totals.blocks++;
    if (this.halted) return; // liquidated: feed stays up, nothing new goes out
    if (block - this.lastDecidedBlock < config.decideEveryNBlocks) return; // relaxed cadence: sit this interval out
    this.lastDecidedBlock = block;
    if (this.busy) {
      this.totals.lateBlocks++;
      if (this.lastBook) this.emit(block, this.lastBook, null, null, this.assessRegime(this.lastBook), true);
      return;
    }
    this.busy = true;
    const t0 = performance.now();
    try {
      const book = await this.market.readBook(block);
      const readMs = performance.now() - t0;
      this.lastBook = book;
      this.mids.push(book.mid);
      if (this.mids.length > 400) this.mids.shift();
      this.trades?.poll(block).then(() => this.harvest()); // off the hot path: fresh prints since the last poll

      const decision = await this.model.decide(this.buildState(block, book));
      if (config.inverse) {
        // Paper experiment: fade every call. Direction, probabilities and upIn10 all mirror.
        decision.action = decision.action === "buy" ? "sell" : "buy";
        const buy = decision.probabilities.buy;
        decision.probabilities = { buy: decision.probabilities.sell, sell: buy, hold: decision.probabilities.hold ?? 0 };
        decision.upIn10 = decision.probabilities.buy;
      }
      const regime = this.assessRegime(book);
      const wanted: Side = decision.action === "sell" ? "sell" : "buy";
      const other: Side = wanted === "buy" ? "sell" : "buy";
      // The position cap can only pick the reducing side. The probabilities still show the model's call.
      const side: Side | null = this.allowed(wanted, book) ? wanted : this.allowed(other, book) ? other : null;
      this.totals.decisions++;
      // Score the model's honesty: resolve after the horizon whether the called direction won.
      this.stats.recordDecision(block, config.horizonBlocks, decision.probabilities.buy, book.mid);
      // Hosted Jev bills per token. Laya runs locally and reports inputTokens 0,
      // so local decisions leave the spend counter at zero.
      this.totals.jevUsd += (decision.inputTokens / 1e6) * config.jevUsdPerMTok;

      let quote: Quote | null = null;
      if (side) {
        if (config.regimeEnforce && !regime.suitable) {
          // Right market, wrong weather: show the call, keep the powder dry, say why.
          if (regime.reasons[0] !== this.lastRegimeMsg) {
            this.lastRegimeMsg = regime.reasons[0] ?? "unsuitable";
            console.error(`block ${block}: stood down (${regime.reasons.join("; ")})`);
          }
        } else {
          decision.action = side;
          const sent = await this.market.send(block, side, config.tradeSize, book, [], side !== wanted);
          quote = sent;
          this.totals.quotes++;
          this.orders.clear(); // the simulated cancel
          // Queue position: size already resting at our price or better, from the live book.
          // We are usually a new best (a tick inside), so this is small — but a stacked level
          // ahead of us eats the first prints before we see a fill.
          const ahead = side === "buy"
            ? book.levels.bids.filter(([p]) => p >= sent.price).reduce((s, [, sz]) => s + sz, 0)
            : book.levels.asks.filter(([p]) => p <= sent.price).reduce((s, [, sz]) => s + sz, 0);
          this.orders.set(--this.simId, { side, price: sent.price, size: sent.size, block, ahead: Math.round(ahead * 100) / 100 });
        }
      }
      this.emit(block, book, decision, quote, regime, false, { readMs: Math.round(readMs), loopMs: Math.round(performance.now() - t0) });
    } catch (e) {
      const msg = (e as Error).message;
      const key = msg.replace(/at block \d+/, "at block #"); // block numbers change; the condition is what matters
      if (key !== this.lastError) {
        this.lastError = key;
        console.error(`block ${block}:`, msg, "(repeats silenced until it clears)");
      }
    } finally {
      this.busy = false;
    }
  }

  /** After each prints poll: simulate fills of our resting orders against the new prints. */
  private harvest() {
    if (!this.trades) return;
    const fills = this.simFills(this.trades.drainPrints());
    if (!fills.length) return;
    const byBlock = new Map<number, Fill[]>();
    for (const f of fills) {
      this.applyFill(f);
      const b = (f as Fill & { block: number }).block;
      byBlock.set(b, [...(byBlock.get(b) ?? []), f]);
    }
    for (const [block, fs] of byBlock) {
      const fill = aggregate(fs);
      // Fills usually land on an interval that emitted no event of its own (skipped by the
      // cadence, or a late hold). Pin the fill to that interval's event when it exists,
      // otherwise to the latest event, so the tape and the SSE `fill` message always
      // reference an interval the dashboard is showing.
      const e = this.history.find((h) => h.block === block) ?? this.history.at(-1);
      if (!e) continue;
      e.fill = fill;
      this.onFill(e.block, fill);
    }
  }

  /**
   * A simulated order placed at interval N is on the book from N+1. A taker sell printing at or below
   * our bid (or a taker buy at or above our ask) first eats through whatever size was ahead of us
   * in the queue; only the remainder fills us, up to our remaining size.
   */
  private simFills(prints: TradePrint[]): (Fill & { block: number })[] {
    const out: (Fill & { block: number })[] = [];
    for (const p of prints) {
      for (const [id, o] of this.orders) {
        if (p.block <= o.block || o.size <= 0) continue;
        const hit = o.side === "buy" ? p.side === "sell" && p.price <= o.price : p.side === "buy" && p.price >= o.price;
        if (!hit) continue;
        let remaining = p.size;
        if (o.ahead > 0) {
          const eaten = Math.min(o.ahead, remaining);
          o.ahead = Math.round((o.ahead - eaten) * 100) / 100;
          remaining = Math.round((remaining - eaten) * 100) / 100;
          if (remaining <= 1e-9) continue;
        }
        const size = Math.min(o.size, remaining);
        o.size = Math.round((o.size - size) * 100) / 100;
        if (o.size <= 1e-9) this.orders.delete(id);
        out.push({ side: o.side, size, price: o.price, txHash: null, orderId: id, simulated: true, block: p.block });
      }
    }
    return out;
  }

  private restingQty(side: Side) {
    let qty = 0;
    for (const o of this.orders.values()) if (o.side === side) qty += o.size;
    return qty;
  }

  /** Would this order keep us inside the cap — and would it add to a position the tape already runs against? Flat starts are always allowed; the model picks. */
  private allowed(side: Side, book: Book) {
    const size = config.tradeSize;
    const exposure = side === "buy" ? this.position.qty + this.restingQty("buy") + size : this.position.qty - this.restingQty("sell") - size;
    if (Math.abs(exposure) > config.maxPosition) return false;
    const t = this.trendBps(book);
    if (this.position.qty > 0 && t < -config.trendMaxBps) return false; // long into a falling tape: don't add
    if (this.position.qty < 0 && t > config.trendMaxBps) return false; // short into a rally: don't add
    return true;
  }

  /** Return over the trend window in bps, from the mids we have seen. Zero while warming up. */
  private trendBps(book: Book) {
    const m = this.mids, n = m.length, k = config.trendLookback;
    return n > k ? ((book.mid - m[n - 1 - k]!) / m[n - 1 - k]!) * 10_000 : 0;
  }

  /** Structural suitability: tight spread, real depth on both sides. Trend is handled by the position gate. */
  private assessRegime(book: Book): Regime {
    const reasons: string[] = [];
    if (book.spreadBps > config.spreadMaxBps) reasons.push(`spread ${book.spreadBps}bps over ${config.spreadMaxBps}`);
    const bidDepth = book.levels.bids.reduce((s, [, sz]) => s + sz, 0);
    const askDepth = book.levels.asks.reduce((s, [, sz]) => s + sz, 0);
    if (bidDepth < config.minDepthQty) reasons.push(`bid depth ${Math.round(bidDepth)} under ${config.minDepthQty}`);
    if (askDepth < config.minDepthQty) reasons.push(`ask depth ${Math.round(askDepth)} under ${config.minDepthQty}`);
    return { suitable: reasons.length === 0, reasons };
  }

  private buildState(block: number, book: Book): TradeState {
    const m = this.mids, n = m.length, H = config.horizonBlocks;
    const ret = (k: number) => (n > k ? ((m[n - 1]! - m[n - 1 - k]!) / m[n - 1 - k]!) * 10_000 : 0);
    const sampled = m.slice(-H).filter((_, i, a) => (a.length - 1 - i) % 5 === 0); // every 5th interval, newest included
    const lvl = (l: [number, number]) => `${l[0].toFixed(3)} x ${round(l[1], 2)}`;
    const empty = { count: 0, buyQty: 0, sellQty: 0, cvdQty: 0, vwap: null, lastPrice: null, lastSide: null };
    const depth: TradeState["depth"] = {};
    for (const [k, v] of Object.entries(book.depthBps)) depth[k + "bps"] = { bid: round(v.bid, 2), ask: round(v.ask, 2) };
    return {
      market: "HYPE-PERP",
      block,
      horizonBlocks: H,
      blockMs: config.feedIntervalMs,
      mid: book.mid,
      spreadBps: round(book.spreadBps, 2),
      bookImbalance: round(book.imbalance, 3),
      depth,
      book: { bids: book.levels.bids.map(lvl), asks: book.levels.asks.map(lvl) },
      returnsBps: { last1: round(ret(1), 2), last5: round(ret(5), 2), last20: round(ret(20), 2), last100: round(ret(100), 2) },
      recentMids: sampled.map((x) => x.toFixed(3)).join(" "),
      trades: this.trades ? this.trades.summary(H, block) : empty,
      recentTrades: (this.trades?.recent(10) ?? []).map((t) => `${t.block} ${t.side} ${round(t.size, 2)} @ ${t.price.toFixed(3)}`),
      allowed: { buy: this.allowed("buy", book), sell: this.allowed("sell", book) },
    };
  }

  private applyFill(f: Fill) {
    if (f.size <= 0) return;
    // Maker fee on the full notional, paid on every fill whether it opens or closes.
    this.totals.feesUsd += f.size * f.price * (config.makerFeeBps / 10_000);
    const signed = f.side === "buy" ? f.size : -f.size;
    const p = this.position;
    if (p.qty === 0 || Math.sign(p.qty) === Math.sign(signed)) {
      p.costUsd += signed * f.price; // adding to position
    } else {
      const closing = Math.min(Math.abs(signed), Math.abs(p.qty)) * Math.sign(signed);
      const entry = p.costUsd / p.qty;
      this.totals.realizedUsd += -closing * (f.price - entry); // closing part realizes pnl
      p.costUsd += closing * entry;
      const remainder = signed - closing;
      p.costUsd += remainder * f.price; // any flip opens the other way
    }
    p.qty += signed;
    if (Math.abs(p.qty) < 1e-9) { p.qty = 0; p.costUsd = 0; }
    this.totals.fills++;
  }

  private entryPrice() { return this.position.qty ? this.position.costUsd / this.position.qty : null; }
  private unrealizedUsd(mid: number) { return this.position.qty ? this.position.qty * (mid - this.entryPrice()!) : 0; }

  private emit(block: number, book: Book, decision: Decision | null, quote: Quote | null, regime: Regime, late: boolean, timing?: Timing) {
    this.lastError = null; // the loop is healthy again; future errors get logged once more
    if (regime.suitable) this.lastRegimeMsg = null; // suitable again; future stand-downs get logged once more
    const t = this.totals;
    const closeOut = () => {
      const u = this.unrealizedUsd(book.mid);
      t.pnlUsd = t.realizedUsd + u - t.gasUsd - t.feesUsd;
      t.pnlQty = t.pnlUsd / book.mid;
      t.pnlPct = (t.pnlUsd / config.bankrollUsd) * 100;
      return u;
    };
    let unrealized = closeOut();
    let size = Math.abs(this.position.qty);
    // Liquidation: equity (bankroll + P&L) at or below maintenance margin on the position.
    // Live, the exchange force-closes at mark plus a taker fee; paper does the same, then halts
    // quoting. History keeps serving with the cratered P&L so the dashboard shows exactly why.
    if (!this.halted && size > 0 && config.bankrollUsd + t.pnlUsd <= size * book.mid * config.maintMarginFrac) {
      const closingSide: Side = this.position.qty > 0 ? "sell" : "buy";
      const liqSize = size;
      this.applyFill({ side: closingSide, size: liqSize, price: book.mid, txHash: null, orderId: -999, simulated: true });
      // applyFill charged the maker fee; a forced close pays the taker fee instead.
      t.feesUsd += liqSize * book.mid * ((config.liqTakerFeeBps - config.makerFeeBps) / 10_000);
      t.liquidations++;
      this.halted = true;
      unrealized = closeOut();
      size = 0;
      console.error(`LIQUIDATED at block ${block}: equity $${(config.bankrollUsd + t.pnlUsd).toFixed(2)} below maintenance on ${liqSize} — quoting halted`);
    }
    // Settle calibration outcomes whose horizon has passed, using the nearest
    // recorded mid at/after each target block. Skipped intervals have no event,
    // so the lookup walks forward to the next one that does. Equity is recorded
    // after any liquidation so the curve shows the crater.
    this.stats.settle(
      block,
      (b) => {
        for (const h of this.history) if (h.block >= b) return h.mid;
        return null;
      },
      book.mid,
    );
    if (!late) {
      this.stats.recordEquity({
        t: Date.now(),
        b: block,
        e: Math.round((config.bankrollUsd + t.pnlUsd) * 100) / 100,
        r: round(t.realizedUsd, 4),
        f: round(t.feesUsd, 4),
        n: round(t.pnlUsd, 4),
      });
    }
    const event: BlockEvent = {
      block, ts: Date.now(), mid: book.mid, bestBid: book.bid, bestAsk: book.ask, spreadBps: round(book.spreadBps, 2), regime,
      decision: late
        ? { action: "hold", probabilities: { buy: 0, sell: 0, hold: 1 }, upIn10: 0.5, latencyMs: 0, late: true }
        : decision && { action: decision.action, probabilities: decision.probabilities, upIn10: decision.upIn10, latencyMs: Math.round(decision.latencyMs), late: false },
      quote,
      fill: null,
      resting: { bidQty: round(this.restingQty("buy"), 2), askQty: round(this.restingQty("sell"), 2) },
      position: {
        side: this.position.qty > 0 ? "long" : this.position.qty < 0 ? "short" : "flat",
        size, entryPrice: this.entryPrice(), unrealizedUsd: round(unrealized, 4), unrealizedQty: round(unrealized / book.mid, 4),
      },
      totals: { ...t, jevUsd: round(t.jevUsd, 6), gasMon: round(t.gasMon, 6), gasUsd: round(t.gasUsd, 6), feesUsd: round(t.feesUsd, 4), realizedUsd: round(t.realizedUsd, 4), pnlUsd: round(t.pnlUsd, 4), pnlQty: round(t.pnlQty, 4), pnlPct: round(t.pnlPct, 3) },
    };
    this.history.push(event);
    if (this.history.length > config.historySize) this.history.shift();
    appendFileSync("data/events.jsonl", JSON.stringify(event) + "\n");
    this.onEvent(event, timing);
  }
}

/** Several fills in one interval become one: total size, size-weighted price, the side with more size. */
function aggregate(fills: Fill[]): Fill {
  const buy = fills.filter((f) => f.side === "buy").reduce((s, f) => s + f.size, 0);
  const sell = fills.filter((f) => f.side === "sell").reduce((s, f) => s + f.size, 0);
  const side: Side = buy >= sell ? "buy" : "sell";
  const same = fills.filter((f) => f.side === side);
  const size = same.reduce((s, f) => s + f.size, 0);
  const price = same.reduce((s, f) => s + f.size * f.price, 0) / size;
  return { side, size: round(size, 4), price, txHash: same[0]!.txHash, orderId: same[0]!.orderId, simulated: same[0]!.simulated };
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;
