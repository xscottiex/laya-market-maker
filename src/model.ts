import { experimental_evaluate } from "ai";
import { typeSafeAi } from "@ai-sdk/typesafe-ai";
import { config } from "./config";

/** Models answer buy or sell. `hold` only appears on late blocks (no decision was made). */
export type Action = "buy" | "sell" | "hold";

/** What the model sees. Compact, relative, human-readable. */
export interface TradeState {
  market: "HYPE-PERP";
  block: number;
  horizonBlocks: number; // the question is about the move over this many blocks
  blockMs: number;
  mid: number;
  spreadBps: number;
  bookImbalance: number; // -1 (all asks) .. 1 (all bids), within 1% of mid
  /** Cumulative resting HYPE within 10/25/50 bps of mid, per side. */
  depth: { [band: string]: { bid: number; ask: number } };
  /** Top 5 levels each side, best first, as "price x size". */
  book: { bids: string[]; asks: string[] };
  returnsBps: { last1: number; last5: number; last20: number; last100: number };
  recentMids: string; // oldest..newest, sampled every 5 blocks over the horizon, space separated
  /** Taker prints over the last `horizonBlocks`. cvdQty = taker buy volume - taker sell volume. */
  trades: { count: number; buyQty: number; sellQty: number; cvdQty: number; vwap: number | null; lastPrice: number | null; lastSide: "buy" | "sell" | null };
  recentTrades: string[]; // newest last, "block side size @ price"
  allowed: { buy: boolean; sell: boolean };
}

export interface Decision {
  action: Action;
  probabilities: Record<Action, number>;
  upIn10: number;
  latencyMs: number;
  inputTokens: number;
}

export interface Model {
  readonly name: string;
  decide(state: TradeState): Promise<Decision>;
}

const QUESTIONS = {
  direction: {
    type: "choice",
    instructions: {
      question: "Will HYPE be higher or lower than the current mid after `horizonBlocks` more intervals?",
      goal: "Make markets on the HYPE perp on Hyperliquid. Intervals are a couple of seconds; `horizonBlocks` is the horizon. Every interval one post-only limit order goes on the side you pick, just inside the touch, replacing the previous one. It never crosses, so we earn `spreadBps` rather than pay it. There is no gas and no maker fee. The cost is adverse selection: a taker fills us exactly when the market is about to run the other way. Pick the side whose inventory you want to be holding `horizonBlocks` from now.",
      timing: "The order rests on the book from the next interval until it is replaced, cancelled or filled. It fills only when a taker crosses it: a bid is filled by a taker sell, an ask by a taker buy. Most intervals do not fill.",
      inputs: "Taker flow is the strongest signal: `trades.cvdQty` (taker buys minus taker sells over the horizon), `trades.lastSide` and `recentTrades` show who is hitting the book, and therefore who would hit us. `depth` and `book` show resting liquidity per side at several distances from mid; thin depth on one side means price moves easily that way. `returnsBps` and `recentMids` show the path over the horizon. A wide `spreadBps` means more edge per fill. If `allowed.buy` is false the order goes on the sell side regardless, and vice versa.",
    },
    criteria: {
      buy: "Post a bid: mid more likely to be higher after `horizonBlocks` intervals. A fill here leaves us long HYPE, bought below mid.",
      sell: "Post an ask: mid more likely to be lower after `horizonBlocks` intervals. A fill here leaves us short HYPE, sold above mid.",
    },
  },
} as const;

/** Real Jev via the AI SDK. Swap-in is the MODEL env var. */
export class JevModel implements Model {
  readonly name = config.jevModelId;
  private model = typeSafeAi.evaluationModel(config.jevModelId);

  async decide(state: TradeState): Promise<Decision> {
    const t0 = performance.now();
    const r = await experimental_evaluate({ model: this.model, state: state as any, questions: QUESTIONS, maxRetries: 0 });
    const a = r.answers.direction;
    const p = a.probabilities ?? { buy: 0, sell: 0, [a.choice]: 1 };
    const buy = p.buy ?? 0, sell = p.sell ?? 0;
    return {
      action: a.choice as Action,
      probabilities: { buy, sell, hold: 0 },
      upIn10: buy,
      latencyMs: performance.now() - t0,
      inputTokens: r.usage?.inputTokens ?? 0,
    };
  }
}

