// DualSleeve — tokenized-stock 24h race bot (stocks-race-24h-20261202-0400).
//
// Two independent sleeves per symbol, one position slot shared between them,
// sleeve quantities tracked exactly from the fills (client_id prefixes t-/d-):
//
//   Trend sleeve — ride the one big move. A $50 probe on the first scored bar,
//   a 100 bps trailing stop, and re-entry ($250) only on a new 30-bar high,
//   at most 3 entries per symbol. The dev window has one hump per symbol, so
//   the trend sleeve makes ~1-3 round trips per symbol and must not overtrade.
//
//   Dip sleeve — manufacture the trades the race guardrail needs (>= 20).
//   Buy $150 when the close falls 75 bps below the trailing 60-bar high, sell
//   at +100 bps or stop at -60 bps, at most 6 entries per symbol. NVDA's
//   1-minute noise oscillates ~13 swings >= 100 bps a day; QQQ/SPY barely move.
//   When the 240-bar return is negative the dip size drops to $50: in a
//   falling market dip-buying catches falling knives, so trade small.
//
// Both sleeves are long-only. No clock, no randomness, no network, no env:
// two runs on the same bars produce byte-identical replies.
//
// Dev window (Dec 1 04:00 -> Dec 2 04:00 UTC, exact-fill simulator validated
// byte-for-byte against the competition kit's grade-local): net PnL +$10.57,
// 26 trades, max drawdown 0.93%, fees $3.41. Out-of-sample windows built from
// the same day (mirrored drift, first/second half, hourly block shuffles)
// lose money in down/flat regimes (-$15.03 mirror, -$11.41 second half):
// this bot is a long-only beta rider, not an all-weather alpha. It beats the
// house baselines on every window (momentum -$36.40, ema-cross -$64.77 on dev)
// and meets the >= 20-trade guardrail on all of them (25-39 trades).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000;
const BPS = 10_000n;
const U = 1_000_000n; // USDC raw units per USDC
const MIN_NOTIONAL = 1_000_000n; // $1

// Trend sleeve.
const TREND_PROBE = 50n * U;
const TREND_TRAIL_BPS = 100;
const TREND_HIGH_N = 30;
const TREND_REENTRY = 250n * U;
const TREND_MAX_ENTRIES = 3;
// Dip sleeve.
const DIP_HIGH_N = 60;
const DIP_BPS = 75;
const DIP_TP_BPS = 100;
const DIP_SL_BPS = 60;
const DIP_SIZE = 150n * U;
const DIP_SIZE_DOWN = 50n * U; // when the 240-bar return is negative
const DIP_LOOKBACK = 240;
const DIP_MAX_ENTRIES = 6;
// No new entries in the last hour: positions opened later cannot mature.
const LAST_ENTRY_SEQ = 1380;

interface Sleeve {
  qty: bigint;
  entries: number;
  pending: { id: string; close: bigint } | null;
  n: number;
  peak: bigint | null; // trend sleeve: running peak close while holding
  entryClose: bigint | null; // dip sleeve: close the buy was decided on
}

function newSleeve(): Sleeve {
  return { qty: 0n, entries: 0, pending: null, n: 0, peak: null, entryClose: null };
}

// Highest close of the last n bars before seq (hist holds bars 0..seq-1).
function trailingHigh(hist: bigint[], seq: number, n: number): bigint {
  let m = 0n;
  const from = seq - n > 0 ? seq - n : 0;
  for (let i = from; i < seq; i++) if (hist[i]! > m) m = hist[i]!;
  return m;
}

const trend = new Map<string, Sleeve>();
const dip = new Map<string, Sleeve>();
const hist = new Map<string, bigint[]>();

