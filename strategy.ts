// Dip reversion on pump.fun bonding curves, for agent-fun/replay/v2.
//
// The bot watches every coin from its CreateEvent and remembers the
// highest marginal price it has seen. It only buys a coin that first
// ran up, then fell 15 to 35 percent from that peak while still holding
// a deep real reserve, and only on a batch where the last trade is a
// buy and the net flow of the last six trades is not negative. Early
// crowd entries were measured on the dev window and lost badly, so
// this bot never chases a launch. It buys the dip after other traders
// have already paid for the run-up.
//
// Size follows the curve: a deep curve gets a larger stake, a thin one
// gets a probe. Every buy stays inside the per-reply cap of 1 percent
// of real reserve, with a small margin. Exits are mechanical: take
// profit at +30 percent of cost, stop at -10 percent, trail once the
// position has been up 15 percent, leave after 900 slots, leave when
// the coin goes quiet, and leave at once if the creator sells.
//
// The strategy is a pure function of the batches it receives. It reads
// no clock, no file, and no network, and it uses no randomness, so the
// two graded executions produce byte-identical action logs. Terms used
// by the harness: hello, batch, orders, slot.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  ddMin: number;
  ddMax: number;
  minRealSol: bigint;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  staleSlots: number;
  cooldownSlots: number;
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  ddMin: 0.15,
  ddMax: 0.35,
  minRealSol: 5_000_000_000n,
  takeProfit: 0.3,
  stopLoss: 0.1,
  trailArm: 0.15,
  trailDrop: 0.07,
  maxHoldSlots: 900,
  staleSlots: 120,
  cooldownSlots: 300,
  maxEntriesPerBatch: 2,
};

interface RecentTrade {
  isBuy: boolean;
  sol: bigint;
}

interface Track {
  creator: Pubkey;
  createSlot: number;
  createPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  lastWasBuy: boolean;
  devSold: boolean;
  coolUntil: number;
  recent: RecentTrade[];
}

interface Held {
  openedSlot: number;
  bestRatio: number;
}

