// Six-hour paper sprint bot for the pumpfun-replay template.
//
// Idea, in one paragraph: most fresh bonding curves die in their first
// minutes, so this bot ignores launches entirely and waits for a curve that
// has survived a while, attracted real SOL from several distinct buyers, is
// still taking in net buy flow, and sits near its short-window price high.
// That shape has a decent chance of one more leg up before it fades. The bot
// buys it once per coin and manages the exit mechanically: a quick
// take-profit, a fixed stop-loss, a trailing stop once the trade is in
// profit, a flow-reversal exit, and a hard time limit. Nothing is held in
// hope; the median coin ends far below where it traded, so time is the enemy.
//
// Guardrails shape the sizing and the pace guard. A qualifying run needs a
// round trip of at least 0.01 SOL on at least 20 coins with drawdown under
// 50 percent, and only a positive net PnL can take a paid place. Stakes are
// therefore kept near 2 percent of the 10 SOL paper capital at most, and if entries
// lag the pace needed to reach 20 coins inside six hours, a relaxed probe
// mode buys smaller tickets on liquid curves with positive flow. Probes use
// the same exits, so the guardrail is met by trading more, not by trading
// blind.
//
// Deterministic by construction: no clock, no randomness, no I/O beyond the
// harness wire. Every decision is a pure function of the batches received,
// iterated in insertion order, so the two graded executions agree byte for
// byte. Prices and values are computed from the curve reserves the shim
// tracks; amounts stay in bigint lamports where they touch orders.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
// All thresholds below were picked from round, defensible values and then
// sanity-checked on the dev window; they are deliberately not fine-tuned to
// single coins, because the final window is a different six hours.

const LAMPORTS = 1_000_000_000;

// Entry shape.
const MIN_AGE_SLOTS = 500; // mature curves only: fresh launches mostly dump
const MAX_AGE_SLOTS = 4000; // past this the curve is usually exhausted
const MIN_REAL_SOL = 2.5; // liquidity floor: below this the exit is a trap
const MAX_REAL_SOL = 60; // liquid curves, still short of completion
const FLOW_WINDOW_SLOTS = 60; // tape window the entry signal reads
const MIN_WINDOW_TRADES = 8;
const MIN_WINDOW_BUYERS = 5; // distinct wallets, not one wallet wash-trading
const MIN_NET_FLOW_SOL = 0.35; // net SOL bought inside the window
const MIN_BUY_SHARE = 0.62; // buys as a share of window trade count
const MAX_BUYER_SHARE = 0.5; // one wallet may not dominate window buy SOL
const MIN_PRICE_UP = 0.06; // price gain across the window, lower bound
const MAX_PRICE_UP = 0.85; // already vertical: the easy leg is gone
const NEAR_HIGH = 0.9; // price at least this share of the window high
const CREATOR_SELL_LIMIT_SOL = 0.05; // creator dumping disqualifies the coin

// Sizing. The harness caps each reply at 1 percent of real reserves, so the
// effective ticket is min(stake, cap); entries wait until the cap allows a
// ticket that also clears the 0.01 SOL round-trip floor with room to spare.
const STAKE_SOL = 0.2; // capped by 1 percent of reserves on most coins
const MIN_TICKET_SOL = 0.02;
const PROBE_STAKE_SOL = 0.05;
const MAX_ENTRIES_PER_BATCH = 2;
const CASH_RESERVE_SOL = 0.4; // never commit the last of the paper capital

// Exits, as fractions of position cost (liquidation value over cost).
const TAKE_PROFIT = 0.18; // bank the leg; round trips rarely stay up
const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.08; // trailing stop arms once value reaches cost * 1.08
const TRAIL_GIVEBACK = 0.1; // then exits on a 10 percent fall from peak value
const MAX_HOLD_SLOTS = 800;
const STALE_SLOTS = 700; // no trade on the coin for this long: leave
const FLOW_EXIT_WINDOW = 70;
const FLOW_EXIT_SOL = -0.8; // net selling this heavy ends the trade early

// Slippage: buys refuse a fill that moved too far during the latency, sells
// always go out wide because getting out matters more than the last tick.
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 10_000;

// Pace guard: 20 counted coins inside six hours. Elapsed time comes from the
// block timestamps inside the batches themselves, never from a local clock.
const TARGET_COINS = 22; // aim a little past the 20-coin floor
const WINDOW_SECONDS = 6 * 3600;
const PROBE_MIN_REAL_SOL = 2.5;
const PROBE_MIN_NET_FLOW_SOL = 0.15;
const PROBE_MIN_BUYERS = 3;

// ------------------------------------------------------------------- state

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface CoinWatch {
  creator: Pubkey | null;
  creatorSoldSol: number;
  tape: TapePrint[];
  lastTradeSlot: number;
  entered: boolean;
}

