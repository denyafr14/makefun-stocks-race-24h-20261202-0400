[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/denyafr14/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/denyafr14/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Race 24h — rotation + dip-reversion bot

A long-only bot for make.fun's `stocks-race-24h-20261202-0400`: it trades
four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on
1-minute bars with $1,000 of paper money.

Two legs share one position map: (1) rotation holds the top 2 assets by
trailing 60-bar return every 120 bars, only when the return is positive,
25% of equity each; (2) dip buys NVDAX/TSLAX at 60 bps below EMA-120
while EMA-120 is at or above EMA-240, 40% of equity, exiting at
EMA-120 +30 bps, +300 bps take-profit, or −200 bps stop. A 5%
peak-drawdown guard flattens everything and halts.

Dev grade (local, grade-local): net PnL **+$7.92**, 26 trades, max
drawdown 0.84%, fees $7.46 — the only entry of the kit baselines that
both passes the dev gate and meets the guardrails on this window.
