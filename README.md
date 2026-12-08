[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zhulan1011-stack/pump-fun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zhulan1011-stack/pump-fun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Dip-Buying Paper Bot with Hard Risk Limits

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Bot Sprint
(`pumpfun-replay` / `agent-fun/replay/v2`), ranked by net PnL on a forward
6-hour window.

Why this design: on the dev window every momentum-chasing variant we graded
(ours and the kit's pilots) lost money — pump.fun coins revert violently and
round-trip fees run near 3%. The only approach that graded near breakeven was
buying *stabilising dips in established coins* and taking small, fast profits.
The bot is built to generalise to an unseen window, not to fit the dev data.

Strategy (see `strategy.ts` for the full rationale):

- **Two-tier dip entries.** Tier A (full size, 0.06 SOL): a coin with at
  least 20 SOL of real reserves, heavy two-sided trade (60+ trades, 20+
  distinct buyers, buy share ≥ 55%), pulled back 12–35% from its window high,
  no longer falling, with buyers returning. Tier B (a third of the size) uses
  looser thresholds so the run still clears the contest's 20-distinct-coin
  guardrail in a quiet window; it stops once 30 distinct coins have traded.
  One entry per coin, no pyramiding.
- **Fast, mechanical exits.** Take-profit at +12%, a trailing stop armed at
  +6%, a stop-loss at −10%, and a 900-slot time stop — small bounces are
  banked instead of being given back.
- **Portfolio brakes.** New buying stops if marked equity draws down 25% from
  its peak; at 40% the bot liquidates and stands down, protecting the
  contest's 50% max-drawdown guardrail.

Dev-window grade of this build: net PnL −0.071 SOL on 10 SOL paper capital
(max drawdown 1.1%, 31 round trips, guardrails met) versus −9.61 SOL for the
kit's momentum pilot and 0 for holding cash. A 12-copy stress run of the
previous build reported median −0.10 SOL (p90 −0.03): on falling windows this
bot loses a little; it is built to stay near breakeven there and to compound
small dip bounces when the window is friendlier.

The bot reads only batch data and slot numbers — no clock, no environment,
no randomness — so its two graded executions agree byte for byte.

Layout: `main.ts` (entry point), `strategy.ts` (the strategy),
`vendor/makefun-bot.ts` (the kit's SDK shim, copied unchanged).