interface PositionWatch {
  entrySlot: number;
  peakValueRatio: number;
  sellSent: boolean;
}

const watch = new Map<Pubkey, CoinWatch>();
const held = new Map<Pubkey, PositionWatch>();
const countedCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let latestBlockTime: number | null = null;

function watchFor(mint: Pubkey): CoinWatch {
  let coin = watch.get(mint);
  if (coin === undefined) {
    coin = {
      creator: null,
      creatorSoldSol: 0,
      tape: [],
      lastTradeSlot: -1,
      entered: false,
    };
    watch.set(mint, coin);
  }
  return coin;
}

function curvePrice(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// What selling the whole position would roughly return right now: the curve
// pays virtual_quote * tokens / (virtual_token + tokens), then the protocol
// and creator fees (about 1.25 percent together) and one transaction fee.
function liquidationLamports(state: BotState, mint: Pubkey): bigint {
  const curve = state.curves.get(mint);
  const position = state.positions.get(mint);
  if (curve === undefined || position === undefined) return 0n;
  const tokens = position.token_amount;
  if (tokens === 0n) return 0n;
  const gross =
    (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
  const afterFees = (gross * 9875n) / 10_000n;
  const tx = state.txFeeLamports();
  return afterFees > tx ? afterFees - tx : 0n;
}

interface WindowStats {
  trades: number;
  buyers: number;
  netFlowSol: number;
  buyShare: number;
  topBuyerShare: number;
  priceUp: number;
  nearHigh: number;
}

function windowStats(coin: CoinWatch, nowSlot: number, priceNow: number): WindowStats {
  const from = nowSlot - FLOW_WINDOW_SLOTS;
  let trades = 0;
  let buys = 0;
  let netFlowSol = 0;
  let buySol = 0;
  let high = 0;
  let firstPrice = 0;
  const perBuyer = new Map<Pubkey, number>();
  for (const print of coin.tape) {
    if (print.slot < from) continue;
    if (firstPrice === 0) firstPrice = print.price;
    if (print.price > high) high = print.price;
    trades += 1;
    if (print.isBuy) {
      buys += 1;
      buySol += print.sol;
      netFlowSol += print.sol;
      perBuyer.set(print.user, (perBuyer.get(print.user) ?? 0) + print.sol);
    } else {
      netFlowSol -= print.sol;
    }
  }
  let topBuyer = 0;
  for (const sol of perBuyer.values()) if (sol > topBuyer) topBuyer = sol;
  return {
    trades,
    buyers: perBuyer.size,
    netFlowSol,
    buyShare: trades === 0 ? 0 : buys / trades,
    topBuyerShare: buySol === 0 ? 1 : topBuyer / buySol,
    priceUp: firstPrice === 0 ? 0 : priceNow / firstPrice - 1,
    nearHigh: high === 0 ? 0 : priceNow / high,
  };
}

function recentNetFlowSol(coin: CoinWatch, nowSlot: number): number {
  const from = nowSlot - FLOW_EXIT_WINDOW;
  let net = 0;
  for (const print of coin.tape) {
    if (print.slot < from) continue;
    net += print.isBuy ? print.sol : -print.sol;
  }
  return net;
}

// ------------------------------------------------------------- entry logic

function entrySignal(
  state: BotState,
  mint: Pubkey,
  coin: CoinWatch,
  probeMode: boolean,
): boolean {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || coin.entered) return false;
  if (curve.created_slot === null) return false;
  const age = state.slot - curve.created_slot;
  // Probe mode relaxes the flow shape below, never the maturity rule:
  // young curves are where the losses live, pace or no pace.
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realSol > MAX_REAL_SOL) return false;
  if (coin.creatorSoldSol > CREATOR_SELL_LIMIT_SOL) return false;
  const priceNow = curvePrice(state, mint);
  if (priceNow <= 0) return false;
  const stats = windowStats(coin, state.slot, priceNow);
  if (probeMode) {
    // Relaxed shape, same spirit: liquid, several buyers, money still coming
    // in, price not already collapsing away from its window high.
    return (
      realSol >= PROBE_MIN_REAL_SOL &&
      stats.buyers >= PROBE_MIN_BUYERS &&
      stats.netFlowSol >= PROBE_MIN_NET_FLOW_SOL &&
      stats.nearHigh >= 0.82 &&
      stats.priceUp <= MAX_PRICE_UP
    );
  }
  return (
    realSol >= MIN_REAL_SOL &&
    stats.trades >= MIN_WINDOW_TRADES &&
    stats.buyers >= MIN_WINDOW_BUYERS &&
    stats.netFlowSol >= MIN_NET_FLOW_SOL &&
    stats.buyShare >= MIN_BUY_SHARE &&
    stats.topBuyerShare <= MAX_BUYER_SHARE &&
    stats.priceUp >= MIN_PRICE_UP &&
    stats.priceUp <= MAX_PRICE_UP &&
    stats.nearHigh >= NEAR_HIGH
  );
}