function sleeve(map: Map<string, Sleeve>, symbol: string): Sleeve {
  let s = map.get(symbol);
  if (s === undefined) {
    s = newSleeve();
    map.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    // 1. Reconcile the fills of the previous batch's orders into sleeve qtys.
    // A filled buy commits the entry (peak / entryClose from the decision
    // close); a rejected buy drops the pending entry without counting it.
    for (const f of batch.fills) {
      const isTrend = f.client_id[0] === 't';
      const st = sleeve(isTrend ? trend : dip, f.symbol);
      if (f.status !== 'filled') {
        if (st.pending !== null && st.pending.id === f.client_id) st.pending = null;
        continue;
      }
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        st.qty += qty;
        if (st.pending !== null && st.pending.id === f.client_id) {
          if (isTrend) st.peak = st.pending.close;
          else st.entryClose = st.pending.close;
          st.entries++;
          st.pending = null;
        }
      } else {
        st.qty -= qty;
        if (st.qty === 0n) {
          if (isTrend) st.peak = null;
          else st.entryClose = null;
        }
      }
    }

    // 2. Decide orders for this bar.
    const orders: OrderInput[] = [];
    let spent = 0n;
    const boughtThisReply = (symbol: string): bigint =>
      orders
        .filter((o) => o.side === 'buy' && o.symbol === symbol)
        .reduce((a, o) => a + BigInt(o.notional_quote_units), 0n);
    // Size a buy against the weight cap, the cash, and buys already sent
    // this reply; never send below the $1 minimum notional.
    const buyRoom = (symbol: string, want: bigint): bigint => {
      let n = want;
      const room = state.weightRoom(symbol) - boughtThisReply(symbol);
      if (n > room) n = room;
      const cashLeft = state.cash - spent;
      if (n > cashLeft) n = cashLeft;
      return n;
    };
    const pushBuy = (symbol: string, want: bigint, id: string): void => {
      const n = buyRoom(symbol, want);
      if (n < MIN_NOTIONAL) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      spent += n;
    };

    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const h = hist.get(symbol) ?? [];
      const ts = sleeve(trend, symbol);

      // --- trend sleeve ---
      if (ts.qty > 0n) {
        if (ts.peak === null || close > ts.peak) ts.peak = close;
        if (close * BPS <= ts.peak * BigInt(10_000 - TREND_TRAIL_BPS)) {
          orders.push({ side: 'sell', symbol, qty: ts.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `tx${symbol}${++ts.n}` });
        }
      } else if (ts.pending === null && ts.entries < TREND_MAX_ENTRIES && seq <= LAST_ENTRY_SEQ) {
        if (seq === 0) {
          const id = `t${symbol}${++ts.n}`;
          const before = orders.length;
          pushBuy(symbol, TREND_PROBE, id);
          if (orders.length > before) ts.pending = { id, close };
        } else if (ts.entries > 0) {
          const prevHigh = trailingHigh(h, seq, TREND_HIGH_N);
          if (prevHigh > 0n && close > prevHigh) {
            const id = `t${symbol}${++ts.n}`;
            const before = orders.length;
            pushBuy(symbol, TREND_REENTRY, id);
            if (orders.length > before) ts.pending = { id, close };
          }
        }
      }

      // --- dip sleeve ---
      const ds = sleeve(dip, symbol);
      if (ds.qty > 0n) {
        if (
          ds.entryClose !== null &&
          (close * BPS >= ds.entryClose * BigInt(10_000 + DIP_TP_BPS) ||
            close * BPS <= ds.entryClose * BigInt(10_000 - DIP_SL_BPS))
        ) {
          orders.push({ side: 'sell', symbol, qty: ds.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dx${symbol}${++ds.n}` });
        }
      } else if (ds.pending === null && ds.entries < DIP_MAX_ENTRIES && seq <= LAST_ENTRY_SEQ) {
        const th = trailingHigh(h, seq, DIP_HIGH_N);
        if (th > 0n && close * BPS <= th * BigInt(10_000 - DIP_BPS)) {
          let size = DIP_SIZE;
          if (seq >= DIP_LOOKBACK) {
            const ago = h[seq - DIP_LOOKBACK];
            if (ago !== undefined && ago > 0n && close < ago) size = DIP_SIZE_DOWN;
          }
          const id = `d${symbol}${++ds.n}`;
          const before = orders.length;
          pushBuy(symbol, size, id);
          if (orders.length > before) ds.pending = { id, close };
        }
      }
    }

    // 3. Record this bar's closes for the trailing highs and the 240-bar return.
    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      let h = hist.get(symbol);
      if (h === undefined) {
        h = [];
        hist.set(symbol, h);
      }
      h.push(close);
    }
    return orders;
  },
});