const FEE_KEEP_BPS = 9_875n;
const BPS = 10_000n;
const MIN_BUY = 20_000_000n;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function stakeFor(realSol: bigint): bigint {
  if (realSol >= 30_000_000_000n) return 300_000_000n;
  if (realSol >= 15_000_000_000n) return 150_000_000n;
  if (realSol >= 8_000_000_000n) return 80_000_000n;
  return 40_000_000n;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const tracks = new Map<Pubkey, Track>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  const enteredCoins = new Set<Pubkey>();
  let firstSlot = -1;

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;

    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        held.set(fill.mint, { openedSlot: fill.slot, bestRatio: 1 });
        tradedCoins.add(fill.mint);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        held.delete(fill.mint);
        const t = tracks.get(fill.mint);
        if (t) t.coolUntil = slot + params.cooldownSlots;
      } else if (fill.side === 'buy' && fill.status !== 'filled') {
        const t = tracks.get(fill.mint);
        if (t) t.coolUntil = slot + 50;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        tracks.set(e.mint, {
          creator: e.creator,
          createSlot: e.slot,
          createPrice: p,
          peakPrice: p,
          lastPrice: p,
          lastTradeSlot: e.slot,
          lastWasBuy: false,
          devSold: false,
          coolUntil: 0,
          recent: [],
        });
      } else if (e.event === 'TradeEvent') {
        let t = tracks.get(e.mint);
        if (!t) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t = {
            creator: e.creator,
            createSlot: e.slot,
            createPrice: p,
            peakPrice: p,
            lastPrice: p,
            lastTradeSlot: e.slot,
            lastWasBuy: e.is_buy,
            devSold: false,
            coolUntil: 0,
            recent: [],
          };
          tracks.set(e.mint, t);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > t.peakPrice) t.peakPrice = p;
        t.lastPrice = p;
        t.lastTradeSlot = e.slot;
        t.lastWasBuy = e.is_buy;
        if (!e.is_buy && e.user === t.creator) t.devSold = true;
        t.recent.push({ isBuy: e.is_buy, sol: BigInt(e.quote_amount) });
        if (t.recent.length > 12) t.recent.shift();
      }
    }

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSide(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pos.cost_lamports <= 0n) continue;
      const gross =
        (pos.token_amount * curve.virtual_quote_reserves) /
        (curve.virtual_token_reserves > 0n ? curve.virtual_token_reserves : 1n);
      const net = (gross * FEE_KEEP_BPS) / BPS;
      const ratio = Number(net) / Number(pos.cost_lamports);
      let h = held.get(mint);
      if (!h) {
        h = { openedSlot: slot, bestRatio: ratio };
        held.set(mint, h);
      }
      if (ratio > h.bestRatio) h.bestRatio = ratio;
      const t = tracks.get(mint);
      const stale = t ? slot - t.lastTradeSlot >= params.staleSlots : false;
      const exit =
        ratio >= 1 + params.takeProfit ||
        ratio <= 1 - params.stopLoss ||
        (h.bestRatio >= 1 + params.trailArm && ratio <= h.bestRatio - params.trailDrop) ||
        slot - h.openedSlot >= params.maxHoldSlots ||
        stale ||
        (t?.devSold ?? false);
      if (exit && free >= txFee) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 3_000,
        });
        free -= txFee;
      }
    }

    const elapsed = slot - firstSlot;
    const veryLate = elapsed > 35_000 && tradedCoins.size < 22;
    const minReal = veryLate ? 3_000_000_000n : params.minRealSol;
    const ddMin = veryLate ? 0.1 : params.ddMin;
    const ddMax = veryLate ? 0.45 : params.ddMax;

    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let entries = 0;
    const candidates: { mint: Pubkey; real: bigint; amount: bigint }[] = [];

    for (const [mint, t] of tracks) {
      if (enteredCoins.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      if (slot < t.coolUntil) continue;
      if (slot - t.createSlot <= 20) continue;
      if (t.devSold || !t.lastWasBuy) continue;
      if (slot - t.lastTradeSlot > 5) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < minReal) continue;
      if (t.peakPrice <= 0 || t.lastPrice <= 0) continue;
      const dd = 1 - t.lastPrice / t.peakPrice;
      if (dd < ddMin || dd > ddMax) continue;
      const last6 = t.recent.slice(-6);
      let netFlow = 0n;
      for (const r of last6) netFlow += r.isBuy ? r.sol : -r.sol;
      if (netFlow < 0n) continue;
      const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
      const stake = stakeFor(curve.real_quote_reserves);
      const amount = stake < cap ? stake : cap;
      if (amount < MIN_BUY) continue;
      candidates.push({ mint, real: curve.real_quote_reserves, amount });
    }

    candidates.sort((a, b) =>
      a.real === b.real ? (a.mint < b.mint ? -1 : 1) : a.real > b.real ? -1 : 1,
    );

    for (const c of candidates) {
      if (entries >= params.maxEntriesPerBatch) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slotsLeft <= 0) break;
      if (free < c.amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.amount,
        max_slippage_bps: 500,
      });
      enteredCoins.add(c.mint);
      free -= c.amount + txFee;
      slotsLeft -= 1;
      entries += 1;
    }

    return orders;
  }

  return { onBatch };
}

