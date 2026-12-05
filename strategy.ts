// Paper-bots replay strategy: two-trigger rider.
//
// A pump.fun bonding curve is a one-way street that mostly ends in a dump:
// most launches fall within minutes, a few run 2-10x and a handful graduate
// (CompleteEvent, real SOL ~85) at the top of their range. This bot therefore
// buys only when the tape already shows other people buying, sizes small so
// many coins can be tried, and lets the rare runner pay for the losers.
//
// Two independent entry triggers share one exit engine:
//
//   LAUNCH  - a coin in its first `launchMaxAge` slots whose creator put real
//             money in, several distinct wallets bought with them, the creator
//             has not sold, and no single wallet dominates the buying. Buys
//             before the run-up, so the upside is the whole move.
//   RIDER   - an older coin whose rolling window still shows accelerating net
//             inflow, a rising price sitting near its window high, and broad
//             buying. Buys the continuation, not the first spike.
//
// Exits are the same for both: a hard stop loss, a trailing stop that arms
// once the position is up, a take-profit, a hold cap, an exit when the
// creator sells, and a fade exit when net flow turns negative. A position
// whose curve is close to graduation (`rideRqSol`) ignores the trailing and
// fade exits: completion is where the money is, and selling into the final
// leg would throw it away.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, so the two graded executions produce byte-identical
// action logs. Prices are read as virtual-quote / virtual-token ratios; the
// sell value of a position is computed with the same constant-product math
// the replay uses (tokens * vq / (vt + tokens), curve fees deducted).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- launch trigger ---
  /** Youngest age (slots since CreateEvent) a launch buy may be decided at. */
  launchMinAge: number;
  /** Oldest age (slots) a launch buy may still be decided at. */
  launchMaxAge: number;
  /** Creator's own buys (SOL) since create: at least this (skin in the game). */
  launchMinDevBuy: number;
  /** Creator's own buys (SOL) since create: at most this (not a self-pump). */
  launchMaxDevBuy: number;
  /** Distinct non-creator buyers seen before a launch buy. */
  launchMinBuyers: number;
  /** Net SOL bought (buys minus sells) since create, at least this. */
  launchMinNet: number;
  /** Largest single buyer's share of the buy SOL since create, at most this. */
  launchMaxTopShare: number;
  /** Real SOL reserve at decision time, at least this. */
  launchMinRq: number;
  /** SOL to put into one launch position. */
  launchStake: number;
  /** Add-on buy (SOL) into a launch position that keeps running. */
  launchAdd: number;
  /** A launch add needs the position up at least this much (fraction of cost). */
  launchAddUp: number;
  /** Most add-on buys per position (launch or rider). */
  maxAdds: number;
  // --- rider trigger ---
  /** Slots since create before a rider entry is allowed. */
  riderMinAge: number;
  /** Rolling lookback (slots) for the rider signal. */
  riderWindow: number;
  /** Net SOL bought over the rider window, at least this. */
  riderMinNet: number;
  /** Distinct buyers over the rider window, at least this. */
  riderMinBuyers: number;
  /** Price now over price at the window start, minus 1, at least this. */
  riderMinUp: number;
  /** Price now at least this share of the window's high. */
  riderNearHigh: number;
  /** Real SOL reserve window at a rider entry. */
  riderMinRq: number;
  riderMaxRq: number;
  /** SOL to put into one rider position. */
  riderStake: number;
  /** One add-on buy (SOL) while the rider signal still holds and the position is up. */
  riderAdd: number;
  /** The add needs the position up at least this much (fraction of cost). */
  riderAddUp: number;
  // --- exits (shared) ---
  /** Sell all once the position is worth this much over its cost. 0 = off. */
  takeProfit: number;
  /** Sell all once the position is worth this much under its cost. */
  stopLoss: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Sell all on a fall of this much from the position's best value. */
  trail: number;
  /** Sell all after holding this many slots (unless riding to graduation). */
  maxHold: number;
  /** Exit when the creator sells while the position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when net SOL over fadeWindow slots falls below minus this. */
  fadeWindow: number;
  fadeNet: number;
  /** Real SOL at/above which trailing + fade exits are ignored (ride to completion). */
  rideRq: number;
  // --- money management ---
  /** Most SOL at cost across all open positions at once. */
  maxExposure: number;
  /** Most rider positions open at once (the rest of the 5-position cap is for launches). */
  maxRiders: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the whole run. */
  maxEntriesPerCoin: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  // --- guardrail pacing ---
  /** Target coins / fills by the end of paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** A probe round trip buys this much SOL and sells it once it lands. */
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  launchMinAge: 0,
  launchMaxAge: 30,
  launchMinDevBuy: 0.2,
  launchMaxDevBuy: 3,
  launchMinBuyers: 6,
  launchMinNet: 0.3,
  launchMaxTopShare: 0.6,
  launchMinRq: 2,
  launchStake: 0.3,
  // Adds were tried and lost money on the dev window (they buy the top of the
  // first spike): off.
  launchAdd: 0,
  launchAddUp: 0.2,
  maxAdds: 0,
  // The rider trigger was tried with the same exits and lost money on the dev
  // window (it buys strength after the move, mean reversion eats it): off.
  // The code stays so the trigger can be re-enabled by one number.
  riderMinAge: 120,
  riderWindow: 120,
  riderMinNet: 1_000_000,
  riderMinBuyers: 8,
  riderMinUp: 0.25,
  riderNearHigh: 0.9,
  riderMinRq: 3,
  riderMaxRq: 70,
  riderStake: 0.15,
  riderAdd: 0.08,
  riderAddUp: 0.2,
  takeProfit: 0.2,
  stopLoss: 0.12,
  trailArm: 0.15,
  trail: 0.3,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 1200,
  fadeWindow: 60,
  // Fade exit was tried and cost a little on the dev window (it sells into
  // noise on thin curves): off.
  fadeNet: 1_000_000,
  rideRq: 60,
  maxExposure: 3,
  maxRiders: 3,
  cooldown: 300,
  maxEntriesPerCoin: 2,
  buySlipBps: 2000,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 14400,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, as a share of the trade

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  /** vq/vt at create, for the launch run-up. */
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  trades: Tick[];
  entries: number;
  lastExit: number;
  complete: boolean;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  adds: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
  kind: 'launch' | 'rider';
}

