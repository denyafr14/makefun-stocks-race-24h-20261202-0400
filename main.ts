// Stocks race bot: rotation + dip-reversion, long only.
//
// Two legs, each with its own trend filter, sharing one position map:
//   - Rotation: every 120 bars, hold the top 2 assets by trailing 60-bar return,
//     but only when that return is positive; 25% of equity each. A rebalance's
//     sells go out on the rebalance bar and its buys on the next bar, because a
//     sell's proceeds never fund a buy of the same reply.
//   - Dip: on NVDAX and TSLAX (the two assets whose 1-minute moves are large
//     enough to clear the ~35-42 bps round-trip cost), buy 40% of equity when the
//     close sits at least 60 bps below its EMA-120 while EMA-120 is at or above
//     EMA-240 (no downtrend); sell when the close recovers to 30 bps above
//     EMA-120, or at +300 bps vs cost, or at -200 bps vs cost. A 5-bar cooldown
//     follows each dip sell.
//   - Guard: if equity falls 5% below its peak, flatten everything and stop.
//     It never fired on the dev window; it is race insurance, not a fitted rule.
// A position is sold only when the leg that owns it exits and the other leg does
// not also own it, so the legs never fight over the same shares. Orders cap
// their slippage at 100 bps past the close they were decided on. Everything is
// deterministic: float64 EMAs and ratios, no clock, no randomness.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const ROT_LB = 60;
const ROT_EVERY = 120;
const ROT_TOP = 2;
const ROT_SLICE_BPS = 2500n;
const DIP_SPAN = 120;
const TF_SPAN = 240;
const DIP_BPS = 60;
const EXIT_BPS = 30;
const DIP_SLICE_BPS = 4000n;
const DIP_TP_BPS = 300;
const DIP_SL_BPS = 200;
const DIP_COOLDOWN = 5;
const GUARD_BPS = 500;
const MAX_SLIPPAGE_BPS = 100;
const DIP_SYMS = ['NVDAX', 'TSLAX'] as const;

type Leg = 'rot' | 'dip';

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

const ema = (span: number): Ema => ({ span, warm: [], value: null });

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Each symbol's latest close as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** Each symbol's EMA-120 and EMA-240, stepped on its own bars. */
const emas = new Map<string, { fast: Ema; slow: Ema }>();
/** Which legs own each held symbol. */
const owners = new Map<string, Set<Leg>>();
/** The last batch a dip sell fired on, per symbol. */
const lastSell = new Map<string, number>();
/** Rotation buys deferred to the next batch (their sells filled first). */
let rotPending: string[] = [];
let peak = 0n;
let halted = false;

function emaOf(symbol: string): { fast: Ema; slow: Ema } {
  let s = emas.get(symbol);
  if (s === undefined) {
    s = { fast: ema(DIP_SPAN), slow: ema(TF_SPAN) };
    emas.set(symbol, s);
  }
  return s;
}

function ownedBy(symbol: string, leg: Leg): boolean {
  return owners.get(symbol)?.has(leg) ?? false;
}

function addOwner(symbol: string, leg: Leg): void {
  let s = owners.get(symbol);
  if (s === undefined) {
    s = new Set<Leg>();
    owners.set(symbol, s);
  }
  s.add(leg);
}

function dropOwner(symbol: string, leg: Leg): void {
  owners.get(symbol)?.delete(leg);
}

