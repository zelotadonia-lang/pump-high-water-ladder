// High-Water Ladder: a paper bot for the pumpfun-replay harness.
//
// Idea, in one breath: most fresh pump.fun curves die, and the few that pay do
// it by climbing the bonding curve in steps. So this bot only buys a coin
// after real SOL reserve has crossed a level that casual launches rarely
// reach, then adds size only when reserve prints a fresh high. A coin that
// stops making highs stops getting money. Exits ride a trailing stop under
// the best price seen, with a hard stop for the coins that rug straight
// after entry and one partial sale into strength so a round trip back to
// zero cannot erase a double.
//
// Two guardrails shape the sizing. The replay needs round trips of at least
// 0.01 SOL on 20 coins, so late in a quiet window the bot takes small scout
// positions in liquid coins just to bank the count. And every order pays
// curve fees both ways, so the bot prefers fewer, larger clips over spraying
// tiny ones: adds are spaced by reserve steps, not by the clock alone.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number) => BigInt(Math.round(x * 1e9));

// Entry gate: reserve crossing, coin age, and who is buying.
const CROSS_SOL = 6; // real reserve that counts as "climbing, not launched"
const MIN_AGE = 0; // slots; the crowd in the first slots is the signal
const MAX_AGE = 60; // older crossings are usually a second, weaker wave
const MIN_BUYERS = 8; // distinct buyers already in by the crossing slot // distinct buyers seen on the curve
const MIN_TRADES = 10;
const BUY_SHARE = 0.55; // buy volume share over the recent window
const WINDOW = 360; // slots of trade history kept for pressure readings

// Sizing ladder.
const FIRST_CLIP = 0.3; // SOL, before the per-batch reserve cap trims it
const TARGET_SOL = 1.7; // ceiling; the per-coin target scales with buyer count // full size for a coin that keeps making highs
const ADD_STEP = 1.05; // reserve must beat the last add level by this much
const ADD_CLIP = 0.28;
const MAX_CLIPS = 7; // per position; fees punish endless nibbling
const MAX_EXPOSURE = 8.2; // SOL of cost across open positions
const ADD_COOLDOWN = 4; // slots between clips on one coin

// Exits, as ratios of price (virtual quote reserve over virtual token reserve).
const HARD_STOP = 0.72; // versus average entry price
const TRAIL = 0.75; // versus peak price, once the coin has run
const TRAIL_TIGHT = 0.83; // after the partial sale
const PARTIAL_AT = 2.0; // sell part here, versus average entry price
const PARTIAL_FRAC = 0.4;
const STALE_SLOTS = 2600; // held this long without progress: leave
const STALE_GAIN = 1.12;

// Guardrail scouts for the 20-coin round-trip bar.
const SCOUT_AFTER = 18000; // slots into the window before scouts start
const SCOUT_NEED = 23; // distinct round-tripped coins aimed for
const SCOUT_SOL = 0.045;
const SCOUT_HOLD = 420; // slots, then sell whatever happened

const BUY_SLIP = 320;
const SELL_SLIP = 900;

interface Tape {
  born: number;
  buyers: Set<string>;
  trades: number;
  recent: { slot: number; buy: number; sell: number }[];
  peakReserve: number;
  crossedAt: number; // slot reserve first reached CROSS_SOL, -1 if never
  buyersAtCross: number;
  entries: number;
  lastExit: number;
}

interface Held {
  entrySlot: number;
  clips: number;
  lastClip: number;
  lastAddReserve: number;
  peakPrice: number;
  partialDone: boolean;
  scout: boolean;
  spent: number; // SOL sent in buys, for the target check
  target: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot = -1;

const priceOf = (vq: bigint, vt: bigint) => (vt === 0n ? 0 : Number(vq) / Number(vt));
const reserveOf = (state: BotState, mint: string) => {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / 1e9 : 0;
};

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { born: -1, buyers: new Set(), trades: 0, recent: [], peakReserve: 0, crossedAt: -1, buyersAtCross: 0, entries: 0, lastExit: -1 };
    tapes.set(mint, t);
  }
  return t;
}

function watch(state: BotState, batch: Batch) {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      tapeFor(e.mint, e.slot).born = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeFor(e.mint, e.slot);
      t.trades += 1;
      if (e.is_buy && t.buyers.size < 400) t.buyers.add(e.user);
      const amt = Number(BigInt(e.quote_amount)) / 1e9;
      t.recent.push({ slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt });
      while (t.recent.length && t.recent[0].slot < batch.slot - WINDOW) t.recent.shift();
      const r = Number(BigInt(e.real_quote_reserves)) / 1e9;
      if (r > t.peakReserve) t.peakReserve = r;
      if (t.crossedAt < 0 && r >= CROSS_SOL) { t.crossedAt = e.slot; t.buyersAtCross = t.buyers.size; }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const h = held.get(f.mint);
    if (f.side === 'buy' && h) h.spent += Number(BigInt(f.quote_lamports)) / 1e9;
    if (f.side === 'sell' && !state.positions.has(f.mint)) {
      roundTripped.add(f.mint);
      const t = tapes.get(f.mint);
      if (t) t.lastExit = batch.slot;
      held.delete(f.mint);
    }
  }
}

function pressure(t: Tape): number {
  let buy = 0;
  let sell = 0;
  for (const r of t.recent) {
    buy += r.buy;
    sell += r.sell;
  }
  return buy + sell === 0 ? 0 : buy / (buy + sell);
}

function exposure(state: BotState): number {
  let total = 0;
  for (const p of state.positions.values()) total += Number(p.cost_lamports) / 1e9;
  return total;
}

