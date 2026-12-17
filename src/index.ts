import { config } from "./config";
import { HlPaperMarket } from "./hl";
import { createModel } from "./model";
import { Trader } from "./trader";
import { startServer } from "./server";

const market = new HlPaperMarket();
const model = createModel();

const server = startServer(
  { model: `${model.name}${config.inverse ? "-inverse" : ""}`, wallet: market.address, dryRun: config.dryRun, market: `${config.hlCoin}-PERP`, startedAt: Date.now(), bankrollUsd: config.bankrollUsd },
  () => trader.history,
  {
    equity: () => trader.stats.equitySeries(),
    calibration: () => trader.stats.calibration(),
  },
);
const trader = new Trader(
  market,
  model,
  (e, t) => {
    server.broadcast(e);
    if (e.decision && !e.decision.late) {
      const p = e.decision.probabilities;
      const q = e.quote;
      const quote = !q ? " NO QUOTE (cap on both sides)" : ` ${q.side.toUpperCase()} ${q.size} @ ${q.price.toFixed(3)}${q.capped ? " capped" : ""} (sim)`;
      console.log(`#${e.block} ${e.mid.toFixed(3)} b${(p.buy * 100).toFixed(0)} s${(p.sell * 100).toFixed(0)} ${e.decision.latencyMs}ms${quote} pnl $${e.totals.pnlUsd}${t ? ` · read ${t.readMs}ms loop ${t.loopMs}ms` : ""}`);
    }
  },
  (block, fill) => {
    server.broadcastFill(block, fill);
    console.log(`#${block} FILL ${fill.side} ${fill.size} @ ${fill.price.toFixed(3)} (sim)`);
  },
);
trader.attachTradeFeed();

console.log(`trader · model=${model.name} · post-only ${config.quoteInsideTicks} tick inside the touch · horizon ${config.horizonBlocks} intervals · PAPER · market ${config.hlCoin}-PERP · :${config.port}`);

let block = 0;
const timer = setInterval(() => {
  if (trader.isHalted) {
    clearInterval(timer);
    console.error("halted after liquidation; the dashboard keeps serving history");
    return;
  }
  trader.onBlock(++block);
}, config.feedIntervalMs);
