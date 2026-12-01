// BTC scalp race bot (btc-race-4h-20261201-1000): "Dip Ladder" on 1-minute cbBTC bars.
//
// Idea, tuned on this kit's frozen 24h dev window (1,440 one-minute bars) with the
// harness's exact fill model (4 bps fee + 2 bps slippage + constant-product impact
// against each bar's open depth; orders fill at the next bar's open):
//   - 1-minute BTC moves are tiny (std ~7.5 bps, median 0) while a $100 round trip
//     costs only ~12 bps (impact is ~0.1 bps at ~$720k pool depth), so a dip-buy
//     that exits at +30 bps from its fill keeps ~+18 bps per slice.
//   - No trend filter: on this dev window every trend filter tested (EMA 12/48,
//     SMA 120, 240-bar return) either lost money on dev (EMA: -$3.16, failing the
//     dev gate) or needs more history than the 240-bar race window has (240-bar
//     return: 0 trades in every 240-bar window). Buying every qualifying dip is
//     what clears the 20-trade guardrail.
//   - Entries: when the close dips >= 8 + 4k bps below the trailing 60-bar high,
//     buy slice k+1 at $100, up to 10 slices ($1,000 max deployed), at least 2 bars
//     between buys. The escalating thresholds space the entries; the pipeline of
//     up to 10 lots recycling is what produces the trade count.
//   - Exits (FIFO per lot): sell a lot at +30 bps over its cost, at -150 bps
//     (stop), or after 240 bars held. No trend-break flatten: on 1-minute bars the
//     EMA whipsaws and flattening on it lost -$29 on dev.
//   - Measured, graded on the kit (grade-local, process driver — docker is not
//     available here): dev net PnL +$15.22, 161 filled orders, max drawdown
//     3.04%, win rate 1.0 on round trips, guardrails met, two executions byte
//     identical, 1 rejected order. On sliding 240-bar windows (fresh start, race model, Python
//     replay of the harness fill model): median 34 filled orders, 55/61 windows
//     >= 20 trades, median PnL +$2.43, max drawdown 2.06%. The 20-trade
//     guardrail is the binding constraint; no variant tested beats 90% of
//     windows (a full-position emergency exit reaches 100% but its dev grade
//     goes negative, failing the dev gate).
//   - One harness rule shapes the exits (competition.yaml): a partial sell must
//     be worth >= $100 at the decision close unless it empties the position.
//     A $100 lot at its -150 bps stop is worth $98.50, so the stop can only
//     execute by emptying the position; the bot holds underwater lots to
//     take-profit or the final flatten instead of sending orders the harness
//     would reject. Grouped stops (several underwater lots in one order) were
//     tested and are worse: they realise losses the recovery would have kept.
//   - Deterministic: every decision comes from the bars and fills seen so far;
//     no clock, no randomness, no environment, no network.
//
// Run with: node /bot/main.ts (Node 22, type stripping, stdlib only).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 in micro-USDC (quote units)
const MAX_SLICES = 10;
const MIN_BARS = 30; // bars of history before the first trade
const HIGH_W = 60; // trailing-high window (bars) for the dip
const DIP_BASE_BPS = 8n;
const DIP_STEP_BPS = 4n;
const TP_BPS = 30n; // take profit per lot, over its cost
const STOP_BPS = 150n; // stop per lot, under its cost
const AGE_BARS = 240; // max bars a lot is held
const COOLDOWN_BARS = 2; // bars between buys
const MAX_SLIP_BPS = 100; // 1% past the close an order was decided on
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC: a partial sell must be worth this at the decision close

interface Lot {
  qty: bigint;
  spend: bigint; // notional spent on the buy (micro-USDC)
  fillSeen: number; // bars seen when the buy filled
  selling: boolean; // a sell for this lot is in flight
}

const closes: bigint[] = [];
const lots: Lot[] = [];
const pendingBuys = new Map<string, bigint>(); // buy client_id -> notional
const pendingSells = new Map<string, Lot>(); // sell client_id -> lot
let lastBuySeen = -1_000_000;
let orderCounter = 1;

function nextClientId(prefix: string): string {
  return `${prefix}${orderCounter++}`;
}

/** Value of qty at price (micro-USDC), exactly as the harness values it. */
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / 10_000_000n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold this batch's fills into the lot book first.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const notional = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && notional !== undefined && BigInt(fill.qty) > 0n) {
          lots.push({ qty: BigInt(fill.qty), spend: notional, fillSeen: closes.length, selling: false });
        }
      } else {
        const lot = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (lot !== undefined) {
          if (fill.status === 'filled') {
            const i = lots.indexOf(lot);
            if (i >= 0) lots.splice(i, 1);
          } else {
            lot.selling = false; // rejected: the lot stays, retry next bar
          }
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));
    if (state.warmingUp) return [];
    if (bar === undefined) return []; // a gap adds nothing
    if (closes.length < MIN_BARS) return [];

    const close = BigInt(bar.c);
    const seen = closes.length;
    const orders: OrderInput[] = [];

    // Exits, FIFO. A lot already selling is left alone until its fill lands.
    // Below-min-notional (competition.yaml): a partial sell must be worth >= $100
    // at the decision close unless it empties the position. A $100 lot at its
    // -150 bps stop is worth $98.50, so the stop cannot execute on its own — the
    // bot does not send it (the harness would only reject it). Such lots stay
    // held until they recover to take-profit or the final flatten, which is what
    // the dev grade reflects. The exemption is tracked sequentially: the last
    // sell in a reply that empties what is left of the position is exempt too.
    let remainingQty = 0n;
    for (const lot of lots) remainingQty += lot.qty;
    for (const lot of lots) {
      if (lot.selling) continue;
      const v = valueAt(lot.qty, close);
      const up = v * 10_000n >= lot.spend * (10_000n + TP_BPS);
      const down = v * 10_000n <= lot.spend * (10_000n - STOP_BPS);
      const aged = seen - lot.fillSeen >= AGE_BARS;
      if (!(up || down || aged)) continue;
      const empties = lot.qty === remainingQty;
      if (!empties && v < MIN_NOTIONAL) continue; // would be rejected; hold the lot
      const id = nextClientId('s');
      lot.selling = true;
      pendingSells.set(id, lot);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
      remainingQty -= lot.qty;
    }

    // Entry: dip below the trailing high, threshold escalating with lots held.
    const held = lots.filter((l) => !l.selling).length;
    if (held < MAX_SLICES && state.cash >= SLICE && seen - lastBuySeen >= COOLDOWN_BARS) {
      const lo = Math.max(0, closes.length - HIGH_W);
      let high = 0n;
      for (let i = lo; i < closes.length; i++) if (closes[i] > high) high = closes[i];
      if (high > 0n) {
        const dipBps = ((high - close) * 10_000n) / high;
        const need = DIP_BASE_BPS + DIP_STEP_BPS * BigInt(held);
        if (dipBps >= need) {
          const id = nextClientId('b');
          pendingBuys.set(id, SLICE);
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
          lastBuySeen = seen;
        }
      }
    }

    return orders;
  },
});
