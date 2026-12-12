// Pump.fun 6h Paper Sprint bot — early-runner momentum with trailing exits.
//
// Idea: most fresh pump.fun curves die quietly, a minority run hard in their
// first minutes. This bot only buys young curves that have already proven
// real demand (meaningful real SOL reserves, price up from birth, recent
// momentum, buy-dominated flow) and then manages the exit mechanically:
// a hard stop, a trailing stop once the trade is well in profit, a partial
// take-profit on big runners, and an age-out so slots never sit in dead
// coins. Sizing respects the harness cap (1% of real reserves per batch)
// and stays small enough that one bad fill cannot sink the book, while the
// strongest signals get a larger probe. A pacing rule relaxes the entry
// bar late in the window if the 20-coin round-trip guardrail is at risk.
//
// Performance: entry signals are evaluated only for mints that traded in
// the current batch, so per-batch work stays proportional to activity.
// Determinism: no clock, no randomness, no environment reads. All decisions
// come from batch events and account state, ties broken by mint address.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 15_000_000n; // 0.015 SOL, above the 0.01 round-trip floor
const MAX_BUY = 30_000_000n; // 0.03 SOL ceiling per entry (tuned: small probes)

interface Tick {
  slot: number;
  price: number;
  buyVol: number;
  sellVol: number;
}

interface Track {
  firstPrice: number;
  createdSlot: number | null;
  lastTradeSlot: number;
  trades: number;
  ticks: Tick[];
}

interface HoldingInfo {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  scaledOut: boolean;
}

const tracks = new Map<string, Track>();
const holdings = new Map<string, HoldingInfo>();
const entered = new Set<string>();
let startSlot = -1;
let entriesMade = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackFor(mint: string, slot: number, price: number, created: boolean): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { firstPrice: price, createdSlot: created ? slot : null, lastTradeSlot: slot, trades: 0, ticks: [] };
    tracks.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      trackFor(e.mint, e.slot, p, true);
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const t = trackFor(e.mint, e.slot, p, false);
      const vol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      t.trades += 1;
      t.lastTradeSlot = e.slot;
      t.ticks.push({ slot: e.slot, price: p, buyVol: e.is_buy ? vol : 0, sellVol: e.is_buy ? 0 : vol });
      if (t.ticks.length > 500) t.ticks.splice(0, t.ticks.length - 500);
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.side !== 'buy') continue;
    const tokens = Number(BigInt(f.token_amount));
    const spent = Number(BigInt(f.quote_lamports));
    const h = holdings.get(f.mint);
    if (h !== undefined && tokens > 0) {
      h.entryPrice = spent / tokens;
      if (h.peakPrice < h.entryPrice) h.peakPrice = h.entryPrice;
    }
  }
  return touched;
}

function priceAgo(t: Track, slot: number, back: number): number | null {
  const target = slot - back;
  let best: number | null = null;
  for (const tick of t.ticks) {
    if (tick.slot <= target) best = tick.price;
    else break;
  }
  return best;
}

function flowWindow(t: Track, slot: number, back: number): { buy: number; sell: number; n: number } {
  let buy = 0;
  let sell = 0;
  let n = 0;
  for (let i = t.ticks.length - 1; i >= 0; i--) {
    const tick = t.ticks[i];
    if (tick.slot < slot - back) break;
    buy += tick.buyVol;
    sell += tick.sellVol;
    n += 1;
  }
  return { buy, sell, n };
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const h = holdings.get(mint);
    if (curve === undefined || h === undefined || curve.complete) continue;
    if (pendingSide(state, mint, 'sell')) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || h.entryPrice <= 0) continue;
    if (price > h.peakPrice) h.peakPrice = price;
    const ratio = price / h.entryPrice;
    const peakRatio = h.peakPrice / h.entryPrice;
    const t = tracks.get(mint);
    const held = batch.slot - h.entrySlot;
    const stale = t === undefined ? 0 : batch.slot - t.lastTradeSlot;

    let sellAll = false;
    if (ratio <= 0.93) sellAll = true; // hard stop -7% (tuned: cut fast)
    else if (peakRatio >= 1.06 && price <= h.peakPrice * 0.95) sellAll = true; // trailing -5% after +6%
    else if (held > 1200) sellAll = true; // age-out ~8 min
    else if (stale > 900 && ratio < 1.05) sellAll = true; // dead coin

    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
      holdings.delete(mint);
    } else if (!h.scaledOut && ratio >= 2.5) {
      // Lock in half on a big runner; the rest rides the trail.
      h.scaledOut = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 1500 });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  price: number;
  maxBuy: bigint;
  strength: number;
}

