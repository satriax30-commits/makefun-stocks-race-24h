# Trend Ladder Rider

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/satriax30-commits/makefun-stocks-race-24h/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/satriax30-commits/makefun-stocks-race-24h/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

A trading bot for the make.fun bounty **"Race a tokenized stock trading bot live for 24 hours"**
(`stocks-race-24h-20261202-0400`, $100). It trades NVDAX, QQQX, SPYX and TSLAX on 1-minute
on-chain bars, long only, starting from $1,000 paper USDC.

## Strategy

On 1-minute bars these four xStocks mostly drift sideways and only rarely break into a
sustained directional move. Frequent trading loses to the ~42 bps round-trip cost (10 bps fee +
5 bps slippage each way, plus pool impact), so the bot trades rarely and only when a move is
already proven, then manages the ride in tranches:

1. **Core ride (trend)** — when an asset's close is up ≥ 100 bps over the last 60 bars and the
   last 15 bars agree (r15 ≥ 0), buy 35% of equity. A second tranche (+20% of equity) is added
   once the position is up 60 bps. Exit is a ladder: sell 1/3 at +100 bps, half of the rest at
   +200 bps, and let the remainder ride a trailing stop 100 bps below its peak close — or out
   when the 60-bar return turns below −25 bps, or a 150 bps stop.
2. **Leader–follower (follow)** — when any asset is leading (r60 ≥ 100 bps), a second asset
   whose own r60 is 50–99 bps joins with a small 10% stake and a quick take-profit/stop
   (+60/−50 bps, 80 bps trail, 240-bar cap). Market-wide moves in these names travel together,
   so the follower rides the same wave at a lower entry bar.
3. **Weak follow (weak)** — the same idea one notch lower (r60 35–49 bps), 5% stake,
   +50/−40 bps.
4. **Dip (dip)** — a sharp 30-bar drop (≥ 80 bps) that has started to bounce (5-bar return
   ≥ +25 bps) with real volatility behind it (ATR ≥ 2.5 bps) is bought small (20%) for a quick
   +60 bps, −80 bps stop, 180-bar cap.
5. **Activity floor** — the guardrail needs ≥ 20 filled orders. If fills are scarce late in the
   window (fewer than 10 by bar 900, fewer than 15 by bar 1200) the follower bar is loosened
   (r60 40, then 35; dip 70 bps), so a quiet day still produces enough trades. The floor is
   dormant on a normal day.

Every decision is a pure function of the bars the harness has sent (fixed universe order, no
clock, no environment, no randomness), so two runs on the same data produce identical orders.

## Dev results (grade-local, `--driver process`, 3 runs, identical)

| Metric | Value |
|---|---|
| Net PnL (dev, after all fees) | **+$11.73 USDC** |
| Trades | **23** (guardrail ≥ 20 ✓) |
| Max drawdown | **0.54%** (guardrail ≤ 25% ✓) |
| Sharpe (per-bar marks) | 0.035 |
| Fees paid | $3.63 USDC |
| Net PnL at 2× fees | +$8.09 USDC |
| Win rate | 60% |
| Rejected orders | 0 |
| `action_log_sha256` | `3a71e9868da4641deb57818cc3515ae37982a051a374454f1d032541514ca856` |
| `result_sha256` | `6ab2acf8e9c859e55e4be7636301276b608634a86cb8ee5e02ae688b938fc47c` |

All three runs produced byte-identical action logs (same `action_log_sha256` and
`result_sha256`), confirming determinism.

### Robustness

39 neighbouring parameter settings (±10–20% on every parameter: entry bar, trail, exit bar,
stakes, take-profits, stops, cooldowns, follower/dip bars) were swept in an offline simulator
that replicates the harness fill math exactly; **all 39 stayed profitable** (+$3.73 to
+$9.77, 19–26 trades, max drawdown ≤ 0.73%). Two neighbours were also re-checked with the
real `grade-local`: entry bar 110 bps → +$11.19 (19 trades), trail 80 bps → +$8.75
(26 trades, guardrails met).

### Baselines on the same dev window (grade-local, for regime context)

| Baseline | Net PnL | Trades |
|---|---|---|
| momentum | −$36.40 | 75 |
| ema-cross | −$64.77 | 175 |
| rsi-bollinger | −$31.87 | 77 |
| adx-momentum | −$54.51 | 126 |
| buy-and-hold | +$1.96 | 4 (guardrail: trades < 20) |

Every active baseline loses heavily on this window — the dev regime punishes frequent trading
(win rates ~10–13%). Trend Ladder Rider is the only one of these that is both profitable and
meets the guardrails.

## Run

```sh
node /bot/main.ts   # Node 22, TypeScript erasable syntax, stdlib only
```

Grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-identical to the kit's
- `LICENSE` — MIT
- `.makefun/owner.json` — entry claim file