/** Local Laya via HTTP. Same /v1/systemone shape Jev uses, so the questions stay identical. */
export class LayaModel implements Model {
  readonly name: string;
  private url: string;
  private model: string;
  private timeoutMs: number;

  constructor() {
    this.model = config.layaModel;
    this.name = this.model ? `laya-${this.model}` : "laya";
    this.url = `${config.layaUrl}/v1/systemone`;
    this.timeoutMs = config.layaTimeoutMs;
  }

  async decide(state: TradeState): Promise<Decision> {
    const t0 = performance.now();
    const body: Record<string, unknown> = { state, questions: QUESTIONS };
    if (this.model) body.model = this.model;
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`laya ${res.status}`);
    const json = (await res.json()) as { answers?: { direction?: { choice?: string; probabilities?: { buy?: number; sell?: number } } }; usage?: { input_tokens?: number } };
    const a = json.answers?.direction;
    if (a?.choice !== "buy" && a?.choice !== "sell") throw new Error(`laya bad choice: ${a?.choice ?? "none"}`);
    const buy = a.probabilities?.buy ?? (a.choice === "buy" ? 1 : 0);
    const sell = a.probabilities?.sell ?? (a.choice === "sell" ? 1 : 0);
    return {
      action: a.choice,
      probabilities: { buy, sell, hold: 0 },
      upIn10: buy,
      latencyMs: performance.now() - t0,
      // Local inference has no per-token bill, so the spend counter stays at zero.
      inputTokens: 0,
    };
  }
}

/** Deterministic stand-in: momentum + imbalance + mean reversion toward flat. */
export class MockModel implements Model {
  readonly name = "mock";

  async decide(state: TradeState): Promise<Decision> {
    const t0 = performance.now();
    // momentum + book imbalance + noise, pulled back toward flat so it trades both ways
    const flow = state.trades.buyQty + state.trades.sellQty ? state.trades.cvdQty / (state.trades.buyQty + state.trades.sellQty) : 0;
    const signal = state.returnsBps.last20 / 8 + state.bookImbalance * 1.5 + flow * 2 + this.noise(state.block);
    const buy = 1 / (1 + Math.exp(-signal)); // binary softmax
    const probabilities = { buy, sell: 1 - buy, hold: 0 };
    const action: Action = buy >= 0.5 ? "buy" : "sell";
    await Bun.sleep(80); // stand in for inference time so the pipeline behaves like production
    return {
      action, probabilities,
      upIn10: buy,
      latencyMs: performance.now() - t0,
      inputTokens: Math.round(JSON.stringify(state).length / 4),
    };
  }

  private noise(block: number) {
    let h = block * 2654435761 >>> 0;
    h ^= h >>> 15; h = (h * 2246822519) >>> 0; h ^= h >>> 13;
    return ((h % 1000) / 1000 - 0.5) * 3;
  }
}

/**
 * MODEL=laya talks to a local Laya server (default http://127.0.0.1:8000, see LAYA_URL).
 * Start it first, e.g. from sleather: ./server/laya-serve.sh (models are already downloaded).
 * MODEL=jev still needs TYPESAFE_AI_API_KEY. Without the right backend the loop throws,
 * the block is skipped, and the dashboard shows a gap, so a missing server is never
 * passed off as a decision. The mock is the explicit stand-in.
 */
export const createModel = (): Model => {
  if (config.model === "laya") return new LayaModel();
  if (config.model !== "jev") return new MockModel();
  if (!process.env.TYPESAFE_AI_API_KEY?.trim()) {
    console.warn("MODEL=jev but TYPESAFE_AI_API_KEY is not set: running the mock model instead");
    return new MockModel();
  }
  return new JevModel();
};
