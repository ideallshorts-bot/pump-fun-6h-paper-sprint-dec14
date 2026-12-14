// Dec-14 paper sprint bot: launch-intensity entries, plus small guardrail
// filler trades.
//
// Economics from the kit's competition.yaml: 10 SOL capital, at most 5 open
// positions, one batch's buys on a coin may spend at most 1% of its real SOL
// reserve, orders fill 2 slots after the decision batch, curve fees run about
// 125 bps a leg plus ~0.000105 SOL transaction fee per order. Most flow
// signals pay those fees to buy a price that already moved. The exception this
// bot trades is the first seconds of a launch: when a brand-new curve draws
// many distinct buyers and several SOL of buy flow within its first handful
// of slots, with almost no selling, demand is still arriving rather than
// leaving. Entry is immediate at the reserve cap; while the position is not
// underwater and flow stays one-sided, capped adds repeat every few dozen
// slots so size concentrates in launches that keep drawing buyers. Exits are
// a tight trailing stop, a hard stop, a flow-flip exit and a time stop.
// Guardrails: a round trip of at least 0.01 SOL on at least 20 coins and max
// drawdown at most 50%. Launch entries alone may not reach 20 coins in a
// quiet window, so when the distinct-coin count lags the clock the bot adds
// tiny filler round trips on pulled-back proven coins, sized to cost little.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- launch entry: demand intensity in the first slots ----
const LAUNCH_MAX_AGE = 8;
const LAUNCH_MIN_BUYERS = 22;
const LAUNCH_MIN_BUY_SOL = 14;
const LAUNCH_MIN_SHARE = 0.88;
const LAUNCH_MIN_RESERVE = (3n * SOL) / 2n;
const LAUNCH_MAX_RESERVE = 40n * SOL;

// ---- sizing / adds ----
const FIRST_SIZE_CAP = (8n * SOL) / 10n;
const ADD_SIZE_CAP = (8n * SOL) / 10n;
const MAX_POSITION_COST = 35n * SOL / 10n;
const MIN_SIZE = (12n * SOL) / 1000n;
const ADD_EVERY_SLOTS = 10;
const ADD_MIN_PNL = -0.02;
const BUY_SLIPPAGE_BPS = 1000;
const MAX_BUYS_PER_BATCH = 3;

// ---- exits ----
const STOP_LOSS = -0.07;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.05;
const TAKE_PROFIT = 0.6;
const TIME_STOP_SLOTS = 900;
const FLOW_EXIT_WINDOW = 40;
const FLOW_EXIT_SELL_SHARE = 0.65;
const FLOW_EXIT_MIN_SELL_SOL = 0.8;
const SELL_SLIPPAGE_BPS = 1500;

// ---- guardrail filler: tiny dip round trips when coin count lags ----
const FILLER_SIZE_CAP = (3n * SOL) / 100n; // 0.03 SOL
const FILLER_MIN_RESERVE = 5n * SOL;
const FILLER_MAX_RESERVE = 60n * SOL;
const FILLER_MIN_AGE = 500;
const FILLER_MAX_FROM_PEAK = -0.35;
const FILLER_WINDOW = 150;
const GUARDRAIL_COINS = 20;
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 800;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintTrack {
  ticks: TradeTick[];
  firstSlot: number;
  peakPrice: number;
  // cumulative launch demand, only tracked while young
  launchBuyers: Set<string>;
  launchBuySol: number;
  launchSellSol: number;
  entries: number;
  cooldownUntil: number;
  lastBuySlot: number;
  isFiller: boolean;
}

interface OpenTrade {
  entrySlot: number;
  peakPrice: number;
}

const tracks = new Map<string, MintTrack>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();
let firstBatchSlot: number | null = null;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      ticks: [],
      firstSlot: slot,
      peakPrice: 0,
      launchBuyers: new Set(),
      launchBuySol: 0,
      launchSellSol: 0,
      entries: 0,
      cooldownUntil: 0,
      lastBuySlot: -1_000_000,
      isFiller: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  startPrice: number;
  lastIsBuy: boolean;
}

function flowIn(t: MintTrack, nowSlot: number, window: number): Flow | null {
  const from = nowSlot - window;
  let buySol = 0;
  let sellSol = 0;
  let startPrice = 0;
  let lastIsBuy = false;
  let count = 0;
  const buyers = new Set<string>();
  for (const tick of t.ticks) {
    if (tick.slot < from) continue;
    if (count === 0) startPrice = tick.price;
    if (tick.isBuy) {
      buySol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellSol += tick.sol;
    }
    lastIsBuy = tick.isBuy;
    count++;
  }
  if (count === 0) return null;
  return { buySol, sellSol, buyers, startPrice, lastIsBuy };
}

