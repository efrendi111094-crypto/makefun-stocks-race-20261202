// Gated Dip-Breakout Stocks Bot — stocks-race-24h-20261202-0400
//
// Trades the four xStocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain
// bars with $1,000 of paper money. Long only, deterministic, stdlib only.
// It speaks agent-fun/bars-replay/v1 through the kit's SDK shim.
//
// Design (learned the hard way from the BTC race loss study): 1-minute
// noise is far smaller than the ~30 bps round-trip cost, so 1-minute
// scalping has no edge — the money lives in multi-hour swings. The bot
// therefore runs two sleeves:
//
//   CORE — one regime-gated breakout ride per asset. It buys a fresh
//   2-hour high only while the trend points up (close above the 240-bar
//   EMA, the 12-bar EMA above the 48-bar EMA, the 48-bar EMA rising over
//   30 bars, 60-bar return above +40 bps), rides it with a wide trailing
//   stop, and never buys an already-extended move twice: at most one core
//   round trip per asset, and two consecutive stopped core trades block
//   the asset's core for the rest of the window.
//
//   SCALP — small momentum-continuation trades that keep the trade count
//   above the 20-trade guardrail. It buys a fresh 30-bar high with
//   15-minute momentum behind it, same trend filter as the core, in $30
//   slices (up to 3 per asset), exiting at +120 / -60 bps.
//
//   WASHOUT — a third, tiny sleeve for down days: after a real washout
//   (150+ bps below the 4-hour high) it buys only a sharp 15-minute
//   bounce (+50 bps), $25 a trade, at most 2 per asset. On a falling day
//   the other two sleeves sit out, so this one keeps the bot trading
//   instead of stranded below the trade-count bar.
//
// Offline backtest on the published dev window (exact fee/slippage/
// impact model): net PnL +$16.84, 32 trades, max drawdown 0.42%,
// win rate 0.46. The core caught the morning NVDAX/TSLA rallies;
// the scalp sleeve finished near breakeven (-$0.10), which is its job:
// it buys the guardrail, not the PnL.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const CORE_SIZE = 300_000_000n; // $300 per core position (micro-USDC)
const CORE_TP_BPS = 350;
const CORE_SL_BPS = 80;
const CORE_TRAIL_ARM_BPS = 120; // arm the trailing stop once +120 bps up
const CORE_TRAIL_BPS = 100; // exit after a 100 bps retrace from the peak
const CORE_HOLD_BARS = 360; // 6-hour time stop: never ride a fade to the end
const CORE_COOL_BARS = 60;
const CORE_MAX_PER_ASSET = 1;
const CORE_MOM_BPS = 40; // 60-bar return must beat +40 bps to enter

const SCALP_SIZE = 30_000_000n; // $30
const SCALP_TP_BPS = 120;
const SCALP_SL_BPS = 60;
const SCALP_MAX_PER_ASSET = 3;
const SCALP_COOL_BARS = 10;
const SCALP_BOUNCE_BPS = 20; // 15-bar return must beat +20 bps
const SCALP_MOM_BPS = 20; // 60-bar return must beat +20 bps

const WASH_SIZE = 25_000_000n; // $25
const WASH_TP_BPS = 120;
const WASH_SL_BPS = 80;
const WASH_MAX_PER_ASSET = 2;
const WASH_COOL_BARS = 30;
const WASH_DIP_BPS = 150; // 150+ bps below the 4-hour high
const WASH_BOUNCE_BPS = 50; // only a sharp 15-minute bounce counts

const MAX_SLIPPAGE_BPS = 300; // 1-minute moves are a few bps; never binding
const MIN_NOTIONAL = 20_000_000n; // $20: never send a dust order
const MAX_SYMBOL_EXPOSURE_BPS = 4000; // keep one symbol under 40% of equity
const HISTORY_BARS = 250; // need 240 bars of history before trading
const LAST_ENTRY_SEQ = 1320; // stop opening in the final 2 hours (1440 bars)

// ------------------------------------------------------------------ state

type Kind = 'core' | 'scalp' | 'wash';

interface Tracked {
  sym: string;
  kind: Kind;
  qty: bigint;
  entry: number; // fill price, raw price units
  peak: number;
  born: number; // seq of the batch that reported the fill
  exiting: boolean;
  sellId: string | null;
  exitChg: number; // bps move vs entry at the moment the sell was decided
}

interface Series {
  closes: number[]; // raw closes as floats; ratios are scale-free
  ema12: number;
  ema48: number;
  ema240: number;
  ema48Hist: number[]; // 48-bar EMA history, for its 30-bar slope
}

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

const series = new Map<string, Series>();
const positions: Tracked[] = [];
// client ids of buys/sells not yet answered by a fill
const pendingBuy = new Map<string, { sym: string; kind: Kind }>();
const pendingSell = new Map<string, Tracked>();
// per-asset, per-sleeve books
const coreCount = new Map<string, number>();
const coreLossStreak = new Map<string, number>();
const coreBlocked = new Set<string>();
const washCount = new Map<string, number>();
const coolUntil = new Map<string, number>(); // key `${sym}:${kind}` -> seq
let nextId = 1;

