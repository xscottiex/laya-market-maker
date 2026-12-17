"use client";

import { useEffect, useState } from "react";
import type { BlockEvent, Meta } from "@/lib/types";
import { fmtInt, fmtQty, fmtSigned, fmtUsd, uptime } from "@/lib/format";
import styles from "./StatsRow.module.css";

const DASH = "-";

export default function StatsRow({
  latest,
  avgLatencyMs,
  meta,
}: {
  latest: BlockEvent | null;
  avgLatencyMs: number;
  meta: Meta | null;
}) {
  const startedAt = meta?.startedAt ?? null;
  // Ticks once a second; starts on the client so SSR and hydration agree.
  const [up, setUp] = useState<string | null>(null);

  useEffect(() => {
    if (startedAt == null) {
      setUp(null);
      return;
    }
    const tick = () => setUp(uptime(startedAt));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);

  const decision = latest?.decision ?? null;
  const last = decision && !decision.late ? `${decision.latencyMs} ms` : `${DASH} ms`;
  const avg =
    Number.isFinite(avgLatencyMs) && avgLatencyMs > 0 ? `${Math.round(avgLatencyMs)}ms` : DASH;
  const totals = latest?.totals ?? null;
  const position = latest?.position ?? null;
  const bankroll = meta?.bankrollUsd ?? null;
  const pnl = totals ? totals.pnlUsd : null;
  const pnlPct = totals ? totals.pnlPct : null;
  const pnlUp = (pnl ?? 0) >= 0;
  const pnlText =
    pnl !== null
      ? `${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(4)}${pnlPct !== null ? ` (${fmtSigned(pnlPct, 2)}%)` : ""}`
      : DASH;

  return (
    <div className={styles.stats}>
      <span>last {last}</span>
      <span>avg {avg}</span>
      <span className={styles.nowrap}>{totals ? fmtInt(totals.decisions) : DASH} calls</span>
      <span className={styles.nowrap}>{totals ? fmtInt(totals.fills) : DASH} fills</span>
      <span className={`${styles.nowrap} ${pnlUp ? styles.pnlUp : styles.pnlDown}`}>
        P&amp;L {pnlText}
      </span>
      <span className={styles.nowrap}>
        {position && position.side !== "flat"
          ? `${position.side} ${fmtQty(position.size, 1)}`
          : "flat"}
      </span>
      <span className={styles.nowrap}>bankroll {bankroll !== null ? fmtUsd(bankroll, 0) : DASH}</span>
      <span className={styles.nowrap}>model {totals ? fmtUsd(totals.jevUsd) : DASH}</span>
      <span className={styles.nowrap}>gas {totals ? fmtUsd(totals.gasUsd) : DASH}</span>
      <span className={styles.nowrap}>fees {totals ? fmtUsd(totals.feesUsd) : DASH}</span>
      <span className={styles.nowrap}>liq {totals ? fmtInt(totals.liquidations) : DASH}</span>
      <span className={styles.spacer} />
      <span>uptime {up ?? "00:00:00"}</span>
    </div>
  );
}