function probeModeActive(): boolean {
  if (firstBlockTime === null || latestBlockTime === null) return false;
  const elapsed = latestBlockTime - firstBlockTime;
  if (elapsed < 1800) return false; // give the strict signal the first half hour
  const expectedByNow = (TARGET_COINS * elapsed) / WINDOW_SECONDS;
  return countedCoins.size + held.size < expectedByNow;
}

// -------------------------------------------------------------- exit logic

function exitReason(state: BotState, mint: Pubkey): string | null {
  const position = state.positions.get(mint);
  const meta = held.get(mint);
  if (position === undefined || meta === undefined || meta.sellSent) return null;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null; // replay closes it
  const cost = position.cost_lamports;
  if (cost === 0n) return null;
  const ratio = Number(liquidationLamports(state, mint)) / Number(cost);
  if (ratio > meta.peakValueRatio) meta.peakValueRatio = ratio;
  if (ratio >= 1 + TAKE_PROFIT) return 'take-profit';
  if (ratio <= 1 - STOP_LOSS) return 'stop-loss';
  if (
    meta.peakValueRatio >= 1 + TRAIL_ARM &&
    ratio <= meta.peakValueRatio * (1 - TRAIL_GIVEBACK)
  ) {
    return 'trailing-stop';
  }
  const coin = watch.get(mint);
  if (coin !== undefined) {
    if (state.slot - coin.lastTradeSlot >= STALE_SLOTS) return 'stale';
    if (
      ratio < 1.05 &&
      recentNetFlowSol(coin, state.slot) <= FLOW_EXIT_SOL
    ) {
      return 'flow-reversal';
    }
  }
  if (state.slot - meta.entrySlot >= MAX_HOLD_SLOTS) return 'time-limit';
  return null;
}

// ------------------------------------------------------------------- batch

function ingest(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      countedCoins.add(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = event.block_time;
      latestBlockTime = event.block_time;
    }
    const coin = watchFor(event.mint);
    if (event.event === 'CreateEvent') {
      coin.creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      coin.lastTradeSlot = event.slot;
      if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
        coin.creatorSoldSol += sol;
      }
      coin.tape.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol,
        user: event.user,
        // Price from this trade's own post-trade reserves, not the batch's
        // final reserves: several prints can share one slot.
        price:
          Number(BigInt(event.virtual_quote_reserves)) /
          Number(BigInt(event.virtual_token_reserves)),
      });
      // Keep the tape bounded: entry and exit windows are a few hundred
      // slots, so prints older than that can never matter again.
      const cutoff = state.slot - FLOW_WINDOW_SLOTS - FLOW_EXIT_WINDOW - 50;
      while (coin.tape.length > 0 && coin.tape[0].slot < cutoff) coin.tape.shift();
    }
  }
  // Track positions the account actually holds; a filled buy starts its
  // holding clock on the first batch that shows it.
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, { entrySlot: state.slot, peakValueRatio: 0, sellSent: false });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;

  // Exits first: freeing a slot and stopping a loss both outrank new entries.
  for (const mint of state.positions.keys()) {
    if (orders.length >= orderCap) break;
    if (exitReason(state, mint) === null) continue;
    const position = state.positions.get(mint);
    const meta = held.get(mint);
    if (position === undefined || meta === undefined) continue;
    meta.sellSent = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  // Entries: only coins that traded in this batch are candidates, taken in
  // the order their latest trade arrived, at most two fresh tickets a batch.
  const probe = probeModeActive();
  const stakeSol = probe ? PROBE_STAKE_SOL : STAKE_SOL;
  let free = state.freeCashLamports();
  const reserve = BigInt(Math.round(CASH_RESERVE_SOL * LAMPORTS));
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let entries = 0;
  const tradedNow: Pubkey[] = [];
  for (const event of batch.events) {
    if (event.event === 'TradeEvent' && !tradedNow.includes(event.mint)) {
      tradedNow.push(event.mint);
    }
  }
  for (const mint of tradedNow) {
    if (entries >= MAX_ENTRIES_PER_BATCH || orders.length >= orderCap) break;
    if (slots <= 0) break;
    if (state.positions.has(mint)) continue;
    const coin = watch.get(mint);
    if (coin === undefined || !entrySignal(state, mint, coin, probe)) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = BigInt(Math.round(stakeSol * LAMPORTS));
    const ticket = cap < stake ? cap : stake;
    const minTicket = BigInt(Math.round(MIN_TICKET_SOL * LAMPORTS));
    if (ticket < minTicket) continue;
    const tx = state.txFeeLamports();
    if (free - ticket - tx < reserve) continue;
    coin.entered = true;
    entries += 1;
    slots -= 1;
    free -= ticket + tx;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: ticket,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({ onBatch });
