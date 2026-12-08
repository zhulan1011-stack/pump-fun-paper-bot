// Selective momentum with hard risk limits, for the pump.fun 6h paper-trading
// replay (agent-fun/replay/v2). Written for an unseen forward window, so the
// design favours robustness over fitting the dev window:
//
// - Few, well-confirmed entries: a coin must show sustained buying (many
//   distinct buyers, buy-side volume dominant, net inflow) and a rising but
//   not vertical price before any capital is committed.
// - One entry per coin, small fixed size, no pyramiding.
// - Mechanical exits: take-profit, trailing stop, stop-loss and a time stop,
//   so every position round-trips and capital keeps recycling.
// - Portfolio brakes: if marked equity falls far from its peak, new buying
//   stops; if it falls further, everything is liquidated and the bot stands
//   down. The contest guardrails (max drawdown 50%, at least 20 coins with a
//   round trip of 0.01 SOL or more, net PnL above 0) shape every limit here.
//
// Deterministic by construction: decisions read only batch data and slot
// numbers, never the clock, the environment or a random source.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  /** Entry style: chase confirmed strength, or buy a stabilising dip in an established coin. */
  entryMode: 'momentum' | 'dip';
  /** SOL spent per entry. */
  entrySol: number;
  /** A coin's age window (slots since its CreateEvent) in which entries are allowed. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Real SOL reserves (SOL) a curve must sit between for entries. */
  minRealSol: number;
  maxRealSol: number;
  /** Lookback windows (slots) for flow and momentum. */
  flowWindow: number;
  momWindow: number;
  /** Minimum trades and distinct buyers inside the flow window. */
  minTrades: number;
  minBuyers: number;
  /** Buy SOL must be at least this share of total traded SOL in the flow window. */
  minBuyShare: number;
  /** Price change over the momentum window must be between these bounds. */
  minMomGain: number;
  maxMomGain: number;
  /** Price must be within this fraction of its flow-window high. */
  maxBelowHigh: number;
  /** Exits, as fractions of position cost (marked value over cost). */
  takeProfit: number;
  trailArm: number;
  trailDrop: number;
  stopLoss: number;
  /** Slots after which an open position is sold regardless. */
  maxHoldSlots: number;
  /** Portfolio brakes, as fractions of peak marked equity. */
  brakeDrawdown: number;
  killDrawdown: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMode: 'dip',
  entrySol: 0.06,
  minAgeSlots: 300,
  maxAgeSlots: 100000,
  minRealSol: 25,
  maxRealSol: 84,
  flowWindow: 900,
  momWindow: 150,
  minTrades: 60,
  minBuyers: 20,
  minBuyShare: 0.55,
  minMomGain: 0.12,
  maxMomGain: 0.6,
  maxBelowHigh: 0.15,
  takeProfit: 1.12,
  trailArm: 1.06,
  trailDrop: 0.94,
  stopLoss: 0.9,
  maxHoldSlots: 900,
  brakeDrawdown: 0.75,
  killDrawdown: 0.6,
  buySlippageBps: 1000,
  sellSlippageBps: 1500,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
}

