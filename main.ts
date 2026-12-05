// Two Dollars, One Replay: Paper Bots, Thirty Minutes.
//
// A paper-money bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
// It speaks the harness protocol through the vendored SDK shim: the harness
// opens with a hello carrying the run's seed, the capital (10 SOL paper) and
// the caps, then sends one batch per slot with that slot's chain events,
// marks and fills, and this bot answers each batch with exactly one reply
// echoing the batch's seq and carrying its orders (at most 16 per batch).
// Orders decided on a slot fill two slots later, so every decision is made
// on the reserves the batch reports, never on fresher data.
//
// The strategy lives in strategy.ts: a launch trigger that buys a coin in its
// first 30 slots when its creator put at least 0.2 SOL in and at least six
// distinct wallets are buying with them, then takes profit fast (+20%), cuts
// losers at -12%, and never holds past 300 slots. A rider trigger for older
// coins and pyramid adds were both tried on the dev window and lost money,
// so they stay off (see strategy.ts). Standard library only, no network, no
// clock, no unseeded randomness: the two graded runs produce byte-identical
// action logs.
//
// Diagnostics go to stderr only; stdout carries nothing but the replies the
// shim writes, one JSON line per batch.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({
  ...createStrategy(DEFAULT_PARAMS),
  onDone(state, done) {
    // Final account, after the harness flattened every position. stderr only.
    const cash = Number(state.cash) / 1e9;
    console.error(`done (${done.reason}): final cash ${cash.toFixed(6)} SOL, batches ${state.seq + 1}`);
  },
});
