// BTC scalp-race bot for btc-race-4h-20261201-1000.
//
// Strategy (causal, adaptive trend-follower + guardrail sleeve), fitted on the
// published 24h dev window and chosen for robustness, not for the best dev
// number:
//
//   * Core: a slow dual-confirmation trend filter. It buys only when the
//     trailing 60-bar log return exceeds +30 bps AND the trailing 120-bar
//     log return exceeds +40 bps AND the close sits above its 60-bar EMA.
//     One confirmation alone whipsaws badly on this data (single-filter
//     variants lost money on dev); the pair fires once on the dev window
//     and then holds. It exits on a 3% trailing stop off the peak close
//     since entry, or a 6% hard stop off the entry close. In a sustained
//     downtrend it stays in cash, which is the point: in a down race
//     window the entries near cash win, while a buy-and-hold entry loses
//     the whole move.
//   * Sleeve: a small ($115) independent churn sleeve that guarantees the
//     race guardrail (>= 20 trades per 240 bars) without dragging the
//     core. It trades purely on cadence: one leg every 8 bars for the
//     first 240 bars (the race window's length, so the pace is established
//     from the start) and every 96 bars after that. An earlier version
//     also traded on 5-bar dip/rally triggers; ablating them raised dev
//     PnL by ~$7 and improved the mirrored window by ~$9, because 5-bar
//     returns carry no usable signal (measured autocorr ~0) while each
//     extra round trip costs ~15 bps. The sleeve trades at minimum size
//     on purpose: a round trip costs ~15 bps, so small legs keep the drag
//     near $0.17 per round trip while each leg still clears the $100
//     minimum notional with margin ($105 floor).
//
// What the dev window taught us (measured, not assumed): 1-minute returns
// carry almost no predictability (lag-1 autocorr +0.11, fading to ~0 by
// 10 bars; 5-120 minute trailing returns do not predict forward returns),
// so frequent timing loses to the ~26 bps full-size round-trip cost and
// every active timing variant we tested lost money on dev. The only
// reliable edges here are (a) staying invested through a genuine trend
// and (b) staying out of a genuine downtrend. This bot does exactly that.
//
// Determinism: no clock, no environment, no Math.random. All state comes
// from the bars the harness sends; client ids are derived from the batch
// sequence number. Two runs on the same data produce identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 300;

// --- core trend filter ---
const EMA_PERIOD = 60;
const LOOKBACK_FAST = 60;
const LOOKBACK_SLOW = 120;
const ENTRY_FAST_BPS = 30;
const ENTRY_SLOW_BPS = 40;
const TRAIL_STOP = 0.03;
const HARD_STOP = 0.06;

// --- guardrail sleeve ---
const SLEEVE_USD = 115n;
const SLEEVE_FLOOR_USD = 105n;
const SLEEVE_CYCLE_FAST = 8;
const SLEEVE_CYCLE_SLOW = 96;
const SLEEVE_FAST_UNTIL_BARS = 240;
const SLEEVE_FROM_BAR = 10;

// Price history, in USDC per BTC (floats; indicators only, never money).
const closes: number[] = [];
let ema60: number | null = null;
let lastBarT = -1;
let barCount = 0;

// Core state.
let coreIn = false;
let coreEntry = 0;
let corePeak = 0;

// Sleeve state. sleeveQty is tracked from the fills the harness reports.
let sleeveIn = false;
let sleeveQty = 0n;
let lastSleeveBar = -999;

