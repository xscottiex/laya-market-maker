"use client";

import { useEffect, useState } from "react";
import type { BlockEvent } from "@/lib/types";
import { fmtPct, fmtUsd } from "@/lib/format";
import styles from "./StatsPanel.module.css";

interface MetaLite { bankrollUsd: number | null }
interface Snapshot { meta: MetaLite; latest: BlockEvent | null }
interface EquityPoint { t: number; b: number; e: number; r: number; f: number; n: number }
interface CalibBucket { lo: number; hi: number; n: number; hits: number; acc: number }
interface Calibration { buckets: CalibBucket[]; n: number; hits: number; acc: number; pending: number }

const DASH = "-";

function useJson<T>(url: string | null, everyMs: number): T | null {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    if (!url) return;
    let dead = false;
    const load = async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return;
        const j = (await res.json()) as T;
        if (!dead) setData(j);
      } catch {
        /* backend down: keep the last good data */
      }
    };
    load();
    const id = setInterval(load, everyMs);
    return () => {
      dead = true;
      clearInterval(id);
    };
  }, [url, everyMs]);
  return data;
}

function Spark({ points }: { points: EquityPoint[] }) {
  if (points.length < 2) return <div className={styles.empty}>equity curve builds as decisions land</div>;
  const W = 560, H = 120, PAD = 8;
  const vals = points.map((p) => p.e);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const span = hi - lo || 1;
  const xy = points.map((p, i) => {
    const x = PAD + (i / (points.length - 1)) * (W - PAD * 2);
    const y = PAD + (1 - (p.e - lo) / span) * (H - PAD * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const up = vals[vals.length - 1] >= vals[0];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className={styles.spark} role="img" aria-label="equity curve">
      <polyline points={xy.join(" ")} fill="none" stroke={up ? "var(--buy-ink)" : "var(--sell-ink)"} strokeWidth="2" />
    </svg>
  );
}

export default function StatsPanel({ apiUrl }: { apiUrl: string }) {
  const base = (apiUrl || "").replace(/\/+$/, "");
  const snapshot = useJson<Snapshot>(base ? `${base}/` : null, 15000);
  const equity = useJson<EquityPoint[]>(base ? `${base}/equity` : null, 15000);
  const calib = useJson<Calibration>(base ? `${base}/calibration` : null, 15000);

  const totals = snapshot?.latest?.totals ?? null;
  const bankroll = snapshot?.meta?.bankrollUsd ?? null;
  const gross = totals ? totals.realizedUsd + (snapshot?.latest ? snapshot.latest.position.unrealizedUsd : 0) : null;
  const fees = totals ? totals.feesUsd + totals.jevUsd + totals.gasUsd : null;

  return (
    <div className={styles.wrap}>
      <section className={styles.section}>
        <div className={styles.label}>PERFORMANCE SINCE START</div>
        <div className={styles.tiles}>
          <div className={styles.tile}>
            <div className={styles.k}>equity</div>
            <div className={styles.v}>{bankroll !== null && totals ? fmtUsd(bankroll + totals.pnlUsd) : DASH}</div>
            <div className={styles.s}>bankroll {bankroll !== null ? fmtUsd(bankroll, 0) : DASH}</div>
          </div>
          <div className={styles.tile}>
            <div className={styles.k}>gross profit</div>
            <div className={styles.v}>{gross !== null ? fmtUsd(gross) : DASH}</div>
            <div className={styles.s}>fills minus adverse moves, before costs</div>
          </div>
          <div className={styles.tile}>
            <div className={styles.k}>all costs</div>
            <div className={styles.v}>{fees !== null ? fmtUsd(fees) : DASH}</div>
            <div className={styles.s}>fees + model + gas</div>
          </div>
          <div className={styles.tile}>
            <div className={styles.k}>net</div>
            <div className={styles.v}>{totals ? fmtUsd(totals.pnlUsd) : DASH}</div>
            <div className={styles.s}>{totals ? fmtPct(totals.pnlPct / 100) : DASH} of bankroll</div>
          </div>
        </div>
        <Spark points={equity ?? []} />
      </section>

      <section className={styles.section}>
        <div className={styles.label}>LAYA CALIBRATION — CALLED VS ACTUAL</div>
        {!calib || calib.n === 0 ? (
          <div className={styles.empty}>
            no resolved calls yet — each decision settles one horizon later
            {calib && calib.pending > 0 ? ` (${calib.pending} pending)` : ""}
          </div>
        ) : (
          <>
            <div className={styles.summary}>
              {calib.hits}/{calib.n} correct ({fmtPct(calib.acc)}){calib.pending > 0 ? ` · ${calib.pending} pending` : ""}
            </div>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>called</th>
                  <th>actual</th>
                  <th>n</th>
                </tr>
              </thead>
              <tbody>
                {calib.buckets.map((b) =>
                  b.n > 0 ? (
                    <tr key={b.lo}>
                      <td>{Math.round(b.lo * 100)}-{Math.round(b.hi * 100)}%</td>
                      <td style={{ color: b.acc >= (b.lo + b.hi) / 2 ? "var(--buy-ink)" : "var(--sell-ink)" }}>
                        {fmtPct(b.acc)}
                      </td>
                      <td>{b.n}</td>
                    </tr>
                  ) : null,
                )}
              </tbody>
            </table>
          </>
        )}
      </section>
    </div>
  );
}
