// two-dollars-one-replay-bot
//
// Paper-trading bot for make.fun's "Two Dollars, One Replay" bounty.
// Speaks agent-fun/replay/v2 through the vendored shim (vendor/makefun-bot.ts).
//
// Strategy: buy the dip on established pump.fun bonding curves, scalp the
// bounce. Offline analysis of the dev replay showed that chasing early
// momentum loses money: the burst happens inside the fill lag, so a
// momentum buy fills near the top and then fades. What survives fees is
// the opposite shape — a coin that already proved itself (a real spike,
// many distinct buyers, deep real reserves), has since pulled back, and
// just printed a large buy (a whale stepping back in):
//   * Entry: price down >= 12% from its running peak, where the peak is
//     >= 2.25x the create price and less than 1000 slots old, with >= 12
//     distinct buyers so far, real SOL reserves between 8 and 40, the coin
//     younger than 3000 slots, and the triggering trade a buy of >= 1 SOL.
//   * Exit: a fast scalp — take profit at +5%, cut at -2.5%, trail 2% off
//     the peak since entry, or give up after 400 slots; never hold into
//     a CompleteEvent (exit when real reserves approach the migration
//     zone). The fill lag works FOR take-profit exits: a sell decided
//     while the price is rising fills higher still. Sell slippage is wide
//     (30%) so an exit almost never strands on a rejection while the
//     coin crashes.
//   * Rotation: at most 5 open positions, small buys (<= 0.06 SOL), one
//     round trip per mint, so the bot spreads across many coins and
//     clears the 20-distinct-mint guardrail.
//   * Deterministic: no clock, no environment, no Math.random. Every
//     decision is a pure function of the hello message and the batches
//     seen so far, so the two grading executions produce identical logs.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- tunables ---------------------------------------------------------
const BUY_SIZE = (SOL * 6n) / 100n; // target buy: 0.06 SOL
const MIN_BUY = SOL / 100n; // smallest buy worth the fees: 0.01 SOL
const CASH_RESERVE = (SOL * 3n) / 10n; // keep 0.3 SOL cash unspent
const TAKE_PROFIT = 0.05; // sell at +5% vs entry
const STOP_LOSS = -0.025; // sell at -2.5% vs entry
const TRAIL_DROP = 0.02; // sell at 2% below the peak since entry
const MAX_HOLD_SLOTS = 400; // give up on a flat position after this long
const MAX_AGE_SLOTS = 3000; // only enter coins created within this many slots
const PEAK_AGE_SLOTS = 1000; // the peak must be this fresh
const DIP_MIN = 0.12; // price down >= 12% from its running peak
const PEAK_MULT_MIN = 2.25; // the peak must be >= 2.25x the create price
const MIN_DISTINCT_BUYERS = 12; // >= 12 distinct wallets bought so far
const MIN_TRADES = 8; // at least 8 trades seen on the curve
const MIN_TRIGGER_SOL = 1.0; // the triggering buy must be >= 1 SOL
const MIN_REAL_SOL = 8n * SOL; // real reserves >= 8 SOL (liquid, established)
const MAX_REAL_SOL = 40n * SOL; // too big / too late to chase
const NEAR_COMPLETE_SOL = 55n * SOL; // exit before the curve completes
const SLIPPAGE_BPS = 1000; // 10% slippage allowance (fills land 2 slots later)
const SELL_SLIPPAGE_BPS = 3000; // exits must almost never reject: a sell that
// fills 30% worse still beats holding a crashing coin while the order sits rejected

// ---- per-mint tape ----------------------------------------------------
interface MintStats {
  createdSlot: number | null;
  createPrice: number;
  peak: number; // highest price seen since creation
  peakSlot: number; // slot the peak was set
  lastPrice: number;
  lastSlot: number;
  lastRealSol: number; // real SOL reserves after the latest trade
  trades: number;
  distinctBuyers: number;
  buyerSet: Set<string>; // capped: frozen once distinctBuyers hits 25
}

interface PosInfo {
  entryPrice: number; // lamports per token unit, buy fees included
  entrySlot: number;
  peak: number; // highest price seen since entry
}

const stats = new Map<string, MintStats>();
const positions = new Map<string, PosInfo>();
const traded = new Set<string>(); // mints already bought once this run
const pendingSell = new Set<string>(); // mints with a sell order in flight
const pendingBuy = new Set<string>(); // mints with a buy order in flight
const complete = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function getStats(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: null, createPrice: 0, peak: 0, peakSlot: -1,
      lastPrice: 0, lastSlot: -1, lastRealSol: 0, trades: 0,
      distinctBuyers: 0, buyerSet: new Set<string>(),
    };
    stats.set(mint, s);
  }
  return s;
}

function pruneStats(slot: number): void {
  if (stats.size <= 4000) return;
  for (const [mint, s] of stats) {
    if (slot - s.lastSlot > 3000 && !positions.has(mint)) stats.delete(mint);
  }
}

