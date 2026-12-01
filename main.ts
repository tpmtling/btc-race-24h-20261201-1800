// Steady Ridge — a slow trend rider for the 24h cbBTC race.
//
// Idea: cbBTC grinds in slow trends with loud minute noise, and a full round
// trip costs ~26 bps in fee, slippage and impact. Fast systems churn that away.
// This bot only rides a slow, confirmed trend: it buys a 60-bar Donchian
// breakout while price sits above its 300-bar EMA, banks half the position at
// +100 bps, and gets out whole when the trend flips (close under the EMA) or
// price falls 150 bps under its fill. In the dev window that loses almost
// nothing when the trend runs the other way, and it never trades in the last
// 60 bars, where a fresh entry could not earn its costs back.
//
// Entry:  close > highest close of the previous 60 bars, and close > EMA-300.
// Partial: first close >= entry fill x 1.0100 -> sell half the position.
// Exit:   close < EMA-300, or close < entry fill x 0.9850 -> sell all.
// Guard:  max_slippage_bps 100 on every order, so a fill gapping more than
//         1% past the decision close is rejected instead of chased.

import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const LOOKBACK = 60; // Donchian breakout window, in bars
const EMA_LEN = 300; // slow trend filter, in bars
const STOP_BPS = 150n; // hard stop under the entry fill, in bps
const PART_BPS = 100n; // bank half the position at this gain, in bps
const MAX_SLIP_BPS = 100; // reject fills gapping further than this past close
const NO_ENTRY_AFTER = 1380; // 1440-bar window: no fresh entries in the last 60
const BPS = 10_000n;

const closes: bigint[] = [];
let ema: bigint | null = null;
let entryPrice: bigint | null = null;
let partialDone = false;

function maxPrevCloses(n: number): bigint {
  let hi = 0n;
  for (let i = closes.length - 1 - n; i < closes.length - 1; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

const bot = {
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === "filled" && fill.side === "buy") {
        entryPrice = BigInt(fill.price);
        partialDone = false;
      } else if (fill.status === "filled" && fill.side === "sell") {
        const held = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (held === 0n) {
          entryPrice = null;
          partialDone = false;
        } else {
          partialDone = true;
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (ema === null) {
      ema = close;
    } else {
      ema = ema + ((close - ema) * 2n) / BigInt(EMA_LEN + 1);
    }

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (held === 0n) {
      if (entryPrice !== null) entryPrice = null;
      if (partialDone) partialDone = false;
      // Flat: look for a slow confirmed breakout. The EMA-300 filter only
      // means something once it has actually seen 300 bars, so no entry
      // before then: backtests showed entries on a half-warmed EMA earn a
      // little more on an up window but give back three times as much when
      // the trend runs the other way.
      if (closes.length < EMA_LEN + 1) return [];
      if (state.seq >= NO_ENTRY_AFTER) return [];
      if (ema === null) return [];
      const hi = maxPrevCloses(LOOKBACK);
      if (close > hi && close > ema) {
        return [
          {
            side: "buy",
            symbol: SYMBOL,
            notional_quote_units: state.cash,
            max_slippage_bps: MAX_SLIP_BPS,
          },
        ];
      }
      return [];
    }

    // Holding: defend the entry reference if a fill record was ever missed.
    if (entryPrice === null) entryPrice = close;

    // Full exit on a trend flip or on the hard stop.
    if (close < ema! || close * BPS < entryPrice * (BPS - STOP_BPS)) {
      return [
        {
          side: "sell",
          symbol: SYMBOL,
          qty: held,
          max_slippage_bps: MAX_SLIP_BPS,
        },
      ];
    }

    // Bank half once, at +100 bps over the fill.
    if (!partialDone && close * BPS >= entryPrice * (BPS + PART_BPS)) {
      const half = held / 2n;
      if (half > 0n) {
        return [
          {
            side: "sell",
            symbol: SYMBOL,
            qty: half,
            max_slippage_bps: MAX_SLIP_BPS,
          },
        ];
      }
    }
    return [];
  },
};

await runBars(bot);
