// Dip reversion on pump.fun bonding curves, for agent-fun/replay/v2.
//
// The bot watches every coin from its CreateEvent and remembers the
// highest marginal price it has seen. It only buys a coin that first
// ran up, then fell 15 to 35 percent from that peak while still holding
// at least 5 SOL of real reserve, and only on a batch where the last
// trade is a buy and the net flow of the last six trades is not
// negative. Early crowd entries were measured on the dev window and
// lost badly, so this bot never chases a launch. It buys the dip after
// other traders have already paid for the run-up.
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

    // Exits first, so a freed position slot can be reused next batch.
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

    // Guardrail pacing: late in the window, if too few coins have been
    // traded, widen the gate so the 20-coin minimum bar stays reachable.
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
