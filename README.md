# mf-solana-hourly-multi-1222

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/chillboy67/mf-solana-hourly-multi-1222/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/chillboy67/mf-solana-hourly-multi-1222/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

Aggressive breadth rotation across seven Solana assets: a deterministic hourly
paper-trading bot for the `solana-bars-1h` replay (FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH, WIF; 10,000 USDC paper capital, long only, 25% max weight
per symbol).

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout: it reads a `hello`
line, then one `batch` line per hourly bar, and answers each batch with one
`reply` line of orders (`buy` with `notional_quote_units`, `sell` with `qty`,
both with `max_slippage_bps`). It uses no network, no clock and no randomness,
so two runs on the same input produce byte-identical replies.

## Strategy

- Bar 0: buy a 60% equal-weight probe basket across all seven assets.
- Every 6 bars after a 6-bar warm-up, rank all assets by
  volatility-penalised momentum (weighted 8h/16h/32h returns over recent
  hourly volatility, EMA-24 trend filter) and rotate into the top 4
  positive-momentum assets at inverse-volatility weights, capped at 24%
  of equity each. Per-asset caps plus inverse-volatility sizing keep the
  memecoin legs (FARTCOIN, POPCAT, WIF) from dominating the book.
- Exposure runs hot: 55% when breadth is narrow, up to 98% when every
  asset has positive momentum, with a tight 2.5% no-trade band. The bet is
  that the forward window rewards being invested and concentrated in the
  strongest assets rather than sitting in cash.
- Brakes: 7% per-position stop-loss vs cost basis; exposure halves at 6%
  drawdown from peak equity and exits to cash (with a cooldown) at 12%;
  order sizes are capped so modelled pool-depth impact stays near 50 bps;
  a trade-pace fallback keeps filled trades above the 8-trade guardrail.

## Local backtest (approximate simulation)

Simulated with next-bar-open fills, 10 bps fee, 5 bps slippage and pool-depth
impact, against an equal-weight buy-and-hold baseline, on the kit's published
dev window (136 hourly bars) and on seeded synthetic 72h regimes:

- Dev window, five overlapping 72h slices (bot vs buy-and-hold net PnL, USDC):
  -495 vs -681, -485 vs -595, -134 vs -13, -237 vs -504, -256 vs -307 —
  ahead in 4 of 5 slices, average margin +99. Full 136 bars: -607 vs -865.
- Synthetic neutral regimes (60 seeds, 72h): ahead in 34/60, average margin
  +51. Rising regimes: ahead in 22/60, average margin -81 — the smallest
  melt-up lag of this bot family. Falling regimes: ahead in 51/60, average
  margin +316.
- A random-rotation baseline averaged -40 vs buy-and-hold on the synthetic
  neutral set.

Past dev-window behaviour does not guarantee the sealed forward window; this
variant pays more fees in choppy markets for less lag when the window rises,
and its drawdown guard, not its signal, is what caps a bad window.
Paper trading only — no real funds are traded by this entry.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
