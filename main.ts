// Entry point for the dip reversion paper bot.
// The grader runs this file as node /bot/main.ts. The hello message
// carries the caps and fees, each batch carries events and fills, and
// the strategy answers with orders. See strategy.ts for the rules.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

const strategy = createStrategy({
  ...DEFAULT_PARAMS,
  minRealSol: 10_000_000_000n,
  maxEntriesPerBatch: 1,
});

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
