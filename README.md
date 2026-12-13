# Pump.fun Sharpest Sprint Bot

![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ukyo9k/pump-fun-sharpest-sprint-bot/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ukyo9k/pump-fun-sharpest-sprint-bot/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).

## Strategy

Selective momentum with fast, mechanical exits, built for capital
preservation on a 10 SOL paper portfolio:

- **Entries** only on young bonding curves (under ~6 minutes old) that
  already hold 5–40 SOL of real reserve and show proven demand in the
  last ~30 seconds: at least 2.5 SOL net inflow, eight or more distinct
  buyers, buys dominating sells, no single buyer dominating the flow,
  and a price rise of 10–50% (momentum, but not yet vertical).
- **Sizing** is small and fixed: 0.05 SOL per trade, capped at 0.9% of
  the curve's real reserve, at most five open positions, one position
  per coin, and never re-entering a coin already round-tripped.
- **Exits** are rules, not opinions: +20% take-profit, a trailing stop
  once a trade is +12% (giving back at most 8% from the peak), a −10%
  stop-loss, a time stop for trades that go nowhere, and an immediate
  exit when sell flow overwhelms the curve.
- **Guardrails**: if the window is deep and fewer than twenty coins
  have been round-tripped, entry filters relax in two stages so the
  minimum-activity bar is cleared without loosening the strict filters
  early.
- **Deterministic**: no clocks, no randomness; candidates are ranked by
  score with the mint address as tie-break, so two runs over the same
  data emit identical orders.

## Run

`main.ts` speaks the `agent-fun/replay/v2` protocol over stdin/stdout:
one `hello` line, then one `batch` line per slot, answering each batch
with a reply line of orders. It runs on Node 22 with no dependencies:

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