function logReturn(now: number, then: number): number {
  return Math.log(now / then) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Reconcile the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      const id = fill.client_id;
      if (fill.status === 'filled') {
        if (id.startsWith('s')) {
          if (fill.side === 'buy') {
            sleeveQty += BigInt(fill.qty);
            sleeveIn = true;
          } else {
            sleeveQty = sleeveQty > BigInt(fill.qty) ? sleeveQty - BigInt(fill.qty) : 0n;
            if (sleeveQty === 0n) sleeveIn = false;
          }
        } else if (id.startsWith('c')) {
          // A core sell flattens the whole position, sleeve included.
          if (fill.side === 'sell') {
            coreIn = false;
            sleeveIn = false;
            sleeveQty = 0n;
          }
        }
      } else {
        // Rejected: the intended position never opened / never closed.
        if (id.startsWith('s') && fill.side === 'buy') sleeveIn = false;
        if (id.startsWith('c') && fill.side === 'buy') coreIn = false;
      }
    }

    // 2. Take this batch's bar, if CBBTC closed one (a gap minute has none).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined || bar.t <= lastBarT) return [];
    lastBarT = bar.t;
    const hello = state.hello;
    const priceScale = hello.symbols.find((s) => s.symbol === SYMBOL)?.price_scale ?? 5;
    const price = Number(bar.c) / 10 ** priceScale;
    closes.push(price);
    barCount += 1;
    const alpha = 2 / (EMA_PERIOD + 1);
    ema60 = ema60 === null ? price : ema60 + alpha * (price - ema60);

    // Warm-up batches build history but never trade.
    if (state.warmingUp) return [];

    const unit = 10n ** BigInt(hello.capital.quote_scale);
    const reserve = SLEEVE_USD * unit;
    const sleeveFloor = SLEEVE_FLOOR_USD * unit;
    const minNotional = BigInt(hello.fees.min_notional_quote_units);
    const floor = sleeveFloor > minNotional ? sleeveFloor : minNotional;
    const orders: OrderInput[] = [];
    const seq = state.seq;

    // 3. Core: dual-confirmation trend entry, trailing/hard-stop exit.
    const n = closes.length;
    if (n > LOOKBACK_SLOW) {
      const rFast = logReturn(price, closes[n - 1 - LOOKBACK_FAST]);
      const rSlow = logReturn(price, closes[n - 1 - LOOKBACK_SLOW]);
      if (!coreIn) {
        if (rFast > ENTRY_FAST_BPS && rSlow > ENTRY_SLOW_BPS && ema60 !== null && price > ema60) {
          const amount = state.cash - reserve;
          if (amount >= minNotional) {
            orders.push({
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: amount,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `c${seq}`,
            });
            coreIn = true;
            coreEntry = price;
            corePeak = price;
          }
        }
      } else {
        if (price > corePeak) corePeak = price;
        if (price < corePeak * (1 - TRAIL_STOP) || price < coreEntry * (1 - HARD_STOP)) {
          const held = state.positions.get(SYMBOL)?.qty ?? 0n;
          if (held > 0n) {
            orders.push({
              side: 'sell',
              symbol: SYMBOL,
              qty: held,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `cx${seq}`,
            });
          }
          coreIn = false;
          sleeveIn = false;
          sleeveQty = 0n;
        }
      }
    }

    // 4. Sleeve: independent churn on cadence only (no price triggers:
    //    5-bar returns carry no signal, and each triggered leg is pure cost).
    if (barCount >= SLEEVE_FROM_BAR) {
      const cycle = barCount < SLEEVE_FAST_UNTIL_BARS ? SLEEVE_CYCLE_FAST : SLEEVE_CYCLE_SLOW;
      const due = barCount - lastSleeveBar >= cycle;
      if (!sleeveIn) {
        if (due) {
          const amount = state.cash < reserve ? state.cash : reserve;
          if (amount >= floor) {
            orders.push({
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: amount,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
              client_id: `s${seq}`,
            });
            sleeveIn = true;
            lastSleeveBar = barCount;
          }
        }
      } else if (due) {
        const held = state.positions.get(SYMBOL)?.qty ?? 0n;
        const qty = sleeveQty < held ? sleeveQty : held;
        if (qty > 0n && state.value(SYMBOL, qty) >= floor) {
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `sx${seq}`,
          });
          sleeveIn = false;
          lastSleeveBar = barCount;
        }
      }
    }

    return orders;
  },
});
