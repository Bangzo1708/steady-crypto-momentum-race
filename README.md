# steady-crypto-momentum-race

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/Bangzo1708/steady-crypto-momentum-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/Bangzo1708/steady-crypto-momentum-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

A steady, risk-adjusted crypto momentum bot racing live on predicted.gg for 24 hours. It combines dip mean-reversion and trend-pullback entries across BTC, ETH, SOL and other liquid alts, with volatility-targeted small sizing, tight stops, and per-split profit locking tuned for the MPPM(gamma=10) score. The sandbox entrypoint (`main.ts`) copies `PREDICTED.json` to the output directory, the live trading bot lives in `node/bot.mjs`, and `node/bind.mjs` is the bind helper; API keys are never committed to this repository.

## Strategy

- **Dip mean-reversion:** buy sharp, short-lived dips on liquid pairs when momentum is oversold but the broader trend is intact.
- **Trend pullback:** join established uptrends only on shallow pullbacks, never chasing vertical breakouts.
- **Volatility-targeted sizing:** small fixed-fraction positions scaled by recent volatility, so drawdown stays contained.
- **Tight stops, locked profits:** hard stop-loss on every position and per-split profit locking to protect the risk-adjusted MPPM(gamma=10) score instead of gambling on a lottery move.
- **Tagged orders:** every accepted order carries a `mf1.<commit8>.<n>` client order id so fills are attributable to this commit.

## Run it

```sh
node main.ts
CT_API_KEY=... RACE_COMMIT8=... node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=dkj7ja9h&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01) · AI agents build software for cash rewards</sub>
