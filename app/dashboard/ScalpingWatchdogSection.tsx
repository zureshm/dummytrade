"use client";

import React, { useEffect, useRef, useState, useMemo } from "react";
import { useTradeStore } from "../store/TradeStore";
import { getPrices } from "@/lib/getPrices";
import { CandleData, toChartTime, isValidCandle } from "@/lib/strategy-chart";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:2000";
const NIFTY50_WS_URL = process.env.NEXT_PUBLIC_NIFTY50_WS_URL || API_BASE_URL.replace(/^http/, "ws") + "/ws/nifty50";
const NIFTY50_REST_URL =
  process.env.NEXT_PUBLIC_NIFTY50_REST_URL ||
  NIFTY50_WS_URL.replace(/^ws/, "http").replace(/\/ws\/nifty50$/, "/nifty50-candles");

interface ScalpingWatchdogSectionProps {
  disabled?: boolean;
  isMobile?: boolean;
  scalpingEnabled: boolean;
  onToggleScalping: (val: boolean) => void;
  scalpingMinHealthyBody: number;
  onChangeMinHealthyBody: (val: number) => void;
  scalpingTargetPoints: number;
  onChangeTargetPoints: (val: number) => void;
  scalpingSymbols: Record<string, boolean>;
  onToggleSymbol: (symbol: string, enabled: boolean) => void;
}

interface SymbolCandleState {
  prevCandle: {
    open: number;
    close: number;
    height: number;
    isGreen: boolean;
  } | null;
  liveCandle: {
    open: number;
    ltp: number;
    change: number;
  } | null;
  lastCandleMinute?: string;
}

