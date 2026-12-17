# Laya Market Maker

Repo: `laya-market-maker`.

Laya Market Maker is a paper-trading demo for the HYPE perpetual on Hyperliquid.

Every interval (2 s by default) a local Laya model reads the live order book and answers one question: will HYPE be higher or lower after the horizon? The bot rests a simulated post-only limit order one tick inside the touch on that side, replacing the previous one, and fills it when a real taker print crosses the price. A small Bun server streams every interval to a Next.js dashboard.

Paper only: no wallet, no private key used, nothing signed. Live Hyperliquid order placement is not implemented.

## How it works

1. `src/index.ts` ticks every `FEED_INTERVAL_MS` and calls `trader.onBlock(block)`.
2. `src/trader.ts` reads the Hyperliquid HYPE-PERP book and builds a compact `TradeState`: mid, spread, depth bands, top 5 levels, book imbalance, recent returns, taker prints, recent mid path, and allowed sides.
3. `src/model.ts` sends that state to a model:
   - `laya` (default): local Laya server at `LAYA_URL/v1/systemone`, no API key.
   - `jev`: hosted model through the AI SDK, needs `TYPESAFE_AI_API_KEY`.
   - `mock`: deterministic stand-in using momentum, imbalance, and noise.
4. The model returns `buy` or `sell` plus probabilities. The trader scores the call after `HORIZON_BLOCKS` intervals and records calibration and equity to `data/*.jsonl`.
5. Unless the market fails the regime filter, the bot posts a simulated post-only order `QUOTE_INSIDE_TICKS` inside the touch for `TRADE_SIZE` HYPE.
6. A resting order fills when a real taker sell prints at or below the bid, or a real taker buy prints at or above the ask. Queue size ahead of us is subtracted first.
7. Maker fees, position cap, trend gate, maintenance margin, and paper liquidation are all modeled.

## Results and stats

These numbers come from the local logs in `data/` (gitignored). They cover runs from 2026-10-27 to 2026-11-01. The raw data is not in the repo.

### Recorded market data

`data/record-2026-10-27.jsonl`

| Metric | Value |
| --- | --- |
| Duration | 126.2 hours (5.3 days) |
| Book and print snapshots | 226,880 |
| Taker prints captured | 1,022,490 |
| Average snapshot gap | 2,003 ms |
| HYPE mid, first to last | 77.4435 to 87.7955 (+13.37%) |
| Low / high mid | 77.0670 / 97.0975 |
| Max mid drawdown | 11.15% |

This file is the full tape for replaying the paper trader against the same book, prints, fills, and fees.

### Paper trading run

`data/equity.jsonl` and the latest totals in `data/events.jsonl`

| Metric | Value |
| --- | --- |
| Equity points | 16,405 over 48.7 hours |
| Equity start to end | $100.00 to $92.34 (-7.66%) |
| Peak / trough | $100.92 / $85.39 |
| Max drawdown | 15.4% |
| Intervals in latest totals | 60,652 |
| Decisions | 14,949 |
| Quotes posted | 10,927 |
| Simulated fills | 1,651 |
| Late holds | 29 (about 0.2%) |
| Maker fees | $7.58 |
| Realized P&L | +$0.24 |
| Net P&L | -$7.66 |
| Result before fees | about -$0.08 |
| Decision latency, logged events | median 937 ms, p95 1,587 ms, mean 1,049 ms |

The loss is almost entirely fees. Trading P&L before fees was roughly flat.

### Direction accuracy and calibration

`data/calibration.jsonl`

| Metric | Value |
| --- | --- |
| Resolved calls | 16,344 |
| Correct calls | 8,403 |
| Accuracy | 51.4% |
| Average stated confidence | 67.3% |
| Z score vs coin flip | +3.61 |

| Stated confidence | Actual accuracy | Samples |
| --- | --- | --- |
| 60 to 65% | 49.9% | 2,492 |
| 65 to 70% | 51.4% | 11,641 |
| 70 to 75% | 52.5% | 2,126 |

Three caveats matter here:

- The model is overconfident. It states about 67% confidence on average and is right 51.4% of the time.
- Every logged probability in `calibration.jsonl` is below 0.5, so all 16,344 resolved calls were sell calls.
- In `events.jsonl` the model called sell on 16,639 of 16,641 decisions by probability. 6,012 of the quotes on the buy side were position-cap flips, not independent buy calls.

So the direction result is barely above chance and measures only one side of the market. It is not enough to overcome maker fees.

### 1-minute candle backtest

`data/backtest-decisions.jsonl`, run over 2026-10-25 to 2026-10-27.

| Metric | Value |
| --- | --- |
| Calls | 348 |
| Accuracy | 51.4% (179 hits) |
| Z score | +0.54 |
| Fade accuracy | 48.6% |
| Market drift over stretch | +3.28% |
| Verdict | Unclear, no significant edge |

All 348 calls were sell calls. This test uses the real model and the same question, but the book is neutral placeholder data, CVD is zero, and fills, queue, spread capture, and fees are not modeled.

Bottom line: the loop, server, dashboard, and paper fill engine work end to end. There is no demonstrated trading edge yet. The honest result is a 7.7% loss over two days, mostly maker fees.

## Run

    cp .env.example .env
    bun install
    bun run start

The default `MODEL=laya` expects a local Laya server at `http://127.0.0.1:8000` (for example `./server/laya-serve.sh` from sleather). Without it, set `MODEL=mock` in `.env` to run the stand-in model.