await runBars({
  onHello(state) {
    peak = BigInt(state.hello.capital.quote_units);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    for (const bar of batch.bars) {
      const s = emaOf(bar.symbol);
      step(s.fast, Number(bar.c));
      step(s.slow, Number(bar.c));
    }
    if (halted || state.warmingUp) return [];

    if (state.equity > peak) peak = state.equity;
    if ((peak - state.equity) * BPS > BigInt(GUARD_BPS) * peak) {
      halted = true;
      owners.clear();
      const sells: SellInput[] = [...state.positions].map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
      return sells;
    }

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    const buy = (symbol: string, sliceBps: bigint): void => {
      const byEquity = (sliceBps * state.equity) / BPS;
      let amount = byEquity < cash ? byEquity : cash;
      if (amount < minNotional) return;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
    };

    const sell = (symbol: string): void => {
      const held = state.positions.get(symbol);
      if (held === undefined) return;
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // --- rotation leg ---
    if (rotPending.length > 0) {
      const pending = rotPending;
      rotPending = [];
      for (const symbol of pending) {
        if (!state.positions.has(symbol)) {
          buy(symbol, ROT_SLICE_BPS);
          addOwner(symbol, 'rot');
        } else if (!ownedBy(symbol, 'rot')) {
          const cur = state.value(symbol, state.positions.get(symbol)!.qty);
          const target = (ROT_SLICE_BPS * state.equity) / BPS;
          if (target > cur) {
            const room = target - cur;
            const amount = room < cash ? room : cash;
            if (amount >= minNotional) {
              buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cash -= amount;
            }
          }
          addOwner(symbol, 'rot');
        }
      }
    } else if (batch.seq >= ROT_LB && batch.seq % ROT_EVERY === 0) {
      const ranked: { symbol: string; ret: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const closes = history.get(symbol)!;
        const now = closes[batch.seq];
        const then = closes[batch.seq - ROT_LB];
        if (now !== null && now !== undefined && then !== null && then !== undefined && then !== 0n) {
          ranked.push({ symbol, ret: Number(now) / Number(then) });
        }
      }
      // Sort is stable, so ties keep universe order.
      ranked.sort((a, b) => (a.ret > b.ret ? -1 : a.ret < b.ret ? 1 : 0));
      const want = new Set(ranked.filter((x) => (x.ret - 1) * 10000 >= 0).slice(0, ROT_TOP).map((x) => x.symbol));
      let soldAny = false;
      for (const [symbol] of state.positions) {
        if (!ownedBy(symbol, 'rot') || want.has(symbol)) continue;
        if (ownedBy(symbol, 'dip')) {
          dropOwner(symbol, 'rot');
        } else {
          sell(symbol);
          dropOwner(symbol, 'rot');
          soldAny = true;
        }
      }
      for (const symbol of want) {
        if (state.positions.has(symbol)) {
          if (!ownedBy(symbol, 'rot')) {
            const cur = state.value(symbol, state.positions.get(symbol)!.qty);
            const target = (ROT_SLICE_BPS * state.equity) / BPS;
            if (target > cur) {
              const room = target - cur;
              const amount = room < cash ? room : cash;
              if (amount >= minNotional) {
                buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
                cash -= amount;
              }
            }
            addOwner(symbol, 'rot');
          }
          continue;
        }
        if (soldAny) {
          rotPending.push(symbol);
        } else {
          buy(symbol, ROT_SLICE_BPS);
          addOwner(symbol, 'rot');
        }
      }
    }

    // --- dip leg (NVDAX, TSLAX only) ---
    // Decide only on a symbol with a bar in this batch: its close is fresh.
    // (The dev window has no missing bars, so this changes nothing there; it
    // keeps a stale close from triggering a buy on the live race window.)
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    for (const symbol of DIP_SYMS) {
      if (!fresh.has(symbol)) continue;
      const s = emas.get(symbol);
      if (s === undefined || s.fast.value === null || s.slow.value === null) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      if (ownedBy(symbol, 'dip')) {
        const held = state.positions.get(symbol)!;
        const value = state.value(symbol, held.qty);
        const up = c >= s.fast.value * (1 + EXIT_BPS / 10000);
        const tp = value * 10000n >= held.cost * BigInt(10000 + DIP_TP_BPS);
        const sl = value * 10000n <= held.cost * BigInt(10000 - DIP_SL_BPS);
        if (up || tp || sl) {
          if (ownedBy(symbol, 'rot')) {
            dropOwner(symbol, 'dip');
          } else {
            sell(symbol);
            dropOwner(symbol, 'dip');
          }
          lastSell.set(symbol, batch.seq);
        }
      } else {
        if (state.positions.has(symbol) && ownedBy(symbol, 'rot')) continue;
        const last = lastSell.get(symbol) ?? -1000000;
        if (batch.seq - last < DIP_COOLDOWN) continue;
        if (s.fast.value >= s.slow.value && c < s.fast.value * (1 - DIP_BPS / 10000)) {
          buy(symbol, DIP_SLICE_BPS);
          addOwner(symbol, 'dip');
        }
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    if (orders.length > caps.max_orders_per_bar) return orders.slice(0, caps.max_orders_per_bar);
    return orders;
  },
});