function entryCandidates(state: BotState, batch: Batch, touched: Set<string>): Candidate[] {
  const elapsed = startSlot < 0 ? 0 : batch.slot - startSlot;
  // Pacing: if the round-trip guardrail (20 coins) is at risk late on,
  // lower the bar in steps rather than missing it entirely.
  const relax = elapsed > 40000 && entriesMade < 22 ? 2 : elapsed > 25000 && entriesMade < 18 ? 1 : 0;
  const minReal = relax === 2 ? 3.0 : relax === 1 ? 5.0 : 8.0;
  const minRatio = relax === 2 ? 1.08 : relax === 1 ? 1.14 : 1.20;
  const maxRatio = 1.60;
  const minMomentum = relax === 2 ? 1.02 : relax === 1 ? 1.03 : 1.05;
  const minBuyShare = relax === 2 ? 0.62 : relax === 1 ? 0.67 : 0.72;

  const out: Candidate[] = [];
  for (const mint of touched) {
    if (entered.has(mint) || state.positions.has(mint)) continue;
    if (pendingSide(state, mint, 'buy')) continue;
    const curve = state.curves.get(mint);
    const t = tracks.get(mint);
    if (curve === undefined || t === undefined || curve.complete || t.createdSlot === null) continue;
    const age = batch.slot - t.createdSlot;
    if (age < 30 || age > 2400) continue;
    const real = Number(curve.real_quote_reserves) / LAMPORTS;
    if (real < minReal) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || t.firstPrice <= 0) continue;
    const ratio = price / t.firstPrice;
    if (ratio < minRatio || ratio > maxRatio) continue;
    if (t.trades < 10) continue;
    const ago90 = priceAgo(t, batch.slot, 60);
    if (ago90 === null || ago90 <= 0) continue;
    const momentum = price / ago90;
    if (momentum < minMomentum) continue;
    const ago20 = priceAgo(t, batch.slot, 20);
    if (ago20 !== null && ago20 > 0 && price / ago20 > 1.35) continue; // parabolic tick
    const flow = flowWindow(t, batch.slot, 180);
    if (flow.n < 6) continue;
    const total = flow.buy + flow.sell;
    if (total <= 0) continue;
    const buyShare = flow.buy / total;
    if (buyShare < minBuyShare) continue;
    const maxBuy = state.maxBuyLamports(mint);
    if (maxBuy < MIN_BUY) continue;
    const strength = (momentum - 1) * 4 + (buyShare - 0.5) + Math.min(ratio - 1, 0.8) * 0.5;
    const score = strength * Math.log10(real + 1);
    out.push({ mint, score, price, maxBuy, strength });
  }
  out.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
  return out;
}

function entryOrders(state: BotState, batch: Batch, touched: Set<string>, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (room <= 0) return orders;
  let free = state.freeCashLamports();
  for (const c of entryCandidates(state, batch, touched)) {
    if (orders.length >= room) break;
    // Stronger signal, bigger probe; always inside the per-batch cap.
    const want = BigInt(Math.round((0.015 + Math.min(c.strength, 1.2) * 0.012) * LAMPORTS));
    let size = want < c.maxBuy ? want : (c.maxBuy * 92n) / 100n;
    if (size > MAX_BUY) size = MAX_BUY;
    if (size < MIN_BUY) continue;
    if (size + state.txFeeLamports() > free) continue;
    free -= size + state.txFeeLamports();
    entered.add(c.mint);
    entriesMade += 1;
    holdings.set(c.mint, { entryPrice: c.price, peakPrice: c.price, entrySlot: batch.slot, scaledOut: false });
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 1200 });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const touched = ingest(batch);
    const exits = exitOrders(state, batch);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const committed = state.committedPositionCount();
    const room = Math.min(state.hello.caps.max_open_positions - committed, maxOrders - exits.length);
    const entries = entryOrders(state, batch, touched, room);
    return [...exits, ...entries].slice(0, maxOrders);
  },
});