Dashboard:

    cd web
    cp .env.example .env.local
    bun install
    bun run dev

The dashboard reads `NEXT_PUBLIC_API_URL` (defaults to the deployed backend) and `NEXT_PUBLIC_PAPER_API_URL` (defaults to `http://localhost:3002`).

## Config

All settings are environment variables, documented in `.env.example`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HL_COIN` | `HYPE` | Perp coin to trade |
| `FEED_INTERVAL_MS` | `2000` | Loop interval in ms |
| `DECIDE_EVERY_N_BLOCKS` | `1` in code, `4` in example env | Decide every Nth interval |
| `HORIZON_BLOCKS` | `100` | Model forecast horizon in intervals |
| `MODEL` | `laya` | `laya`, `jev`, or `mock` |
| `INVERSE` | `false` | Fade every call (paper experiment) |
| `TRADE_SIZE` | `0.5` | Order size in HYPE |
| `MAX_POSITION` | `5` | Max absolute position in HYPE |
| `BANKROLL_USD` | `100` | Starting bankroll for P&L and P&L percent |
| `QUOTE_INSIDE_TICKS` | `1` | Ticks inside the touch (0 joins the touch) |
| `MAKER_FEE_BPS` | `1.5` | Maker fee in basis points |
| `REGIME_ENFORCE` | `true` | Skip quotes when the book is unsuitable |
| `SPREAD_MAX_BPS` | `5` | Stand down above this spread |
| `MIN_DEPTH_QTY` | `50` | Minimum top-5 depth per side |
| `LAYA_URL` | `http://127.0.0.1:8000` | Local Laya server |
| `LAYA_MODEL` | `english` | Laya checkpoint or router default |
| `LAYA_TIMEOUT_MS` | `2500` in example env | Decision timeout |
| `PORT` | `3000` | Backend port |

## HTTP API

- `GET /` snapshot: model, wallet, dryRun, bankroll, latest interval event
- `GET /history` last 1000 interval events
- `GET /equity` equity curve points
- `GET /calibration` calibration buckets and totals
- `GET /events` SSE stream: `snapshot` on connect, `block` per interval, `fill` when a taker hits a resting order, `ping` every 15 s

Event shape (see `src/trader.ts` for exact types):

    {
      "block": 1234, "ts": 1793074436524,
      "mid": 77.495, "bestBid": 77.494, "bestAsk": 77.496, "spreadBps": 0.26,
      "decision": {
        "action": "buy",
        "probabilities": { "buy": 0.62, "sell": 0.38, "hold": 0 },
        "upIn10": 0.62, "latencyMs": 1450, "late": false
      },
      "quote": {
        "side": "buy", "price": 77.495, "size": 0.5,
        "txHash": null, "gasMon": 0, "cancel": [],
        "status": "sim", "orderId": null, "capped": false
      },
      "fill": null,
      "resting": { "bidQty": 0.5, "askQty": 0 },
      "position": {
        "side": "short", "size": 1.5, "entryPrice": 77.49,
        "unrealizedUsd": 0.02, "unrealizedQty": 0.0003
      },
      "totals": {
        "blocks": 40, "decisions": 10, "quotes": 10, "fills": 4,
        "reverted": 0, "lateBlocks": 2, "jevUsd": 0, "gasMon": 0,
        "gasUsd": 0, "feesUsd": 0, "realizedUsd": 0.01,
        "pnlUsd": 0.03, "pnlQty": 0.0004, "pnlPct": 0.03
      }
    }

`hold` appears only with `decision.late: true`, when the model missed the interval and nothing was posted. When the position cap blocks a side, the quote goes on the other side with `capped: true` and the probabilities still show the model's call. There is no gas on Hyperliquid and no taker fee except on a paper liquidation, so gas stays at zero.

## Dashboard

`web/` is a Next.js App Router app with three tabs:

- Paper: local paper run feed.
- Live: deployed feed URL.
- Stats: equity curve, calibration table, and paper run P&L tiles.

It shows the price chart with fill markers, the decision panel with per-interval ticks, counters, and the trade tape.

## Layout

    src/config.ts    env config
    src/hl.ts        Hyperliquid client: live book reader, taker-print feed, paper market
    src/model.ts     model interface, LayaModel, JevModel, MockModel
    src/trader.ts    the loop: one decision in flight, late holds, fills, position, P&L
    src/stats.ts     persistent equity curve and calibration stats
    src/server.ts    Bun.serve: snapshot, history, equity, calibration, SSE
    web/             Next.js dashboard
    data/            local logs (gitignored)
    scripts/         data capture and analysis tools

## Scripts

    bun run scripts/record.ts           capture live book and prints to data/record-YYYY-MM-DD.jsonl
    bun run scripts/analyze-edge.ts     score direction accuracy on backtest-decisions.jsonl
    bun run scripts/backtest-candles.ts direction backtest from 1m candles
    bun run scripts/hl-book.ts          print one live HYPE book snapshot

## Secrets and safety

- Only `.env.example` and `web/.env.example` are tracked. Real env files are gitignored.
- `.env`, `web/.env.local`, `data/`, `node_modules/`, and `.next/` are all ignored.
- `PRIVATE_KEY` is read by config but unused because `dryRun` is hardcoded to `true`. Live orders are not implemented.
- `data/` is ignored and can contain large recordings (the 5-day tape is about 205 MB). Do not force-add it.
- Before pushing, check `git status --short --ignored` and make sure no env file or data file appears as untracked.
