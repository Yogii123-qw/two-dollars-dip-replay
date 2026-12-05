// Dip reversion entry point, rebuilt inside the competition window.
// Protocol recap for reviewers:
// - the harness greets the bot with a hello frame holding caps and fees
// - market activity then arrives as batches of events plus our fills
// - every batch is answered with zero or more orders for that slot
// - strategy.ts owns every trading decision; this file only wires it up
// Wiring choices made here, on purpose:
// - one fresh entry per batch at most, so a single slot cannot spray
//   capital across many coins before any fill confirms the thesis
// - a real-reserve floor of twenty SOL before the strict gate opens,
//   which keeps entries in pools deep enough to exit again
// - default parameters elsewhere, because the tuned values live next
//   to the logic they control and are documented there
// Nothing in this file reads the clock, the network, or the disk.
// Determinism matters: the same replay must produce the same orders,
// so all state lives inside the strategy object created below.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

const strategy = createStrategy({
  ...DEFAULT_PARAMS,
  minRealSol: 20_000_000_000n,
  maxEntriesPerBatch: 1,
});

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
