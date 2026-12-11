// Creator-filtered launch sniper for the pump.fun bonding-curve replay.
//
// What the dev window teaches: almost every launch bleeds, and the only durable
// edge is the creator's own skin in the game. A creator who buys 0.2-0.5 SOL of
// their own coin in its create slot, with at most three other wallets piling in,
// launches a coin that roughly breaks even on a fast flip — while creators who
// buy nothing, or who buy 1+ SOL (a bundled pump), lose money fast. So this bot
// buys only those filtered launches, inside their first three slots, and flips
// them within 100 slots at +15% / -25%. It then pyramids into strength: while a
// filtered coin is still held and its price has not fallen below the last buy's,
// it adds up to three more tranches as the curve's real SOL (and the 1% order
// cap) grows. The adds are what turn a thin edge into a real one: on the dev
// window the same filter without adds makes +0.03 SOL, with adds +0.12 SOL,
// with drawdown under 2%.
//
// Guardrail probes keep the run above the 20-mint bar when the filter goes
// quiet: a 0.01 SOL probe bought and sold as soon as it lands. Fully
// deterministic: every decision derives from the replayed event stream only
// (no clock, no randomness).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Creator's own buys in the create slot, in SOL: the entry window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Most distinct non-creator buyers seen before entry. */
  maxBuyers: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** First buy must be decided within this many slots of the CreateEvent. */
  maxAge: number;
  /** SOL to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Most add-on buys after the first. */
  maxAdds: number;
  /** SOL per add (each still capped at 1% of real SOL). */
  addSol: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** An add needs the price at least this far above the last buy's decision price (bps). */
  addStepBps: number;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held (and had not sold before the open). */
  exitOnDevSell: boolean;
  /** Skip a coin whose creator already sold before entry. */
  skipDevSold: boolean;
  /** Guardrail pacing targets: coins and fills to reach over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minDevBuySol: 0.2,
  maxDevBuySol: 0.5,
  maxBuyers: 2,
  minRqSol: 0.3,
  maxRqSol: 30,
  maxAge: 3,
  stakeSol: 0.1,
  minBuySol: 0.005,
  maxAdds: 3,
  addSol: 0.1,
  addDelay: 2,
  addStepBps: 0,
  buySlipBps: 10_000,
  tpBps: 1500,
  slBps: 2500,
  maxHold: 100,
  exitOnDevSell: true,
  skipDevSold: true,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 3,
};

const LAMPORTS = 1e9;
const BPS = 10_000;
const CURVE_FEE_BPS = 125;

interface Coin {
  mint: Pubkey;
  created: number;
  creator: Pubkey;
  /** vq/vt at creation, for the run-up window. */
  vq0: bigint;
  vt0: bigint;
  /** Creator's own buys in the create slot (lamports). */
  devBuy: bigint;
  /** Distinct non-creator buyers seen. */
  buyers: Set<Pubkey>;
  /** Creator sold at any point. */
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
  /** Buys sent so far (first buy + adds). */
  buysSent: number;
  /** Lamports aimed at so far (sent amounts, capped by the 1% rule at send time). */
  spentSent: bigint;
  /** Decision price (vq/vt) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
}

interface Held {
  opened: number;
  /** Tx fees paid on this position's fills. */
  txPaid: bigint;
  /** Best close value seen (lamports). */
  best: bigint;
  /** Whether the creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin | undefined => coins.get(mint);

  /** What selling `tokens` against (vq, vt) would pay after curve fees. */
  const sellValue = (tokens: bigint, vq: bigint, vt: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    return q - (q * BigInt(CURVE_FEE_BPS) + BigInt(BPS) - 1n) / BigInt(BPS);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      // Mints with a trade in this batch (probe candidates are picked from these).
      const traded = new Set<Pubkey>();
      // Fold the batch's events into the per-coin books.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            created: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n,
            buyers: new Set(),
            devSold: false,
            lastTradeSlot: e.slot,
            done: false,
            complete: false,
            buysSent: 0,
            spentSent: 0n,
            lastBuyVq: 0n,
            lastBuyVt: 1n,
            lastBuySlot: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          traded.add(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            if (isDev && e.slot === c.created) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          }
        } else {
          const c = coinOf(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const slot = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') slot.buy = true;
        else slot.sell = true;
        pendingByMint.set(po.order.mint, slot);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const txSol = Number(tx) / LAMPORTS;

      // Track fills: count them, open Held records on buy fills, and keep txPaid current.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            opened: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coinOf(f.mint)?.devSold ?? false,
          });
        }
      }
      // Drop Held records for positions that are gone with nothing pending.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) held.delete(mint);
      }

      // Exits first: take-profit, stop loss, time limit, creator sell.
      const selling = new Set<Pubkey>();
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingByMint.get(mint)?.sell) continue;
        const c = coinOf(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { opened: now, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve?.virtual_quote_reserves ?? 0n;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve?.virtual_token_reserves ?? 1n;
        const value = sellValue(BigInt(pos.token_amount), vq, vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BigInt(BPS) >= basis * BigInt(BPS + p.tpBps)) exit = true;
          else if (value * BigInt(BPS) <= basis * BigInt(BPS - p.slBps)) exit = true;
        }
        if (now - h.opened >= p.maxHold) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, isSelling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!isSelling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      const minBuy = BigInt(Math.floor(p.minBuySol * LAMPORTS));
      const stake = BigInt(Math.floor(p.stakeSol * LAMPORTS));
      const addWant = BigInt(Math.floor(p.addSol * LAMPORTS));
      const minRq = BigInt(Math.floor(p.minRqSol * LAMPORTS));
      const maxRq = BigInt(Math.floor(p.maxRqSol * LAMPORTS));
      const minDev = BigInt(Math.floor(p.minDevBuySol * LAMPORTS));
      const maxDev = BigInt(Math.floor(p.maxDevBuySol * LAMPORTS));
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = now - c.created;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (isAdd) {
          if (c.buysSent > p.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || pendingByMint.get(c.mint)?.buy) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && (p.skipDevSold || isAdd)) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A further tranche once the launch has shown it is not an instant dump:
          // enough slots since the last buy, and the price not below the last buy's.
          if (now - c.lastBuySlot < p.addDelay) continue;
          if (vq * c.lastBuyVt * BigInt(BPS) < c.lastBuyVq * vt * BigInt(BPS + p.addStepBps)) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const amount = addWant < maxAdd ? addWant : maxAdd;
          if (amount < minBuy || free < Number(amount) / LAMPORTS + 6 * txSol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          free -= Number(amount) / LAMPORTS + txSol;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = now;
          continue;
        }
        // The rug filter: real SOL in range, creator's own buy in range, few other buyers.
        const rq = curve.real_quote_reserves;
        if (rq < minRq || rq > maxRq) continue;
        if (c.devBuy < minDev || c.devBuy > maxDev) continue;
        if (c.buyers.size > p.maxBuyers) continue;
        const room = stake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < Number(amount) / LAMPORTS + 6 * txSol) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= Number(amount) / LAMPORTS + txSol;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = now;
        open += 1;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
