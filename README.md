# u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Qeiii87/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Qeiii87/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the pumpfun-replay template
(pumpfun-forward-6h, ranked by net PnL). It ignores fresh launches, waits for
a bonding curve that has survived a while and holds real SOL from several
distinct buyers, and buys only while net buy flow is still coming in near the
short-window price high. Exits are mechanical: an 18 percent take-profit, a
10 percent stop-loss, a trailing stop once in profit, a flow-reversal exit,
and a hard time limit. A pace guard relaxes the flow shape (never the
maturity rule) with smaller tickets if entries lag the pace needed for a
round trip on at least 20 coins inside six hours. No clock, no randomness,
no network: every decision is a pure function of the harness batches, so the
two graded executions produce identical action logs.

## Run it

```sh
node main.ts
```

The grader runs it as `node /bot/main.ts` and speaks the agent-fun/replay/v2
protocol over stdin and stdout; `vendor/makefun-bot.ts` is the kit SDK shim,
vendored byte for byte. On the dev window (grade-local, process driver) this
version scored +0.014 SOL net PnL over 73 counted coins with 1.46 percent
max drawdown, compliant with the guardrails. That is one historical window,
not a forecast: the final six hours are different data, and most coins in
this market end far below where they traded.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