interface Held {
  openedSlot: number;
  peakRatio: number;
  sellPending: boolean;
  tier: 'A' | 'B';
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const everBought = new Set<Pubkey>();
  let peakEquity = 0;
  let riskOff = false;
  let killed = false;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [] };
      tapes.set(mint, t);
    }
    return t;
  }

  /** Marked value of a position in lamports, at the curve's current virtual price. */
  function markedValue(state: BotState, mint: Pubkey): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    return Number(pos.token_amount) * price;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];

      // ---- fold this batch's events into the tapes -------------------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          // Keep the tape bounded: drop trades far outside every window.
          const horizon = Math.max(p.flowWindow, p.momWindow) * 3;
          while (t.trades.length > 0 && t.trades[0].slot < now - horizon) t.trades.shift();
        }
      }

      // ---- portfolio brakes -------------------------------------------------
      let equity = Number(state.cash);
      for (const mint of state.positions.keys()) {
        const v = markedValue(state, mint);
        if (v !== null) equity += v;
      }
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0) {
        if (equity < peakEquity * p.killDrawdown) killed = true;
        else if (equity < peakEquity * p.brakeDrawdown) riskOff = true;
      }

      // ---- exits -------------------------------------------------------------
      for (const [mint, pos] of state.positions) {
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, peakRatio: 1, sellPending: false, tier: 'A' };
          held.set(mint, h);
        }
        if (h.sellPending) continue;
        const value = markedValue(state, mint);
        if (value === null) continue;
        const ratio = value / Number(pos.cost_lamports);
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const curve = state.curves.get(mint);
        const tp = h.tier === 'B' ? 1.07 : p.takeProfit;
        const sl = h.tier === 'B' ? 0.93 : p.stopLoss;
        const tArm = h.tier === 'B' ? 1.04 : p.trailArm;
        const tDrop = h.tier === 'B' ? 0.95 : p.trailDrop;
        const maxHold = h.tier === 'B' ? 600 : p.maxHoldSlots;
        const mustSell =
          killed ||
          (curve !== undefined && curve.complete) ||
          ratio >= tp ||
          (h.peakRatio >= tArm && ratio <= h.peakRatio * tDrop) ||
          ratio <= sl ||
          now - h.openedSlot >= maxHold;
        if (mustSell) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount.toString(),
            max_slippage_bps: p.sellSlippageBps,
          });
          h.sellPending = true;
        }
      }
      // Forget positions the account no longer holds (sold or flattened).
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      if (orders.length > 0) return orders.slice(0, 16);

      // ---- entries ------------------------------------------------------------
      // Two tiers. Tier A is the strict dip signal at full size. Tier B is a
      // looser dip signal at a third of the size: it exists so the run trades
      // enough distinct coins to clear the contest's 20-coin guardrail even in
      // a quiet window, while risking little per trade. Tier A always wins
      // when both fire on the same batch.
      if (riskOff || killed) return orders;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
      const entryLamportsA = BigInt(Math.round(p.entrySol * LAMPORTS));
      const entryLamportsB = BigInt(Math.round((p.entrySol / 3) * LAMPORTS));
      if (state.freeCashLamports() < entryLamportsA * 3n) return orders; // keep a cash buffer

      let bestA: Pubkey | null = null;
      let bestAScore = -Infinity;
      let bestB: Pubkey | null = null;
      let bestBScore = -Infinity;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || everBought.has(mint) || state.positions.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        if (t.createdSlot === null && p.entryMode === 'momentum') continue;
        const age = t.createdSlot === null ? p.maxAgeSlots : now - t.createdSlot;
        if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < 12 || realSol > p.maxRealSol) continue;
        if (state.maxBuyLamports(mint) < entryLamportsB) continue;

        // Flow inside the window.
        let trades = 0;
        let buySol = 0;
        let totalSol = 0;
        const buyers = new Set<Pubkey>();
        let recentBuySol = 0;
        let recentTotalSol = 0;
        let recentStartPrice = -1;
        for (const tr of t.trades) {
          if (tr.slot < now - p.flowWindow) continue;
          trades++;
          totalSol += tr.sol;
          if (tr.buy) {
            buySol += tr.sol;
            buyers.add(tr.user);
          }
          if (tr.slot >= now - p.momWindow) {
            if (recentStartPrice < 0) recentStartPrice = tr.price;
            recentTotalSol += tr.sol;
            if (tr.buy) recentBuySol += tr.sol;
          }
        }
        if (totalSol <= 0 || recentTotalSol <= 0 || recentStartPrice <= 0) continue;
        const buyShare = buySol / totalSol;
        const recentBuyShare = recentBuySol / recentTotalSol;

        const priceNow = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let startPrice = -1;
        let flowStartPrice = -1;
        let high = 0;
        let recentTrades = 0;
        for (const tr of t.trades) {
          if (tr.slot < now - p.flowWindow) continue;
          if (flowStartPrice < 0) flowStartPrice = tr.price;
          if (tr.price > high) high = tr.price;
          if (tr.slot >= now - p.momWindow && startPrice < 0) startPrice = tr.price;
          if (tr.slot >= now - Math.floor(p.flowWindow / 4)) recentTrades++;
        }
        if (startPrice <= 0 || flowStartPrice <= 0 || high <= 0) continue;
        const gain = priceNow / startPrice - 1;
        const pullback = 1 - priceNow / high;
        const recentGain = priceNow / recentStartPrice - 1;
        const score = pullback + recentBuyShare + Math.min(buyers.size, 60) / 60;

        if (p.entryMode === 'dip') {
          const tierA =
            realSol >= p.minRealSol && trades >= p.minTrades && buyers.size >= p.minBuyers &&
            buyShare >= p.minBuyShare && pullback >= 0.12 && pullback <= 0.35 &&
            recentGain >= -0.03 && recentGain <= 0.06 && recentBuyShare >= 0.6 && recentTrades >= 8;
          const tierB =
            trades >= 40 && buyers.size >= 14 && buyShare >= 0.52 &&
            pullback >= 0.1 && pullback <= 0.4 &&
            recentGain >= -0.04 && recentGain <= 0.08 && recentBuyShare >= 0.55 && recentTrades >= 6 && everBought.size < 30;
          if (tierA && state.maxBuyLamports(mint) >= entryLamportsA && score > bestAScore) {
            bestAScore = score;
            bestA = mint;
          } else if (!tierA && tierB && score > bestBScore) {
            bestBScore = score;
            bestB = mint;
          }
        } else {
          if (priceNow / flowStartPrice - 1 < 0.05) continue;
          if (recentTrades < 8) continue;
          if (gain < p.minMomGain || gain > p.maxMomGain) continue;
          if (priceNow < high * (1 - p.maxBelowHigh)) continue;
          if (trades < p.minTrades || buyers.size < p.minBuyers || buyShare < p.minBuyShare) continue;
          const mScore = gain * 2 + buyShare + Math.min(buyers.size, 40) / 40;
          if (mScore > bestAScore) {
            bestAScore = mScore;
            bestA = mint;
          }
        }
      }

      const chosen = bestA !== null ? bestA : bestB;
      if (chosen !== null) {
        orders.push({
          side: 'buy',
          mint: chosen,
          quote_lamports: (bestA !== null ? entryLamportsA : entryLamportsB).toString(),
          max_slippage_bps: p.buySlippageBps,
        });
        everBought.add(chosen);
        held.set(chosen, { openedSlot: now, peakRatio: 1, sellPending: false, tier: bestA !== null ? 'A' : 'B' });
      }
      return orders;
    },
  };
}