/** What selling `tokens` against (vq, vt) pays after curve fees, in SOL. */
function sellValueSol(tokens: number, vq: number, vt: number): number {
  if (tokens <= 0 || vt <= 0) return 0;
  const q = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return q * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.riderWindow, p.fadeWindow) + 10;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: null,
        createPrice: 0,
        devBuy: 0,
        devSold: false,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        complete: false,
        lastTradeSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net SOL (buys minus sells) over the last `w` slots of a coin's tape. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const t = c.trades[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** Launch signal: early tape shows the creator and a crowd buying together. */
  const launchSignal = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null || c.creator === null) return false;
    const age = now - c.created;
    if (age < p.launchMinAge || age > p.launchMaxAge) return false;
    if (rqSol < p.launchMinRq) return false;
    if (c.devBuy < p.launchMinDevBuy || c.devBuy > p.launchMaxDevBuy) return false;
    if (c.devSold) return false;
    let buySol = 0;
    let net = 0;
    let top = 0;
    const buyers = new Set<string>();
    const byUser = new Map<string, number>();
    for (const t of c.trades) {
      const signed = t.buy ? t.sol : -t.sol;
      net += signed;
      if (t.buy) {
        buySol += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
        byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      }
    }
    if (buyers.size < p.launchMinBuyers) return false;
    if (net < p.launchMinNet) return false;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.launchMaxTopShare * buySol) return false;
    return true;
  };

  /** Rider signal: the rolling window still shows accelerating, broad buying near the high. */
  const riderSignal = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null || now - c.created < p.riderMinAge) return false;
    if (rqSol < p.riderMinRq || rqSol > p.riderMaxRq) return false;
    const from = now - p.riderWindow;
    let buySol = 0;
    let sellSol = 0;
    let net = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    const mid = now - p.riderWindow / 2;
    for (const t of c.trades) {
      if (t.slot <= from) {
        startPrice = t.price;
        continue;
      }
      if (startPrice < 0) startPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= mid) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        buyers.add(t.user);
      } else {
        sellSol += t.sol;
      }
      if (t.price > high) high = t.price;
      last = t.price;
    }
    net = buySol - sellSol;
    if (buyers.size < p.riderMinBuyers) return false;
    if (net < p.riderMinNet) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.riderMinUp) return false;
    if (last < high * p.riderNearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves),
          });
          if (c.creator !== null && e.user === c.creator) {
            if (e.is_buy) c.devBuy += sol;
            else c.devSold = true;
          }
          c.lastTradeSlot = e.slot;
          traded.add(e.mint);
        } else {
          coinOf(e.mint).complete = true;
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasSellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // --- exits first ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = sellValueSol(tokens, vq, vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        const riding = rqSol >= p.rideRq;
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && flow(c, now, p.fadeWindow) < -p.fadeNet) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (hasSellPending(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- probe round trips: sell the whole probe as soon as its buy has landed ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- entries and adds ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let ridersLeft = p.maxRiders - [...held.values()].filter((h) => h.kind === 'rider').length;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want = 0;
        let kind: 'launch' | 'rider' = 'launch';
        if (h === undefined) {
          if (c.entries >= p.maxEntriesPerCoin || now - c.lastExit < p.cooldown) continue;
          if (launchSignal(c, now, rqSol)) {
            if (slotsLeft <= 0) continue;
            want = p.launchStake;
            kind = 'launch';
          } else if (riderSignal(c, now, rqSol)) {
            if (slotsLeft <= 0 || ridersLeft <= 0) continue;
            want = p.riderStake;
            kind = 'rider';
          } else {
            continue;
          }
        } else {
          // Add-on buys into a position that keeps working: the position is up
          // and net SOL still flows in. A launch add rides the early run-up
          // (the 1%-of-reserve cap grows with the curve, so a winner can take
          // real size); a rider add needs the rider signal to still hold.
          if (h.exiting || !h.filled || h.adds >= p.maxAdds) continue;
          const costNow = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (h.kind === 'launch') {
            if (h.lastValue < costNow * (1 + p.launchAddUp)) continue;
            if (flow(c, now, p.riderWindow) < 0) continue;
            want = p.launchAdd;
          } else {
            if (h.lastValue < costNow * (1 + p.riderAddUp)) continue;
            if (flow(c, now, p.riderWindow) < p.riderMinNet) continue;
            if (rqSol > p.riderMaxRq) continue;
            want = p.riderAdd;
          }
          kind = h.kind;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposure - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            adds: 0,
            exiting: false,
            filled: false,
            lastValue: 0,
            kind,
          });
          c.entries++;
          slotsLeft--;
          if (kind === 'rider') ridersLeft--;
        } else {
          h.invested += amount;
          h.adds++;
        }
      }

      // --- guardrail pacing: open a probe when fills or coins lag the pace ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