function clip(state: BotState, mint: string, wantSol: number, orders: OrderInput[]): boolean {
  const cap = state.maxBuyLamports(mint);
  if (cap < sol(0.012)) return false;
  const free = state.freeCashLamports();
  let amount = sol(wantSol);
  if (amount > cap) amount = cap;
  if (amount > free - sol(0.01)) amount = free - sol(0.01);
  if (amount < sol(0.012)) return false;
  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP });
  return true;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  watch(state, batch);
  const orders: OrderInput[] = [];
  const now = batch.slot;

  // Exits first: a slot spent deciding is a slot the curve can fall.
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const h = held.get(mint);
    if (!curve || curve.complete || pos.token_amount === 0n) continue;
    if ([...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint)) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (!h) {
      held.set(mint, { entrySlot: now, clips: 1, lastClip: now, lastAddReserve: reserveOf(state, mint), peakPrice: price, partialDone: false, scout: false, spent: Number(pos.cost_lamports) / 1e9, target: TARGET_SOL });
      continue;
    }
    if (price > h.peakPrice) h.peakPrice = price;
    const avg = pos.token_amount === 0n ? 0 : Number(pos.cost_lamports) / Number(pos.token_amount);
    const gain = avg > 0 ? price / avg : 1;
    const trail = h.partialDone ? TRAIL_TIGHT : TRAIL;
    const sellAll = (why: string) => {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
      console.error(`exit ${why} ${mint.slice(0, 6)} gain=${gain.toFixed(2)}`);
    };
    if (h.scout && now - h.entrySlot >= SCOUT_HOLD) sellAll('scout-done');
    else if (gain <= HARD_STOP) sellAll('hard-stop');
    else if (h.peakPrice > avg * 1.25 && price <= h.peakPrice * trail) sellAll('trail');
    else if (now - h.entrySlot > STALE_SLOTS && gain < STALE_GAIN) sellAll('stale');
    else if (!h.partialDone && gain >= PARTIAL_AT) {
      const part = (pos.token_amount * BigInt(Math.round(PARTIAL_FRAC * 100))) / 100n;
      if (part > 0n) {
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIP });
        h.partialDone = true;
      }
    }
  }
  const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));

  // Ladder adds: only into a fresh reserve high, only while buyers lead.
  for (const [mint, h] of held) {
    if (h.scout || selling.has(mint) || !state.positions.has(mint)) continue;
    if (h.clips >= MAX_CLIPS || h.spent >= h.target) continue;
    if (now - h.lastClip < ADD_COOLDOWN) continue;
    if (exposure(state) >= MAX_EXPOSURE) break;
    const reserve = reserveOf(state, mint);
    const t = tapes.get(mint);
    if (!t || reserve < h.lastAddReserve * ADD_STEP) continue;
    if (pressure(t) < 0.5) continue;
    if (clip(state, mint, Math.min(ADD_CLIP, h.target - h.spent), orders)) {
      h.clips += 1;
      h.lastClip = now;
      h.lastAddReserve = reserve;
    }
  }

  // Fresh entries, best crossing first, while a position slot is free.
  if (state.committedPositionCount() < state.hello.caps.max_open_positions && exposure(state) < MAX_EXPOSURE) {
    const candidates: { mint: string; score: number }[] = [];
    for (const [mint, t] of tapes) {
      if (held.has(mint) || state.positions.has(mint) || t.crossedAt < 0) continue;
      if (t.entries >= 2 || (t.lastExit > 0 && now - t.lastExit < 900)) continue;
      if (t.born < 0) continue;
      const age = now - t.born;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (now - t.crossedAt > 140) continue; // the crossing must be fresh news
      if (t.buyersAtCross < MIN_BUYERS || t.trades < MIN_TRADES) continue;
      const reserve = reserveOf(state, mint);
      if (reserve < CROSS_SOL * 0.94 || reserve > CROSS_SOL * 2.6 || reserve < t.peakReserve * 0.9) continue;
      const p = pressure(t);
      if (p < BUY_SHARE) continue;
      candidates.push({ mint, score: t.buyersAtCross * 2 + reserve * p });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const c of candidates) {
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      if (clip(state, c.mint, FIRST_CLIP, orders)) {
        const t = tapes.get(c.mint)!;
        t.entries += 1;
        held.set(c.mint, { entrySlot: now, clips: 1, lastClip: now, lastAddReserve: reserveOf(state, c.mint), peakPrice: 0, partialDone: false, scout: false, spent: 0, target: (tapes.get(c.mint)!.buyersAtCross >= 15 ? 1.7 : tapes.get(c.mint)!.buyersAtCross >= 11 ? 1.0 : 0.5) });
        console.error(`enter ${c.mint.slice(0, 6)} reserve=${reserveOf(state, c.mint).toFixed(1)}`);
      }
    }
  }

  // Scouts: bank the 20-coin bar if the real strategy has been picky.
  const elapsed = now - firstSlot;
  if (elapsed > SCOUT_AFTER && roundTripped.size + held.size < SCOUT_NEED) {
    if (state.committedPositionCount() + orders.length < state.hello.caps.max_open_positions) {
      let best = '';
      let bestReserve = 4;
      for (const [mint, t] of tapes) {
        if (held.has(mint) || roundTripped.has(mint) || t.trades < 15) continue;
        const reserve = reserveOf(state, mint);
        if (reserve > bestReserve && pressure(t) >= 0.45) {
          best = mint;
          bestReserve = reserve;
        }
      }
      if (best && clip(state, best, SCOUT_SOL, orders)) {
        held.set(best, { entrySlot: now, clips: 1, lastClip: now, lastAddReserve: bestReserve, peakPrice: 0, partialDone: true, scout: true, spent: 0, target: SCOUT_SOL });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch: decide });