await runBot({
  onHello(state: BotState): void {
    // The hello message carries the seed, caps and fees; this bot uses no
    // randomness at all, so the seed is only noted, never consumed.
    console.error(`[bot] hello: seed=${state.hello.seed} capital=${state.hello.capital.lamports} maxPositions=${state.hello.caps.max_open_positions}`);
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // ---- 1. Learn from fills that resolved since the last batch. ----
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const quote = BigInt(fill.quote_lamports);
        if (tokens > 0n && quote > 0n) {
          const entry = Number(quote) / Number(tokens);
          positions.set(fill.mint, { entryPrice: entry, entrySlot: fill.slot, peak: entry });
          traded.add(fill.mint);
        }
        pendingBuy.delete(fill.mint);
      } else {
        // Sell filled (ours or the harness's close): position is gone.
        positions.delete(fill.mint);
        pendingSell.delete(fill.mint);
        traded.add(fill.mint);
      }
    }
    // Rejected / failed orders free their mint for a fresh decision.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') continue;
      if (fill.side === 'buy') pendingBuy.delete(fill.mint);
      else pendingSell.delete(fill.mint);
    }

    // ---- 2. Fold this batch's events into the per-mint tape. ----
    // `candidates` collects, in event order, every mint whose latest trade
    // is a >= 1 SOL buy on a qualifying dip — the entry signal, checked
    // trade by trade exactly as the offline backtest did.
    const candidates: string[] = [];
    const seenCandidate = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = getStats(e.mint);
        s.createdSlot = e.slot;
        s.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (s.createPrice > 0) {
          s.peak = s.createPrice;
          s.peakSlot = e.slot;
          s.lastPrice = s.createPrice;
        }
        s.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const s = getStats(e.mint);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          s.lastPrice = p;
          if (p > s.peak) { s.peak = p; s.peakSlot = e.slot; }
        }
        s.lastRealSol = Number(BigInt(e.real_quote_reserves)) / Number(SOL);
        if (e.is_buy && s.distinctBuyers < 25 && !s.buyerSet.has(e.user)) {
          s.buyerSet.add(e.user);
          s.distinctBuyers = s.buyerSet.size;
          if (s.distinctBuyers >= 25) s.buyerSet.clear();
        }
        s.trades += 1;
        s.lastSlot = e.slot;
        // Entry signal, evaluated on this trade's post-trade state.
        const solAmt = Number(BigInt(e.sol_amount)) / Number(SOL);
        if (
          e.is_buy && solAmt >= MIN_TRIGGER_SOL &&
          !traded.has(e.mint) && !pendingBuy.has(e.mint) && !complete.has(e.mint) &&
          !seenCandidate.has(e.mint) &&
          s.createdSlot !== null && slot - s.createdSlot <= MAX_AGE_SLOTS &&
          s.trades >= MIN_TRADES &&
          s.createPrice > 0 && s.peak >= s.createPrice * PEAK_MULT_MIN &&
          slot - s.peakSlot <= PEAK_AGE_SLOTS &&
          s.distinctBuyers >= MIN_DISTINCT_BUYERS &&
          s.peak > 0 && s.lastPrice <= s.peak * (1 - DIP_MIN) &&
          s.lastRealSol >= 8 && s.lastRealSol <= 40
        ) {
          seenCandidate.add(e.mint);
          candidates.push(e.mint);
        }
      } else {
        // CompleteEvent: the curve is done; never trade it again.
        complete.add(e.mint);
        positions.delete(e.mint);
        pendingSell.delete(e.mint);
        pendingBuy.delete(e.mint);
      }
    }

    // ---- 3. Exits: manage every open position on this slot. ----
    for (const [mint, holding] of state.positions) {
      if (complete.has(mint) || pendingSell.has(mint)) continue;
      const info = positions.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      // Entry price unknown (e.g. position opened before a restart of our
      // tracking): fall back to cost basis from the account itself.
      const entry = info !== undefined ? info.entryPrice : Number(holding.cost_lamports) / Number(holding.token_amount);
      if (entry <= 0) continue;
      if (info !== undefined && price > info.peak) info.peak = price;
      const peak = info !== undefined ? info.peak : price;
      const gain = price / entry - 1;
      const entrySlot = info !== undefined ? info.entrySlot : slot;
      const tooOld = slot - entrySlot >= MAX_HOLD_SLOTS;
      const faded = price <= peak * (1 - TRAIL_DROP);
      const nearComplete = curve.real_quote_reserves >= NEAR_COMPLETE_SOL;
      if (gain >= TAKE_PROFIT || gain <= STOP_LOSS || tooOld || faded || nearComplete) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }

    // ---- 4. Entries: buy the dip on proven, liquid curves. ----
    const maxPositions = state.hello.caps.max_open_positions;
    if (candidates.length > 0 && state.committedPositionCount() < maxPositions) {
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      for (const mint of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + countBuys(orders) >= maxPositions) break;
        if (traded.has(mint) || pendingBuy.has(mint)) continue;
        if (complete.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        let size = BUY_SIZE < cap ? BUY_SIZE : cap;
        const capped = (cap * 9n) / 10n;
        if (capped < size) size = capped;
        if (size < MIN_BUY) continue;
        if (freeCash - size - txFee < CASH_RESERVE) {
          const afford = freeCash - CASH_RESERVE - txFee;
          if (afford < MIN_BUY) continue;
          size = afford < size ? afford : size;
        }
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
        pendingBuy.add(mint);
        freeCash -= size + txFee;
      }
    }

    pruneStats(slot);
    return orders;
  },

  onDone(state: BotState): void {
    console.error(
      `[bot] done: cash=${state.cash} positions=${state.positions.size} distinctTraded=${traded.size}`,
    );
  },
});

function countBuys(orders: OrderInput[]): number {
  let n = 0;
  for (const o of orders) if (o.side === 'buy') n++;
  return n;
}
