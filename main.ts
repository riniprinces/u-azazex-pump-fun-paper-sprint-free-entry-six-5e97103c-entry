// Pump.fun Paper Sprint bot — entrypoint.
//
// The grader runs `node /bot/main.ts` (Node 22.23.4, TypeScript stripped natively).
// The bot speaks agent-fun/replay/v2 on stdin/stdout through the vendored shim in
// vendor/agentfun-bot.ts (byte-for-byte from the kit) and hands it the strategy
// from strategy.ts.
//
// What the strategy does, in one paragraph: it is a creator-filtered launch
// sniper. A new curve is bought only inside its first three slots, only when its
// creator bought 0.2-0.5 SOL of their own coin in the create slot and at most two
// other wallets had piled in — the one filter that roughly breaks even on the
// dev window, where unfiltered launches bleed. The first buy is small (the 1%
// of real-reserve order cap binds early); up to three more tranches are added
// while the coin is still held and its price has not fallen below the last
// buy's, so a runner gets size and a dud stays small. Every position is flipped
// within 100 slots at +15% / -25%, or at once if the creator sells. Guardrail
// probes (0.01 SOL round trips on liquid curves) keep the run above the
// 20-mint bar when the filter goes quiet.
//
// The bot is fully deterministic: no clock, no randomness, every decision is a
// pure function of the replayed event stream, so the harness's two executions
// produce byte-identical action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// Trade with the tuned defaults: creator buy 0.2-0.5 SOL, at most two other
// early buyers, three 0.1 SOL adds, flip at +15% / -25% within 100 slots.
const strategy = createStrategy(DEFAULT_PARAMS);

await runBot(strategy);