function guardrailPressure(elapsed: number): number {
  const frac = Math.min(1, elapsed / 54_000);
  const want = GUARDRAIL_COINS * 1.3 * frac;
  if (tradedMints.size >= want) return 0;
  return Math.min(1, (want - tradedMints.size) / GUARDRAIL_COINS + frac * 0.5);
}

function launchSignal(state: BotState, mint: string, nowSlot: number): number {
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!curve || !t || curve.complete || curve.created_slot === null) return 0;
  const age = nowSlot - curve.created_slot;
  if (age > LAUNCH_MAX_AGE) return 0;
  if (curve.real_quote_reserves < LAUNCH_MIN_RESERVE) return 0;
  if (curve.real_quote_reserves > LAUNCH_MAX_RESERVE) return 0;
  if (t.launchBuyers.size < LAUNCH_MIN_BUYERS) return 0;
  if (t.launchBuySol < LAUNCH_MIN_BUY_SOL) return 0;
  const total = t.launchBuySol + t.launchSellSol;
  if (total <= 0 || t.launchBuySol / total < LAUNCH_MIN_SHARE) return 0;
  return t.launchBuySol * Math.min(2, t.launchBuyers.size / 15);
}

function fillerSignal(state: BotState, mint: string, nowSlot: number, pressure: number): boolean {
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!curve || !t || curve.complete) return false;
  if (curve.real_quote_reserves < FILLER_MIN_RESERVE) return false;
  if (curve.real_quote_reserves > FILLER_MAX_RESERVE) return false;
  const age = nowSlot - (curve.created_slot ?? t.firstSlot);
  if (age < FILLER_MIN_AGE) return false;
  const price = priceOf(state, mint);
  if (price === null || t.peakPrice <= 0) return false;
  // As guardrail pressure grows, accept shallower pullbacks and thinner flow:
  // a tiny filler round trip that happens beats a guardrail miss.
  if (price / t.peakPrice - 1 > FILLER_MAX_FROM_PEAK + 0.2 * pressure) return false;
  const flow = flowIn(t, nowSlot, FILLER_WINDOW);
  if (!flow || !flow.lastIsBuy) return false;
  const total = flow.buySol + flow.sellSol;
  const minBuySol = 0.8 * (1 - 0.6 * pressure);
  const minShare = 0.6 - 0.12 * pressure;
  const minBuyers = Math.max(3, Math.round(6 * (1 - 0.5 * pressure)));
  return total > 0 && flow.buySol >= minBuySol && flow.buySol / total >= minShare && flow.buyers.size >= minBuyers;
}

function cappedSize(state: BotState, mint: string, cap: bigint): bigint {
  const reserveCap = (state.maxBuyLamports(mint) * 98n) / 100n;
  let size = cap < reserveCap ? cap : reserveCap;
  const free = state.freeCashLamports();
  if (size > free / 3n) size = free / 3n;
  return size >= MIN_SIZE ? size : 0n;
}

function positionPnl(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const price = priceOf(state, mint);
  if (!holding || price === null || holding.cost_lamports === 0n) return null;
  return (Number(holding.token_amount) * price * 0.982) / Number(holding.cost_lamports) - 1;
}