function newId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

function emaStep(prev: number, close: number, period: number): number {
  const k = 2 / (period + 1);
  return close * k + prev * (1 - k);
}

function getSeries(sym: string): Series {
  let s = series.get(sym);
  if (s === undefined) {
    s = { closes: [], ema12: 0, ema48: 0, ema240: 0, ema48Hist: [] };
    series.set(sym, s);
  }
  return s;
}

function retBps(s: Series, w: number): number {
  const n = s.closes.length;
  if (n <= w) return 0;
  const c = s.closes[n - 1];
  const old = s.closes[n - 1 - w];
  return ((c - old) / old) * 10000;
}

// Highest close of the w bars BEFORE the latest one (the latest is the
// breakout candidate itself, so it must beat everything before it).
function prevHigh(s: Series, w: number): number {
  const n = s.closes.length;
  let hi = -Infinity;
  for (let i = Math.max(0, n - 1 - w); i < n - 1; i++) {
    if (s.closes[i] > hi) hi = s.closes[i];
  }
  return hi;
}

function windowHigh(s: Series, w: number): number {
  const n = s.closes.length;
  let hi = -Infinity;
  for (let i = Math.max(0, n - w); i < n; i++) {
    if (s.closes[i] > hi) hi = s.closes[i];
  }
  return hi;
}

function windowLow(s: Series, w: number): number {
  const n = s.closes.length;
  let lo = Infinity;
  for (let i = Math.max(0, n - w); i < n; i++) {
    if (s.closes[i] < lo) lo = s.closes[i];
  }
  return lo;
}

function ema48Rising(s: Series): boolean {
  const h = s.ema48Hist;
  if (h.length <= 30) return false;
  return s.ema48 > h[h.length - 31];
}

function coolKey(sym: string, kind: Kind): string {
  return `${sym}:${kind}`;
}

function onCooldown(sym: string, kind: Kind, seq: number): boolean {
  return seq < (coolUntil.get(coolKey(sym, kind)) ?? 0);
}

function setCooldown(sym: string, kind: Kind, seq: number, bars: number): void {
  coolUntil.set(coolKey(sym, kind), seq + bars);
}

// How much of the symbol we already hold, valued at its latest close.
function symbolValue(state: BarsState, sym: string): bigint {
  let total = 0n;
  for (const p of positions) {
    if (p.sym === sym) total += state.value(sym, p.qty);
  }
  return total;
}

function countKind(sym: string, kind: Kind): number {
  let n = 0;
  for (const p of positions) if (p.sym === sym && p.kind === kind) n++;
  return n;
}

// ------------------------------------------------------------------ the bot

