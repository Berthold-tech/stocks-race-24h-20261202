# DualSleeve — tokenized-stock 24h race bot

[![Bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Berthold-tech/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Berthold-tech/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the make.fun "Race a tokenized stock trading bot live for
24 hours" bounty (`stocks-race-24h-20261202-0400`, $100, 50 places). It trades
four tokenized US stocks/ETFs on Solana (NVDAX, QQQX, SPYX, TSLAX) on 1-minute
on-chain bars, starting from $1,000 paper USDC. Node 22, stdlib only, protocol
`agent-fun/bars-replay/v1` (`vendor/makefun-bars.ts` is the competition kit's
SDK shim, byte-identical).

## Strategy — two sleeves per symbol

The dev window (Dec 1 04:00 → Dec 2 04:00 UTC) has essentially one hump per
symbol: first half strongly up, second half down. A pure trend rider makes
~10 trades — below the race's 20-trade guardrail — and forcing it to trade
more loses money to whipsaw. So the bot runs two independent sleeves per
symbol, sharing one position slot, with sleeve quantities tracked exactly
from the fills (client_id prefixes `t-` / `d-`):

1. **Trend sleeve — ride the one big move.** $50 probe on the first scored
   bar, 100 bps trailing stop, re-entry ($250) only on a new 30-bar high, at
   most 3 entries per symbol. No new entries in the last hour.
2. **Dip sleeve — manufacture the trades the guardrail needs.** Buy $150
   when the close falls 75 bps below the trailing 60-bar high, sell at
   +100 bps or stop at −60 bps, at most 6 entries per symbol. NVDA's
   1-minute noise oscillates ~13 swings ≥ 100 bps a day; QQQ/SPY barely
   move. When the 240-bar return is negative the dip size drops to $50:
   in a falling market dip-buying catches falling knives, so trade small.

Long-only, deterministic (no clock, no randomness, no network, no env):
two runs on the same bars produce byte-identical replies.

## Measured results

Exact-fill simulator, validated byte-for-byte against the competition kit's
`grade-local` (buy-and-hold and momentum baselines reproduce to the last
digit). The dev grade below is the simulator's number; `grade-local` on the
final `main.ts` must match it.

| Window | Net PnL | Trades | Max DD | Fees |
|---|---|---|---|---|
| **Dev window** (Dec 1 04:00 → Dec 2 04:00 UTC) | **+$10.57** | 26 | 0.93% | $3.41 |
| Mirror (drift inverted) | −$15.03 | 39 | 2.18% | $4.69 |
| First half only (uptrend) | +$10.93 | 25 | 0.93% | $3.41 |
| Second half only (downtrend) | −$11.41 | 20 | 1.15% | $2.79 |
| Hourly block shuffles (×3) | −$3.39 / −$6.51 / +$0.41 | 29 / 33 / 25 | — | — |

Per symbol on dev: NVDAX +$8.35 (18 trades), TSLAX +$1.82 (4), QQQX
+$0.44 (3), SPYX −$0.04 (1).

## Honest weaknesses

- **Long-only beta, not all-weather alpha.** The bot makes money when the
  market trends up and loses when it trends down or goes flat; its expected
  PnL on a random 24h window is slightly negative. It still beats the house
  baselines on every window tested (momentum −$36.40, ema-cross −$64.77,
  adx-momentum −$54.51, rsi-bollinger −$31.87 on dev) and meets the ≥ 20-trade
  guardrail on all of them (25–39 trades), which is what the top-50 race
  ranking rewards when most entries lose money.
- **Dev PnL overstates final results** (seen on every BTC race bot so far:
  TrendRider dev +$17.07 → final +$5.55). Treat +$10.57 as an upper bound,
  not a forecast.
- **QQQ/SPY contribute almost nothing** — they are too flat at 1-minute
  resolution to trade; the bot is effectively an NVDA bot with a TSLA kicker.