await runBot({
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = nowSlot;
    const elapsed = nowSlot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        tradedMints.add(fill.mint);
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, { entrySlot: nowSlot, peakPrice: priceOf(state, fill.mint) ?? 0 });
        }
      } else if (!state.positions.has(fill.mint)) {
        openTrades.delete(fill.mint);
        const t = tracks.get(fill.mint);
        if (t) t.cooldownUntil = nowSlot + COOLDOWN_SLOTS;
      }
    }

    const activeMints: string[] = [];
    const seenActive = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        trackFor(e.mint, e.slot);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const t = trackFor(e.mint, e.slot);
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const price = vt > 0 ? vq / vt : 0;
      if (price > t.peakPrice) t.peakPrice = price;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      const curve = state.curves.get(e.mint);
      const createdSlot = curve?.created_slot ?? t.firstSlot;
      if (e.slot - createdSlot <= LAUNCH_MAX_AGE + 5) {
        if (e.is_buy) {
          t.launchBuyers.add(e.user);
          t.launchBuySol += sol;
        } else {
          t.launchSellSol += sol;
        }
      }
      t.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, price });
      const cutoff = nowSlot - FILLER_WINDOW - 30;
      while (t.ticks.length > 0 && t.ticks[0].slot < cutoff) t.ticks.shift();
      if (!seenActive.has(e.mint)) {
        seenActive.add(e.mint);
        activeMints.push(e.mint);
      }
    }

    const pressure = guardrailPressure(elapsed);

    // ---- exits ----
    const exiting = new Set<string>();
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const price = priceOf(state, mint);
      if (!curve || price === null || holding.token_amount === 0n) continue;
      const trade = openTrades.get(mint) ?? { entrySlot: nowSlot, peakPrice: price };
      if (price > trade.peakPrice) trade.peakPrice = price;
      openTrades.set(mint, trade);
      const pnl = positionPnl(state, mint) ?? 0;
      const heldSlots = nowSlot - trade.entrySlot;
      const peakPnl =
        (Number(holding.token_amount) * trade.peakPrice * 0.982) / Number(holding.cost_lamports) - 1;

      let exit = false;
      if (curve.complete) exit = true;
      else if (pnl >= TAKE_PROFIT) exit = true;
      else if (pnl <= STOP_LOSS) exit = true;
      else if (peakPnl >= TRAIL_ARM && pnl >= 0.01 && price <= trade.peakPrice * (1 - TRAIL_GIVEBACK)) exit = true;
      else if (heldSlots >= TIME_STOP_SLOTS) exit = true;
      else if (heldSlots >= 60 && pnl < 0.05) {
        const t = tracks.get(mint);
        if (t) {
          const flow = flowIn(t, nowSlot, FLOW_EXIT_WINDOW);
          if (
            flow &&
            flow.sellSol >= FLOW_EXIT_MIN_SELL_SOL &&
            flow.sellSol / (flow.buySol + flow.sellSol) >= FLOW_EXIT_SELL_SHARE
          ) exit = true;
        }
      }

      if (exit && orders.length < maxOrders) {
        exiting.add(mint);
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // ---- adds on launch positions that are not underwater ----
    let buys = 0;
    for (const [mint, holding] of state.positions) {
      if (buys >= MAX_BUYS_PER_BATCH || orders.length >= maxOrders) break;
      if (exiting.has(mint) || holding.cost_lamports >= MAX_POSITION_COST) continue;
      const t = tracks.get(mint);
      if (!t || t.isFiller || nowSlot - t.lastBuySlot < ADD_EVERY_SLOTS) continue;
      const pnl = positionPnl(state, mint);
      if (pnl === null || pnl < ADD_MIN_PNL) continue;
      let pendingOrder = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pendingOrder = true;
      if (pendingOrder) continue;
      const flow = flowIn(t, nowSlot, FLOW_EXIT_WINDOW);
      if (!flow || flow.buySol < 0.5) continue;
      const total = flow.buySol + flow.sellSol;
      if (total <= 0 || flow.buySol / total < 0.6) continue;
      const room = MAX_POSITION_COST - holding.cost_lamports;
      const size = cappedSize(state, mint, ADD_SIZE_CAP < room ? ADD_SIZE_CAP : room);
      if (size <= 0n) continue;
      t.lastBuySlot = nowSlot;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      buys++;
    }

    // ---- fresh launch entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && buys < MAX_BUYS_PER_BATCH) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of activeMints) {
        if (state.positions.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t || t.entries >= 1) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        const score = launchSignal(state, mint, nowSlot);
        if (score > 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || slotsFree <= 0 || orders.length >= maxOrders) break;
        const size = cappedSize(state, c.mint, FIRST_SIZE_CAP);
        if (size <= 0n) continue;
        const t = trackFor(c.mint, nowSlot);
        t.entries++;
        t.lastBuySlot = nowSlot;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        buys++;
        slotsFree--;
      }
    }

    // ---- guardrail filler, keeping one slot free for launches ----
    const fillerSlotFloor = pressure > 0.7 ? 0 : 1;
    if (pressure > 0.25 && slotsFree > fillerSlotFloor && buys < MAX_BUYS_PER_BATCH) {
      for (const mint of activeMints) {
        if (buys >= MAX_BUYS_PER_BATCH || slotsFree <= fillerSlotFloor || orders.length >= maxOrders) break;
        if (state.positions.has(mint) || tradedMints.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t || nowSlot < t.cooldownUntil || t.entries >= MAX_ENTRIES_PER_MINT) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        if (!fillerSignal(state, mint, nowSlot, pressure)) continue;
        const size = cappedSize(state, mint, FILLER_SIZE_CAP);
        if (size <= 0n) continue;
        t.entries++;
        t.isFiller = true;
        t.lastBuySlot = nowSlot;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        buys++;
        slotsFree--;
      }
    }

    return orders;
  },
});