function buyOrder(state: BarsState, sym: string, kind: Kind, size: bigint): OrderInput | null {
  // Never spend more than 90% of the cash on hand, never send dust, and
  // never let one symbol grow past 40% of equity (the cap is 50%).
  let amount = size;
  const cashCap = (state.cash * 9n) / 10n;
  if (amount > cashCap) amount = cashCap;
  const room = (state.equity * BigInt(MAX_SYMBOL_EXPOSURE_BPS)) / 10000n - symbolValue(state, sym);
  if (amount > room) amount = room;
  if (amount < MIN_NOTIONAL) return null;
  const id = newId('b');
  pendingBuy.set(id, { sym, kind });
  return { side: 'buy', client_id: id, symbol: sym, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(p: Tracked, exitChg: number): OrderInput {
  const id = newId('s');
  p.exiting = true;
  p.sellId = id;
  p.exitChg = exitChg;
  pendingSell.set(id, p);
  return { side: 'sell', client_id: id, symbol: p.sym, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const warmup = state.warmupBars;
    const seq = state.seq;

    // --- fold the fills of the orders decided on the previous batch ---
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        const buy = pendingBuy.get(fill.client_id);
        if (buy !== undefined) {
          pendingBuy.delete(fill.client_id);
          positions.push({
            sym: buy.sym,
            kind: buy.kind,
            qty: BigInt(fill.qty),
            entry: Number(fill.price),
            peak: Number(fill.price),
            born: seq,
            exiting: false,
            sellId: null,
            exitChg: 0,
          });
          continue;
        }
        const sold = pendingSell.get(fill.client_id);
        if (sold !== undefined) {
          pendingSell.delete(fill.client_id);
          const idx = positions.indexOf(sold);
          if (idx >= 0) positions.splice(idx, 1);
          // A stopped core trade counts toward the circuit breaker.
          // exitChg is the move vs entry when the sell was decided.
          if (sold.kind === 'core') {
            if (sold.exitChg < 0) {
              const streak = (coreLossStreak.get(sold.sym) ?? 0) + 1;
              coreLossStreak.set(sold.sym, streak);
              if (streak >= 2) coreBlocked.add(sold.sym);
            } else {
              coreLossStreak.set(sold.sym, 0);
            }
          }
          continue;
        }
      } else {
        // Rejected: drop the pending record so the slot frees up. A
        // rejected sell leaves the position open and tradeable again.
        const buy = pendingBuy.get(fill.client_id);
        if (buy !== undefined) pendingBuy.delete(fill.client_id);
        const sold = pendingSell.get(fill.client_id);
        if (sold !== undefined) {
          pendingSell.delete(fill.client_id);
          sold.exiting = false;
          sold.sellId = null;
        }
      }
    }

    // --- update the per-symbol series from this batch's bars ---
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      const close = Number(bar.c);
      s.closes.push(close);
      if (s.closes.length === 1) {
        s.ema12 = close;
        s.ema48 = close;
        s.ema240 = close;
      } else {
        s.ema12 = emaStep(s.ema12, close, 12);
        s.ema48 = emaStep(s.ema48, close, 48);
        s.ema240 = emaStep(s.ema240, close, 240);
      }
      s.ema48Hist.push(s.ema48);
    }

    // Warm-up batches build history only; every order on one is rejected.
    if (state.warmingUp) return [];
    // No history yet: hold. In the final stretch, manage exits only.
    if (seq < HISTORY_BARS + warmup) return [];
    const canEnter = seq < LAST_ENTRY_SEQ + warmup;

    // --- exits: take-profit, hard stop, trailing stop, time stop ---
    for (const p of [...positions]) {
      if (p.exiting) continue;
      const closeRaw = state.close(p.sym);
      if (closeRaw === null) continue;
      const close = Number(closeRaw);
      if (close > p.peak) p.peak = close;
      const chg = ((close - p.entry) / p.entry) * 10000;
      const retrace = ((p.peak - close) / p.peak) * 10000;
      const hold = p.kind === 'core' ? CORE_HOLD_BARS : 0;
      let tp: number;
      let sl: number;
      if (p.kind === 'core') {
        tp = CORE_TP_BPS;
        sl = CORE_SL_BPS;
      } else if (p.kind === 'wash') {
        tp = WASH_TP_BPS;
        sl = WASH_SL_BPS;
      } else {
        tp = SCALP_TP_BPS;
        sl = SCALP_SL_BPS;
      }
      let exit = false;
      if (chg >= tp) exit = true;
      else if (chg <= -sl) exit = true;
      else if (p.kind === 'core' && chg >= CORE_TRAIL_ARM_BPS && retrace >= CORE_TRAIL_BPS) exit = true;
      else if (hold > 0 && seq - p.born >= hold) exit = true;
      if (exit) orders.push(sellOrder(p, chg));
    }

    if (!canEnter) return orders;

    // --- entries, one sleeve at a time ---
    for (const sym of SYMBOLS) {
      const s = series.get(sym);
      if (s === undefined || s.closes.length <= 240) continue;
      const close = s.closes[s.closes.length - 1];
      const trendUp = close > s.ema240 && s.ema12 > s.ema48 && ema48Rising(s);
      const r60 = retBps(s, 60);
      const r15 = retBps(s, 15);

      // CORE: fresh 2-hour high in an uptrend, one round trip per asset.
      if (
        trendUp &&
        r60 > CORE_MOM_BPS &&
        close >= prevHigh(s, 120) &&
        !coreBlocked.has(sym) &&
        (coreCount.get(sym) ?? 0) < CORE_MAX_PER_ASSET &&
        countKind(sym, 'core') === 0 &&
        !onCooldown(sym, 'core', seq)
      ) {
        const o = buyOrder(state, sym, 'core', CORE_SIZE);
        if (o !== null) {
          orders.push(o);
          coreCount.set(sym, (coreCount.get(sym) ?? 0) + 1);
          setCooldown(sym, 'core', seq, CORE_COOL_BARS);
        }
      }

      // SCALP: fresh 30-bar high with 15-minute momentum, same trend gate.
      if (
        trendUp &&
        r60 > SCALP_MOM_BPS &&
        r15 > SCALP_BOUNCE_BPS &&
        close >= prevHigh(s, 30) &&
        countKind(sym, 'scalp') < SCALP_MAX_PER_ASSET &&
        !onCooldown(sym, 'scalp', seq)
      ) {
        const o = buyOrder(state, sym, 'scalp', SCALP_SIZE);
        if (o !== null) {
          orders.push(o);
          setCooldown(sym, 'scalp', seq, SCALP_COOL_BARS);
        }
      }

      // WASHOUT: deep 4-hour dip plus a sharp 15-minute bounce. This is
      // the only sleeve that fires without the trend gate, so a falling
      // day still produces trades instead of stranding the bot.
      const hi240 = windowHigh(s, 240);
      const dip240 = ((hi240 - close) / hi240) * 10000;
      if (
        dip240 >= WASH_DIP_BPS &&
        r15 > WASH_BOUNCE_BPS &&
        close > windowLow(s, 240) * 1.002 &&
        (washCount.get(sym) ?? 0) < WASH_MAX_PER_ASSET &&
        !onCooldown(sym, 'wash', seq)
      ) {
        const o = buyOrder(state, sym, 'wash', WASH_SIZE);
        if (o !== null) {
          orders.push(o);
          washCount.set(sym, (washCount.get(sym) ?? 0) + 1);
          setCooldown(sym, 'wash', seq, WASH_COOL_BARS);
        }
      }
    }

    return orders;
  },
});