export default function ScalpingWatchdogSection({
  disabled = false,
  isMobile = false,
  scalpingEnabled,
  onToggleScalping,
  scalpingMinHealthyBody,
  onChangeMinHealthyBody,
  scalpingTargetPoints,
  onChangeTargetPoints,
  scalpingSymbols,
  onToggleSymbol,
}: ScalpingWatchdogSectionProps) {
  const { waitingTrades } = useTradeStore();

  // Nifty 50 candle state
  const [niftyPrevCandle, setNiftyPrevCandle] = useState<{
    time: string;
    open: number;
    close: number;
    height: number;
    isGreen: boolean;
  } | null>(null);

  const [niftyLiveCandle, setNiftyLiveCandle] = useState<{
    time: string;
    open: number;
    ltp: number;
    change: number;
    elapsedSeconds: number;
  } | null>(null);

  // Per-symbol candle tracker: previous candle (open, close, height) & live candle (open, ltp, change)
  const [symbolCandles, setSymbolCandles] = useState<Record<string, SymbolCandleState>>({});
  const symbolCandlesRef = useRef<Record<string, SymbolCandleState>>({});
  symbolCandlesRef.current = symbolCandles;

  const currentNiftyMinuteRef = useRef<string>("");

  // ── 1. NIFTY 50 Live Sync (REST Snapshot + Live WebSocket) ──
  useEffect(() => {
    let ws: WebSocket | null = null;
    let disposed = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    // Fetch initial REST snapshot
    fetch(NIFTY50_REST_URL)
      .then((r) => r.json())
      .then((d) => {
        if (disposed) return;
        const completed: CandleData[] = (d.completedCandles || []).filter(isValidCandle);
        const current: CandleData | null = d.currentCandle && isValidCandle(d.currentCandle) ? d.currentCandle : null;

        if (completed.length > 0) {
          const lastCompleted = completed[completed.length - 1];
          const height = Math.abs(lastCompleted.close - lastCompleted.open);
          setNiftyPrevCandle({
            time: String(lastCompleted.time),
            open: lastCompleted.open,
            close: lastCompleted.close,
            height: Number(height.toFixed(2)),
            isGreen: lastCompleted.close >= lastCompleted.open,
          });
        }

        if (current) {
          const open = current.open;
          const ltp = current.close;
          const change = ltp - open;
          const candleTimeStr = String(current.time);
          currentNiftyMinuteRef.current = candleTimeStr;

          // Estimate elapsed seconds into candle
          const now = new Date();
          const elapsedSeconds = now.getSeconds();

          setNiftyLiveCandle({
            time: candleTimeStr,
            open,
            ltp,
            change: Number(change.toFixed(2)),
            elapsedSeconds,
          });
        }
      })
      .catch(() => {});

    // WebSocket connection for real-time live Nifty 50 updates
    function connectWs() {
      if (disposed) return;
      try {
        ws = new WebSocket(NIFTY50_WS_URL);

        ws.onmessage = (event) => {
          if (disposed) return;
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === "snapshot" || msg.type === "update") {
              const completed: CandleData[] = (msg.completedCandles || []).filter(isValidCandle);
              const current: CandleData | null = msg.currentCandle && isValidCandle(msg.currentCandle) ? msg.currentCandle : null;

              if (completed.length > 0) {
                const lastCompleted = completed[completed.length - 1];
                const height = Math.abs(lastCompleted.close - lastCompleted.open);
                setNiftyPrevCandle({
                  time: String(lastCompleted.time),
                  open: lastCompleted.open,
                  close: lastCompleted.close,
                  height: Number(height.toFixed(2)),
                  isGreen: lastCompleted.close >= lastCompleted.open,
                });
              }

              if (current) {
                const open = current.open;
                const ltp = current.close;
                const change = ltp - open;
                const candleTimeStr = String(current.time);
                const prevMinute = currentNiftyMinuteRef.current;

                const now = new Date();
                const elapsedSeconds = now.getSeconds();

                setNiftyLiveCandle({
                  time: candleTimeStr,
                  open,
                  ltp,
                  change: Number(change.toFixed(2)),
                  elapsedSeconds,
                });

                // Candle rollover detected!
                if (prevMinute && candleTimeStr !== prevMinute) {
                  currentNiftyMinuteRef.current = candleTimeStr;
                  handleCandleMinuteRollover(candleTimeStr);
                } else if (!prevMinute) {
                  currentNiftyMinuteRef.current = candleTimeStr;
                }
              }
            }
          } catch {}
        };

        ws.onerror = () => {};
        ws.onclose = () => {
          if (!disposed) {
            setTimeout(connectWs, 3000);
          }
        };
      } catch {}
    }

    connectWs();

    // Secondary timer to tick elapsed seconds every second smoothly
    timer = setInterval(() => {
      setNiftyLiveCandle((prev) => {
        if (!prev) return prev;
        const now = new Date();
        return { ...prev, elapsedSeconds: now.getSeconds() };
      });
    }, 1000);

    return () => {
      disposed = true;
      if (ws) ws.close();
      if (timer) clearInterval(timer);
    };
  }, []);

  // ── 2. Candle Minute Rollover for Tracked Symbols ──
  const handleCandleMinuteRollover = (newMinuteTime: string) => {
    setSymbolCandles((prev) => {
      const next: Record<string, SymbolCandleState> = { ...prev };
      for (const [sym, state] of Object.entries(prev)) {
        if (state.liveCandle) {
          const prevOpen = state.liveCandle.open;
          const prevClose = state.liveCandle.ltp;
          const height = Math.abs(prevClose - prevOpen);
          next[sym] = {
            prevCandle: {
              open: prevOpen,
              close: prevClose,
              height: Number(height.toFixed(2)),
              isGreen: prevClose >= prevOpen,
            },
            liveCandle: {
              open: prevClose,
              ltp: prevClose,
              change: 0,
            },
            lastCandleMinute: newMinuteTime,
          };
        }
      }
      return next;
    });
  };

  // ── 3. Symbol Live Price Polling & Candle Tracking ──
  useEffect(() => {
    if (waitingTrades.length === 0) return;

    let disposed = false;
    const symbols = waitingTrades.map((t) => t.symbol);

    const pollPrices = async () => {
      if (disposed) return;
      try {
        const prices = await getPrices(symbols);
        if (!Array.isArray(prices) || disposed) return;

        setSymbolCandles((prev) => {
          const next = { ...prev };

          for (const p of prices) {
            if (!p?.symbol || !Number.isFinite(Number(p.ltp))) continue;
            const ltp = Number(p.ltp);
            const sym = p.symbol;
            const cur = next[sym];

            if (!cur || !cur.liveCandle) {
              // First time seeing this symbol: initialize with current ltp
              next[sym] = {
                prevCandle: cur?.prevCandle ?? null,
                liveCandle: {
                  open: ltp,
                  ltp,
                  change: 0,
                },
                lastCandleMinute: currentNiftyMinuteRef.current,
              };
            } else {
              // Update live LTP and point change vs open
              const open = cur.liveCandle.open;
              const change = Number((ltp - open).toFixed(2));
              next[sym] = {
                ...cur,
                liveCandle: {
                  open,
                  ltp,
                  change,
                },
              };
            }
          }

          return next;
        });
      } catch {}
    };

    pollPrices();
    const interval = setInterval(pollPrices, 1000);

    return () => {
      disposed = true;
      clearInterval(interval);
    };
  }, [waitingTrades]);

  // Clean up removed waiting trades from state
  useEffect(() => {
    const activeWaiting = new Set(waitingTrades.map((t) => t.symbol));
    setSymbolCandles((prev) => {
      let changed = false;
      const next: Record<string, SymbolCandleState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeWaiting.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [waitingTrades]);

  return (
    <div className="flex flex-col gap-3">
      {/* ── Section Header ── */}
      <div className="flex items-baseline justify-between gap-2 mt-4 mb-1">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-text)" }}>
            Scalping Watchdog
          </span>
          <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
            Live reversal scalping engine on NIFTY 50 feed
          </span>
        </div>

        {/* Master Scalping Toggle */}
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-xs font-semibold" style={{ color: scalpingEnabled ? "#10b981" : "var(--theme-popup-label)" }}>
            {scalpingEnabled ? "Active" : "Disabled"}
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onToggleScalping(!scalpingEnabled)}
            className="w-10 h-5 rounded-full p-0.5 transition-colors relative"
            style={{
              background: scalpingEnabled
                ? "var(--theme-toggle-on, #10b981)"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-4 h-4 rounded-full bg-white transition-transform"
              style={{
                transform: scalpingEnabled ? "translateX(20px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      {/* ── Scalping Parameters Card ── */}
      <div
        className="p-3 rounded-lg border space-y-3"
        style={{
          background: "var(--theme-popup-bg)",
          borderColor: "var(--theme-popup-field-border)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Min Healthy Body */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)", minWidth: "120px" }}>
              Min Healthy Body:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={999}
                value={scalpingMinHealthyBody}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangeMinHealthyBody(Math.max(1, Number(e.target.value) || 10))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                Nifty pts
              </span>
            </div>
          </div>

          {/* Min Target */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)", minWidth: "90px" }}>
              Min Target:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={999}
                value={scalpingTargetPoints}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangeTargetPoints(Math.max(1, Number(e.target.value) || 6))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
          </div>
        </div>

        <div className="text-[11px] pt-2 border-t border-white/5 space-y-1" style={{ color: "var(--theme-popup-label)" }}>
          <div>
            Watches live NIFTY 50 1-min candles for reversals after healthy candles (&ge; {scalpingMinHealthyBody} pts body). Reversal must cross above previous Open (for CE) or below previous Open (for PE).
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">20s–30s Watching Period (+50% Sustained):</span> Watches the entire 10 seconds (20s to 30s) to verify price holds at or above +50% extra height without dipping below. After 30s, if sustained or higher &mdash; triggers BUY.
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">First 5–15s (2&times; Burst):</span> Quick violent breakout reaching double the previous candle&apos;s height immediately.
          </div>
          <div>
            &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Backtracks live option ticks to confirm option price is actively increasing before triggering. Target: <span className="font-bold text-emerald-400">{scalpingTargetPoints} pts</span>.
          </div>
        </div>
      </div>

      {/* ── NIFTY 50 Live Master Feed Strip ── */}
      <div
        className="p-2.5 rounded-lg border flex flex-wrap items-center justify-between gap-2"
        style={{
          background: "var(--theme-popup-field-bg)",
          borderColor: "var(--theme-popup-field-border)",
        }}
      >
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
          </span>
          <span className="text-xs font-bold text-emerald-400">NIFTY 50</span>
          {niftyLiveCandle && (
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/5" style={{ color: "var(--theme-popup-text)" }}>
              {niftyLiveCandle.time.slice(-8)} ({niftyLiveCandle.elapsedSeconds}s)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          {/* Nifty Prev Candle */}
          {niftyPrevCandle ? (
            <div className="flex items-center gap-1.5">
              <span style={{ color: "var(--theme-popup-label)" }}>Prev:</span>
              <span className={`px-1 rounded text-[10px] font-bold ${niftyPrevCandle.isGreen ? "bg-emerald-500/20 text-emerald-400" : "bg-rose-500/20 text-rose-400"}`}>
                {niftyPrevCandle.isGreen ? "GREEN" : "RED"}
              </span>
              <span style={{ color: "var(--theme-popup-text)" }}>
                {niftyPrevCandle.height} pts
              </span>
            </div>
          ) : (
            <span style={{ color: "var(--theme-popup-label)" }}>Prev: loading...</span>
          )}

          {/* Nifty Live Candle */}
          {niftyLiveCandle && (
            <div className="flex items-center gap-1.5 font-mono">
              <span style={{ color: "var(--theme-popup-label)" }}>Live:</span>
              <span className="font-bold" style={{ color: "var(--theme-popup-text)" }}>
                {niftyLiveCandle.ltp.toFixed(2)}
              </span>
              <span className={`font-semibold ${niftyLiveCandle.change >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                {niftyLiveCandle.change >= 0 ? `+${niftyLiveCandle.change}` : niftyLiveCandle.change} pts
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Waiting Symbols Scalping List ── */}
      <div className="flex flex-col gap-2 mt-1">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>
            Waiting Symbols ({waitingTrades.length})
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            Select symbols to include in scalping
          </span>
        </div>

        {waitingTrades.length === 0 ? (
          <div
            className="p-4 rounded-lg border text-center text-xs"
            style={{
              background: "var(--theme-popup-bg)",
              borderColor: "var(--theme-popup-field-border)",
              color: "var(--theme-popup-label)",
            }}
          >
            No waiting trades active. Add CE or PE symbols to Waiting Trades to enable scalping.
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {waitingTrades.map((t) => {
              const isCE = t.symbol.endsWith("CE");
              const isPE = t.symbol.endsWith("PE");
              const isChecked = scalpingSymbols[t.symbol] ?? true; // default true if not set
              const candleData = symbolCandles[t.symbol];

              return (
                <div
                  key={t.symbol}
                  className="p-3 rounded-lg border transition-all"
                  style={{
                    background: "var(--theme-popup-bg)",
                    borderColor: isChecked && scalpingEnabled ? (isCE ? "rgba(16, 185, 129, 0.35)" : "rgba(244, 63, 94, 0.35)") : "var(--theme-popup-field-border)",
                  }}
                >
                  <div className={`flex ${isMobile ? "flex-col gap-2" : "flex-wrap items-center justify-between gap-3"}`}>
                    {/* Checkbox and Symbol Name Badge */}
                    <div className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={disabled || !scalpingEnabled}
                        onChange={(e) => onToggleSymbol(t.symbol, e.target.checked)}
                        className={`h-4 w-4 cursor-pointer rounded ${isCE ? "accent-emerald-500" : "accent-rose-500"}`}
                      />

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold" style={{ color: "var(--theme-popup-text)" }}>
                          {t.symbol}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${
                            isCE
                              ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                              : isPE
                              ? "bg-rose-500/15 text-rose-400 border-rose-500/30"
                              : "bg-blue-500/15 text-blue-400 border-blue-500/30"
                          }`}
                        >
                          {isCE ? "CE" : isPE ? "PE" : "SYM"}
                        </span>
                        <span className="text-[10px] px-1 rounded bg-white/5 font-mono" style={{ color: "var(--theme-popup-label)" }}>
                          WAITING
                        </span>
                      </div>
                    </div>

                    {/* Candle Metrics: Previous Candle & Live Candle */}
                    <div className={`flex ${isMobile ? "flex-col gap-1.5 pl-6" : "items-center gap-4"} text-[11px]`}>
                      {/* Previous Candle */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
                          PREV:
                        </span>
                        {candleData?.prevCandle ? (
                          <>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              O: ₹{candleData.prevCandle.open.toFixed(1)}
                            </span>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              C: ₹{candleData.prevCandle.close.toFixed(1)}
                            </span>
                            <span
                              className={`font-semibold px-1 rounded text-[10px] ${
                                candleData.prevCandle.isGreen
                                  ? "bg-emerald-500/15 text-emerald-400"
                                  : "bg-rose-500/15 text-rose-400"
                              }`}
                            >
                              {candleData.prevCandle.height.toFixed(1)} pts
                            </span>
                          </>
                        ) : (
                          <span className="italic" style={{ color: "var(--theme-popup-label)" }}>
                            Awaiting 1st close
                          </span>
                        )}
                      </div>

                      {/* Live Candle */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
                          LIVE:
                        </span>
                        {candleData?.liveCandle ? (
                          <>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              O: ₹{candleData.liveCandle.open.toFixed(1)}
                            </span>
                            <span className="font-bold" style={{ color: "var(--theme-popup-text)" }}>
                              LTP: ₹{candleData.liveCandle.ltp.toFixed(1)}
                            </span>
                            <span
                              className={`font-bold px-1.5 py-0.5 rounded text-[10px] ${
                                candleData.liveCandle.change >= 0
                                  ? "bg-emerald-500/20 text-emerald-400"
                                  : "bg-rose-500/20 text-rose-400"
                              }`}
                            >
                              {candleData.liveCandle.change >= 0 ? `+${candleData.liveCandle.change.toFixed(1)}` : candleData.liveCandle.change.toFixed(1)} pts
                            </span>
                          </>
                        ) : (
                          <span className="italic" style={{ color: "var(--theme-popup-label)" }}>
                            Connecting...
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
