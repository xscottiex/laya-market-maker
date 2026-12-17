const env = (key: string, fallback?: string) => process.env[key] ?? fallback;
const num = (key: string) => (env(key) ? Number(env(key)) : undefined);

export const config = {
  /** Hyperliquid public API (market data) and exchange API (live orders, later). */
  hlApiUrl: (env("HL_API_URL", "https://api.hyperliquid.xyz") ?? "https://api.hyperliquid.xyz").replace(/\/+$/, ""),
  /** Perp coin, e.g. HYPE. Spot support is not implemented. */
  hlCoin: env("HL_COIN", "HYPE")!,
  /** How often the loop reads the book and may quote, ms. HyperEVM is ~2 s a block. */
  feedIntervalMs: Number(env("FEED_INTERVAL_MS", "2000")),
  privateKey: env("PRIVATE_KEY"),
  dryRun: true, // paper only: live Hyperliquid orders are not implemented yet
  /** Order size in coin. Hyperliquid minimum is 10 USDC notional per order. */
  tradeSize: Number(env("TRADE_SIZE", "0.5")),
  maxPosition: Number(env("MAX_POSITION", "5")), // coin
  bankrollUsd: Number(env("BANKROLL_USD", "100")), // used for pnlPct
  /** Anti-drift gate: never add to a position when the last TREND_LOOKBACK intervals ran this hard against it. */
  trendLookback: Number(env("TREND_LOOKBACK", "20")),
  trendMaxBps: Number(env("TREND_MAX_BPS", "15")),
  /** Market suitability: stand down when the spread is wider than this (bps) ... */
  spreadMaxBps: Number(env("SPREAD_MAX_BPS", "5")),
  /** ... or either top-5 side holds less than this many coin. Untradeable books are normal: the bot waits. */
  minDepthQty: Number(env("MIN_DEPTH_QTY", "50")),
  /** When true, unsuitable markets get decisions but no quotes. The dashboard always says why. */
  regimeEnforce: (env("REGIME_ENFORCE", "true") ?? "true").toLowerCase() !== "false",
  /** Maker fee in basis points, charged on every fill. Hyperliquid perps base tier pays 1.5 bps as maker. */
  makerFeeBps: Number(env("MAKER_FEE_BPS", "1.5")),
  /** Maintenance margin fraction. HYPE maxes at 10x, so maintenance is half that: 5%. Paper liquidates below it. */
  maintMarginFrac: Number(env("MAINT_MARGIN_FRAC", "0.05")),
  /** Taker fee in bps, charged once on the forced close of a liquidation (perps base tier: 4.5). */
  liqTakerFeeBps: Number(env("LIQ_TAKER_FEE_BPS", "4.5")),
  /** Quote this many ticks inside the touch (0 = join the best bid/ask). Never crosses. */
  quoteInsideTicks: Number(env("QUOTE_INSIDE_TICKS", "1")),
  horizonBlocks: Number(env("HORIZON_BLOCKS", "100")), // the model is asked about the move over this many intervals
  model: env("MODEL", "laya") as "mock" | "jev" | "laya",
  jevModelId: env("JEV_MODEL_ID", "jev-latest")!,
  jevUsdPerMTok: 0.042,
  /** Local Laya server speaking the /v1/systemone protocol (see sleather/server/laya-serve.sh). */
  layaUrl: (env("LAYA_URL", "http://127.0.0.1:8000") ?? "http://127.0.0.1:8000").replace(/\/+$/, ""),
  /** Empty means router default; "english" pins the English checkpoint and skips language routing. */
  layaModel: env("LAYA_MODEL", "english") ?? "english",
  layaTimeoutMs: Number(env("LAYA_TIMEOUT_MS", "1500")),
  /** Fade Laya: take the opposite side of every call with mirrored probabilities. Paper experiments only. */
  inverse: (env("INVERSE", "false") ?? "false").toLowerCase() === "true",
  /** Decide (and quote) every Nth interval. 1 decides every time; raise it when the model is slower than the feed. */
  decideEveryNBlocks: Math.max(1, Number(env("DECIDE_EVERY_N_BLOCKS", "1"))),
  port: Number(env("PORT", "3000")),
  historySize: 1000,
};
