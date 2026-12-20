# Hourly Solana Trading Bot Sprint — volatility-adjusted momentum rotation

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/newmrd0003-create/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/newmrd0003-create/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

A long-only paper-trading bot for the `agent-fun/bars-replay/v1` hourly replay over seven
Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) with $10,000 of paper USDC.
The grader runs `node /bot/main.ts`; `vendor/makefun-bars.ts` is the kit's protocol shim.

## Strategy

- **Score:** each symbol is ranked by a volatility-adjusted blend of its 6/12/24-bar log
  returns (short horizons weighted most, each scaled by `1/sqrt(horizon)`, the blend divided
  by recent hourly volatility), so a steady climb outranks a whipsawing spike.
- **Trend filter:** only names with a positive score trading at/above their trailing mean
  (or strongly up over the last 6 bars) are eligible. If nothing qualifies, the book sits in
  cash — the way to beat buy-and-hold in a falling window.
- **Regime sizing:** the median 12-bar return across the universe sets the book at 4, 3 or 2
  names, each capped just under the hello weight cap, with weights mildly tilted to score.
- **Rebalance:** every 8 bars, with an incumbency bonus in the ranking to avoid paying
  fee + slippage + pool impact for marginal rotations; drifted weights are trimmed/topped up.
  Sells settle one bar before the buys they fund.
- **Exits between rebalances:** every bar is checked for a hard stop (-8% from cost) and a
  trailing exit (was up ≥6%, gave back ≥7% from peak); a stopped name is banned for 12 bars.

The bot is fully deterministic (no clock, randomness or environment reads), respects every
cap in the hello message, and never shorts or uses leverage.