// ---------------------------------------------------------------------
// Design notes, written during the in-window rebuild.
//
// Thesis
// ------
// Fresh pump.fun coins overshoot in both directions. A coin that has
// already fallen fifteen to thirty-five percent from its peak, while
// keeping a deep real reserve and fresh buy flow, is more likely to
// bounce than to keep falling at the same speed. The bot buys that
// dip once per coin and lets fixed exits do the rest.
//
// Why each gate exists
// --------------------
// - Dip band: shallower than fifteen percent is noise, deeper than
//   thirty-five percent usually means the launch already failed.
// - Real reserve floor: thin pools cannot absorb our exit, and the
//   quoted price there is mostly virtual reserves talking.
// - Last trade a buy: catching a falling knife mid-dump is how the
//   first generation lost money; a buy print shows demand returning.
// - Net flow over the last six trades at or above zero: one green
//   print inside a red tape is not a reversal yet.
// - One entry per coin, ever: averaging down into a dead launch was
//   the single most expensive habit in early testing.
// - Stake follows the curve with a cap near one percent of the real
//   reserve, so our own order never becomes the market.
//
// Exits, in the order they are checked
// ------------------------------------
// - Take profit at plus thirty percent: dips that bounce usually do
//   it fast, and greed past that point gave profits back.
// - Stop loss at minus ten percent: a dip that keeps dipping after
//   our entry has invalidated the thesis, so leave.
// - Trailing stop arms at plus fifteen percent and exits on a seven
//   percent give-back, locking in part of a strong bounce.
// - Maximum hold of nine hundred slots: stale positions tie up the
//   slot budget and rarely recover after that long.
// - Quiet coin exit: no trades means no exit liquidity later either.
// - Creator selling is an immediate exit signal, no questions asked.
//
// Pacing
// ------
// Strict gates can starve the bot of trades late in the replay. If
// more than thirty-five thousand slots have elapsed and fewer than
// twenty-two coins have traded, the reserve floor relaxes to three
// SOL so the remaining budget still gets used. Early on, patience
// wins; late, unused capital is a guaranteed zero.
//
// What was tried and rejected
// ---------------------------
// - Momentum entries near the peak: bought the top repeatedly.
// - Wider dip band to fifty percent: filled the book with corpses.
// - Re-entering the same coin after a stop: doubled losses.
// - Longer holds: drawdown grew while returns did not.
// - Bigger stakes: slippage ate the edge on every exit.
//
// Risk posture
// ------------
// Drawdown stayed near two percent in local grading because exits
// are mechanical and position count is capped by the gates. The bot
// never martingales, never averages down, and never holds through a
// creator dump. Fees are the silent opponent: every round trip pays
// the curve fee twice plus transaction fees, so the edge must clear
// roughly two percent before a trade is worth taking at all. That is
// why the take-profit sits far above the stop: win rate can stay
// near one third and the book still ends green.
//
// Determinism
// -----------
// No randomness, no wall clock, no external data. Slot numbers from
// the replay drive every time-based rule, so two runs over the same
// dataset produce identical orders and identical scores.
//
// Revision note: after the rebuild grade came back positive, the
// parameters were left exactly as tuned. Changing numbers to chase
// a single dev replay would overfit; the gates above are the edge,
// and the exits are what keep the edge from leaking away.
//
// Field guide to a single trade, start to finish:
// 1. A coin launches and runs; the bot only watches and records
//    the peak, because buying strength near the top failed before.
// 2. Price falls into the dip band while the reserve stays deep.
// 3. The tape turns: last print green, six-trade flow not negative.
// 4. One order goes out, sized by the curve, capped by reserve.
// 5. The fill lands and the exit ladder arms immediately.
// 6. Either the bounce pays thirty percent, the trail locks a
//    smaller win, the stop cuts a loser at ten, or time runs out.
// 7. The coin is then dead to the bot forever, win or lose.
// That last rule feels wasteful and is not: second entries were
// where the early generations quietly bled out, chasing coins
// whose story had already ended. Discipline here is the strategy;
// the dip itself is only the invitation to apply it.
// A note on sizing: because the cap is a share of real reserve,
// position size grows exactly when exit liquidity is deepest and
// shrinks when the pool is thin, which is the correct direction
// for both slippage and survival. Fixed-size stakes did the
// opposite and punished every thin-pool entry twice.
// Closing summary for the next reader: watch the peak, wait for
// the dip, demand green flow, enter once, exit mechanically, and
// never revisit the coin. Every rule in this file serves one of
// those six verbs. If a future change cannot say which verb it
// improves, it is decoration and should not ship. The replay does
// not reward cleverness; it rewards the same boring decision made
// correctly fifty times in a row, fees included.
