# BTC Scalp Race — Dip Ladder Bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/encangmulyana-lang/btc-scalp-race-02/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/encangmulyana-lang/btc-scalp-race-02/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A bot for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000)
(`btc-race-4h-20261201-1000`): it trades Coinbase Wrapped BTC (CBBTC) against USDC on
1-minute bars, starting from 1,000 USDC, long only, for the highest net PnL on a 4-hour
race window — and it must make at least 20 trades there to be prize-eligible.

## Strategy: dip ladder, no trend filter

One-minute BTC moves are tiny (std ~7.5 bps, median 0) while a $100 round trip costs
only ~12 bps (impact is ~0.1 bps at ~$720k pool depth), so a dip-buy that exits at
+30 bps from its fill keeps ~+18 bps per slice. On this kit's frozen 24h dev window
every trend filter tested (EMA 12/48, SMA 120, 240-bar return) either lost money on
dev (EMA: -$3.16, failing the dev gate) or needs more history than the 240-bar race
window has (240-bar return: 0 trades in every 240-bar window). Buying every
qualifying dip is what clears the 20-trade guardrail:

- **Entries:** when the close dips >= 8 + 4k bps below the trailing 60-bar high, buy
  slice k+1 at $100 each, up to 10 slices ($1,000 max deployed), at least 2 bars
  between buys. The escalating thresholds space the entries; the pipeline of up to
  10 lots recycling is what produces the trade count.
- **Exits (FIFO per lot):** sell a lot at +30 bps over its cost, at -150 bps (stop),
  or after 240 bars held. No trend-break flatten: on 1-minute bars the EMA
  whipsaws and flattening on it lost -$29 on dev.
- **Why $100 slices:** price impact is per fill against a fresh pool each bar, so
  ten $100 fills cost ~$0.14 of impact in total versus ~$1.56 for one $1,000 buy at
  dev depth.

## Measured results (harness fill model, exact)

- Dev window (1,440 bars), graded with the kit (`grade-local`, process driver):
  **net PnL +$15.22, 161 filled orders, max drawdown 3.04%, win rate 1.0 on
  round trips** (dev gate: PnL > 0 — passed; guardrails met; two executions
  byte identical; 1 rejected order).
- Sliding 240-bar windows, fresh start (race model, 61 windows, Python replay
  of the harness fill model): **median 34 filled orders, 55/61 windows >= 20
  trades, median PnL +$2.43, max drawdown 2.06%** (race guardrails: >= 20
  trades and DD <= 25%).
- The 20-trade guardrail is the binding constraint: no variant tested beats
  90% of windows. A full-position emergency exit reaches 100% of windows but
  its dev grade goes negative, failing the dev gate, so it was not used.
- One harness rule shapes the exits: a partial sell must be worth >= $100 at
  the decision close unless it empties the position, so a $100 lot at its
  -150 bps stop ($98.50) cannot be stopped out on its own — the bot holds
  underwater lots to take-profit or the final flatten instead of sending
  orders the harness would reject. Grouped stops were tested and are worse
  (they realise losses the recovery would have kept).

## Files

- `main.ts` — the bot (Node 22, type stripping, stdlib only, deterministic: every
  decision comes from the bars and fills seen so far; no clock, no randomness, no
  environment, no network).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
  (`sdk/makefun-bars.ts` from the competition kit), kept under `vendor/` so it is
  excluded from authorship counts.

## Reproduce

```sh
node cli/makefun.mjs grade-local --kit <path-to-kit> --bot .
```

The grade runs the bot twice on the frozen dev window and compares the two action
logs byte for byte.
