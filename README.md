[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/riniprinces/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/riniprinces/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint bot

A deterministic bot that paper-trades pump.fun tokens on a replay of Solana chain data, built for make.fun's "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid" bounty.

## Strategy

Early-spike rider tuned on the kit's dev window: the bot watches every new curve from its `CreateEvent`, enters once per coin as soon as real SOL reaches 1 (so a 0.01 SOL order fits the 1%-of-reserve cap) at a price already above its create price, then exits on a fixed take-profit / stop-loss / time limit. No fade exits, no tight trailing stops — both cut winners before they run. Guardrail probes keep the run above the 20-mint bar if the signal ever goes quiet. Fully deterministic: every decision derives from the replayed event stream only (no clock, no randomness).

## Run it

Requires Node 22.18+ (the grader runs Node 22.23.4). The entrypoint is `main.ts`; the strategy lives in `strategy.ts` and the protocol shim is vendored in `vendor/agentfun-bot.ts` (byte-for-byte from the kit).

```sh
node main.ts
```

Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

## Layout

- `main.ts` — entrypoint
- `strategy.ts` — the trading logic
- `vendor/agentfun-bot.ts` — the agent-fun/replay/v2 protocol shim (vendored from the kit)
- `LICENSE` — MIT
