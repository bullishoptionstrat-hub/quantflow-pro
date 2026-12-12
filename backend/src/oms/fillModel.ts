/**
 * NEXT-BAR FILL MODEL — Phase 5's rule for when and at what price a paper order
 * fills, from closed bars only. `fill-model/1`, untuned.
 *
 * An order submitted at instant `t` can only fill on a bar that OPENS at or
 * after `t` (`tOpen >= t`). A bar that was already forming when the order was
 * sent is never read: its open happened before the order existed.
 *
 * - MARKET: the open of that first bar, plus `slippageTicks × tickSize` against
 *   the order (BUY pays more, SELL receives less).
 * - STOP: the first such bar whose range reaches the trigger. The fill is the
 *   WORSE of the trigger and the open (a gap through the stop fills at the
 *   open), plus slippage against the order.
 * - LIMIT: the first such bar whose range reaches the limit. The fill is the
 *   BETTER of the limit and the open, with no slippage: a limit is never filled
 *   worse than its price. Touching the limit counts as a fill, which is an
 *   optimistic assumption for a resting order and is stated, not hidden.
 *
 * The fill is knowable at the bar's `closedAt` (except a MARKET fill, at its
 * open), so `knownAt` says which. A bar that is not a finite, ordered candle is
 * refused by name rather than skipped, because skipping it would let an order
 * fill on a later bar as if the bad one had not traded. Slippage has no default.
 */
import type { Bar } from '../market/bar';
import type { OrderKind, OrderSide } from './paperOms';

export const FILL_MODEL_VERSION = 'fill-model/1';

export interface FillOrder {
  side: OrderSide;
  kind: OrderKind;
  /** Trigger or limit; null for MARKET. */
  price: number | null;
  /** When the order was sent. */
  submittedAt: number;
}

export interface FillCosts {
  slippageTicks: number;
  tickSize: number;
}

export type FillResult =
  | { status: 'FILLED'; price: number; barTOpen: number; knownAt: number; gapped: boolean }
  | { status: 'NOT_FILLED' }
  | { status: 'REFUSED'; reasons: string[] };

function candleRefusal(b: Bar): string | null {
  const nums = [b.o, b.h, b.l, b.c, b.tOpen, b.closedAt];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return `bar ${b.tOpen}: not finite`;
  if (!(b.l <= Math.min(b.o, b.c) && b.h >= Math.max(b.o, b.c) && b.l > 0)) return `bar ${b.tOpen}: not an ordered candle`;
  if (!(b.closedAt > b.tOpen)) return `bar ${b.tOpen}: closes before it opens`;
  return null;
}

export function fillCostRefusals(c: unknown): string[] {
  if (c === null || typeof c !== 'object') return ['fill costs: not supplied; there is no default'];
  const o = c as Record<string, unknown>;
  const out: string[] = [];
  if (typeof o.slippageTicks !== 'number' || !Number.isFinite(o.slippageTicks) || o.slippageTicks < 0) out.push('slippageTicks: a finite non-negative number is required');
  if (typeof o.tickSize !== 'number' || !Number.isFinite(o.tickSize) || o.tickSize <= 0) out.push('tickSize: a finite positive number is required');
  return out;
}

/** Scan `bars` (in time order) for the order's fill. */
export function nextBarFill(order: FillOrder, bars: readonly Bar[], costs: FillCosts): FillResult {
  const bad = fillCostRefusals(costs);
  if (!Number.isFinite(order.submittedAt)) bad.push('submittedAt: not a finite instant');
  if (order.kind === 'MARKET') { if (order.price !== null) bad.push('MARKET carries no price'); }
  else if (typeof order.price !== 'number' || !Number.isFinite(order.price) || order.price <= 0) bad.push('price: finite positive required');
  if (bad.length > 0) return { status: 'REFUSED', reasons: bad };
  const slip = costs.slippageTicks * costs.tickSize;
  const against = (p: number) => (order.side === 'BUY' ? p + slip : p - slip);
  let prev = -Infinity;
  for (const b of bars) {
    if (b.tOpen < order.submittedAt) continue;
    const r = candleRefusal(b);
    if (r !== null) return { status: 'REFUSED', reasons: [r] };
    if (b.tOpen < prev) return { status: 'REFUSED', reasons: [`bar ${b.tOpen}: out of order`] };
    prev = b.tOpen;
    if (order.kind === 'MARKET') return { status: 'FILLED', price: against(b.o), barTOpen: b.tOpen, knownAt: b.tOpen, gapped: false };
    const p = order.price as number;
    if (order.kind === 'STOP') {
      if (order.side === 'BUY' && b.h >= p) return { status: 'FILLED', price: against(Math.max(b.o, p)), barTOpen: b.tOpen, knownAt: b.closedAt, gapped: b.o > p };
      if (order.side === 'SELL' && b.l <= p) return { status: 'FILLED', price: against(Math.min(b.o, p)), barTOpen: b.tOpen, knownAt: b.closedAt, gapped: b.o < p };
    } else {
      if (order.side === 'BUY' && b.l <= p) return { status: 'FILLED', price: Math.min(b.o, p), barTOpen: b.tOpen, knownAt: b.closedAt, gapped: b.o < p };
      if (order.side === 'SELL' && b.h >= p) return { status: 'FILLED', price: Math.max(b.o, p), barTOpen: b.tOpen, knownAt: b.closedAt, gapped: b.o > p };
    }
  }
  return { status: 'NOT_FILLED' };
}
