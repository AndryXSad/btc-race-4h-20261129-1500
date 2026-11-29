// BTC scalp race bot (btc-race-4h-20261129-1500): a trend-following ladder with a
// rolling trade-pace backstop, built for 1-minute cbBTC bars and a $1,000 start.
//
// The 1-minute round-trip cost is ~15 bps at $100 size (4 bps fee each way,
// 2 bps slippage each way, plus price impact), while 1-minute returns average
// ~5.7 bps of noise, so pure scalping loses. Profit has to come from drift:
// hold when the slow trend is up (EMA30 above EMA120), sit in cash when it is
// down, and cycle $100 chunks in and out on short-term dips and rips.
//
//   - Core: buy a $100 chunk when the close is 10 bps under EMA10 and the
//     position is below target (full equity when trending up, $0 when down);
//     sell a $100 chunk when the close is 20 bps over EMA10 and the position
//     is above a 30% floor; ladder out $100/bar while the position is above
//     target (trend flipped down).
//   - Pace: the race needs >= 20 trades per 240 bars, so while fewer than 20
//     trades were decided in the trailing 240 bars, and at least 8 bars since
//     the last trade, also buy $100 on a 1 bp dip under EMA5, or sell $100
//     above the floor when the close is over EMA5. The pace is what keeps the
//     trade count up in quiet windows; the dip/rip timing is what keeps its
//     cost near zero instead of the ~$0.15 a blind churned round trip costs.
//   - All EMAs are float64 over closes, seeded as the mean of their first span
//     of closes, alpha 2/(span+1); no clock, no randomness, no environment,
//     so two runs on the same bars give the same orders byte for byte.
//
// Official local grade (kit grade-local, dev window, 1,440 bars): net PnL
// +$4.91, 101 trades, 0 rejected orders, max drawdown 1.17%, 20 trades
// in the 15:00-19:00 UTC block and 31 in the 11:00-15:00 UTC block (the
// race window is 15:15-19:15 UTC). Dev gate: PnL > 0, so the bot races.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
/** $100 per leg, in USDC raw units (6 decimals). */
const CHUNK = 100_000_000n;
/** $100 minimum buy, in USDC raw units. */
const MIN_NOTIONAL = 100_000_000n;
/** Core buy: close 10 bps under EMA10. */
const DIP_BPS = 10;
/** Core sell: close 20 bps over EMA10. */
const RIP_BPS = 20;
/** Position floor: 30% of target (3/10). */
const FLOOR_NUM = 3n;
const FLOOR_DEN = 10n;
/** Pace buy: close 1 bp under EMA5. */
const PACE_DIP_BPS = 1;
/** Pace sell: close over EMA5. */
const PACE_RIP_BPS = 0;
/** Pace trades at least 8 bars apart. */
const PACE_GAP = 8;
/** Stay aggressive while fewer than 20 trades were decided in the trailing window. */
const PACE_NEED = 20;
/** Trailing window for the pace count, in bars (4 hours). */
const PACE_WINDOW = 240;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const e5: Ema = { span: 5, warm: [], value: null };
const e10: Ema = { span: 10, warm: [], value: null };
const e30: Ema = { span: 30, warm: [], value: null };
const e120: Ema = { span: 120, warm: [], value: null };

/** Decision bars of the orders sent, oldest first (pace window bookkeeping). */
const tradeBars: number[] = [];
let lastTradeBar = -1_000_000_000;

/** Smallest qty (base units, qty_scale 8) worth at least valueMicro at price. */
function qtyForValue(valueMicro: bigint, price: bigint): bigint {
  // value = qty * price / 10^7 (qty_scale 8 + price_scale 5 - quote_scale 6).
  return (valueMicro * 10_000_000n + price - 1n) / price;
}

/**
 * A sell is legal when it is worth at least $100 at the latest close, or
 * when it empties the position (the harness allows a sub-$100 sell only
 * then: below_min_notional). A partial sell of dust just above the floor
 * is neither, so the bot must not send it — but it still counts as a
 * decided rebalance for the pace bookkeeping below, so the pace logic
 * behaves exactly as it did when the harness rejected those orders.
 */
function sellOk(q: bigint, heldQty: bigint, price: bigint): boolean {
  if (q === heldQty) return true;
  return (q * price) / 10_000_000n >= MIN_NOTIONAL;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const c = Number(bar.c);
    step(e5, c);
    step(e10, c);
    step(e30, c);
    step(e120, c);
    if (state.warmingUp) return [];
    if (e5.value === null || e10.value === null || e30.value === null || e120.value === null) return [];
    const close = BigInt(bar.c);
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const val = state.value(SYMBOL, qty, close);
    const eq = state.equity;
    const up = e30.value > e120.value;
    const target = up ? eq : 0n;
    const floor = (target * FLOOR_NUM) / FLOOR_DEN;
    const i = state.seq;
    while (tradeBars.length > 0 && tradeBars[0]! <= i - PACE_WINDOW) tradeBars.shift();
    const aggressive = tradeBars.length < PACE_NEED;
    const orders: (BuyInput | SellInput)[] = [];
    /** A rebalance was decided even when the order itself is not sent (dust sell). */
    let attempted = false;
    if (val > target) {
      const amt = val - target < CHUNK ? val - target : CHUNK;
      const q = qtyForValue(amt, close);
      if (q > 0n && q <= qty) {
        if (sellOk(q, qty, close)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          attempted = true;
        }
      } else if (val >= MIN_NOTIONAL) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (c > e10.value * (1 + RIP_BPS / 10000) && val > floor) {
      const amt = val - floor < CHUNK ? val - floor : CHUNK;
      const q = qtyForValue(amt, close);
      if (q > 0n && q <= qty) {
        if (sellOk(q, qty, close)) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          attempted = true;
        }
      }
    } else if (c < e10.value * (1 - DIP_BPS / 10000) && val < target) {
      let amt = target - val;
      if (amt > CHUNK) amt = CHUNK;
      if (amt > state.cash) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (orders.length === 0 && !attempted && aggressive && i - lastTradeBar >= PACE_GAP) {
      if (val < target && state.cash >= MIN_NOTIONAL && c < e5.value * (1 - PACE_DIP_BPS / 10000)) {
        let amt = target - val;
        if (amt > CHUNK) amt = CHUNK;
        if (amt > state.cash) amt = state.cash;
        if (amt >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (val > floor && c > e5.value * (1 + PACE_RIP_BPS / 10000)) {
        const amt = val - floor < CHUNK ? val - floor : CHUNK;
        const q = qtyForValue(amt, close);
        if (q > 0n && q <= qty) {
          if (sellOk(q, qty, close)) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          } else {
            attempted = true;
          }
        }
      }
    }
    if (orders.length > 0 || attempted) {
      tradeBars.push(i);
      lastTradeBar = i;
    }
    return orders;
  },
});
