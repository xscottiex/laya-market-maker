"use client";

import { useState } from "react";
import DecisionPanel from "@/components/DecisionPanel/DecisionPanel";
import Feed from "@/components/Feed/Feed";
import FlowChart from "@/components/FlowChart/FlowChart";
import Header from "@/components/Header/Header";
import StatsRow from "@/components/StatsRow/StatsRow";
import StatsPanel from "@/components/StatsPanel/StatsPanel";
import { useFeed } from "@/lib/useFeed";
import styles from "./page.module.css";

const LIVE_URL = process.env.NEXT_PUBLIC_API_URL ?? "https://jev-trader-production.up.railway.app";
const PAPER_URL = process.env.NEXT_PUBLIC_PAPER_API_URL ?? "http://localhost:3002";

type Tab = "live" | "paper" | "stats";

export default function Page() {
  const [tab, setTab] = useState<Tab>("paper");
  const live = useFeed(LIVE_URL);
  const paper = useFeed(PAPER_URL);
  const feed = tab === "live" ? live : paper;

  return (
    <div className="card">
      <Header meta={feed.meta} latest={feed.latest} connection={feed.connection} />
      <div className={styles.tabs} role="tablist" aria-label="Feed source">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "live"}
          className={tab === "live" ? `${styles.tab} ${styles.active}` : styles.tab}
          onClick={() => setTab("live")}
        >
          Live
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "paper"}
          className={tab === "paper" ? `${styles.tab} ${styles.active}` : styles.tab}
          onClick={() => setTab("paper")}
        >
          Paper
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "stats"}
          className={tab === "stats" ? `${styles.tab} ${styles.active}` : styles.tab}
          onClick={() => setTab("stats")}
        >
          Stats
        </button>
      </div>
      {tab === "stats" ? (
        <StatsPanel apiUrl={PAPER_URL} />
      ) : (
      <>
      <StatsRow latest={feed.latest} avgLatencyMs={feed.avgLatencyMs} meta={feed.meta} />
      <div className={styles.main}>
        <div className={styles.left}>
          <div className={styles.chartWrap}>
            <FlowChart events={feed.events} latest={feed.latest} />
          </div>
        </div>
        <div className={styles.right}>
          <DecisionPanel latest={feed.latest} />
          <Feed events={feed.events} />
        </div>
      </div>
      </>
      )}
    </div>
  );
}
