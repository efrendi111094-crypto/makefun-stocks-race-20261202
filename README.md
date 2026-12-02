# makefun-stocks-race-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/efrendi111094-crypto/makefun-stocks-race-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/efrendi111094-crypto/makefun-stocks-race-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot that trades the four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX,
TSLAX) against USDC, minute by minute, in the [make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400)
24-hour stocks race. It runs two sleeves plus a washout hedge, because the
dev window and the race window reward different behaviour: the dev gate only
needs a profit, while the race needs at least 20 trades and is decided by
net PnL over 24 hours.

CORE — one regime-gated breakout ride per asset ($300 each). It buys a fresh
2-hour high only while the trend points up (close above the 240-bar EMA, the
12-bar EMA above the 48-bar EMA, the 48-bar EMA rising over 30 bars, 60-bar
return above +40 bps), rides it with a wide trailing stop (-100 bps once
+120 bps up), a -80 bps hard stop and a 360-bar time stop. At most one core
round trip per asset; two consecutive stopped core trades block that
asset's core for the rest of the window.

SCALP — small momentum-continuation trades that keep the trade count above
the 20-trade guardrail. It buys a fresh 30-bar high with 15-minute momentum
behind it, under the same trend gate, in $30 slices (up to 3 per asset),
exiting at +120 / -60 bps.

WASHOUT — a tiny sleeve for down days: after a real washout (150+ bps below
the 4-hour high) it buys only a sharp 15-minute bounce (+50 bps), $25 a
trade, at most 2 per asset. On a falling day the other two sleeves sit out,
so this one keeps the bot trading instead of stranded below the
trade-count bar.

Why no 1-minute scalping: on 1-minute bars the noise (NVDAX ~6 bps, SPYX
under 1 bp per bar) is far smaller than the ~30 bps round-trip cost, so
buying every dip has no edge once fees are counted — the previous BTC race
entry lost exactly that way (5 round trips, 20% win rate, -$21.60). Real
money on this timeframe comes from riding multi-hour swings, which is what
the core does; the scalp sleeve is nearly breakeven by design and exists
to buy the guardrail, not the PnL.

Results (kit harness, exact cost model): dev-window PnL **+$16.84 net**,
32 trades, win rate 0.46, max drawdown 0.42%, 0 rejected orders. The core
caught the morning NVDAX rally (+$10.50) and the TSLA rally (+$5.77);
the scalp sleeve finished at -$0.10.

## Layout

- `main.ts` — the bot (Node 22, stdlib only, speaks agent-fun/bars-replay/v1)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=tzrh51cg&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
