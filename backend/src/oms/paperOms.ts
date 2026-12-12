/**
 * PAPER OMS — the order book the backtester (Phase 4) fills through, and the
 * one paper trading (Phase 5) will use, so research and paper cannot diverge.
 *
 * What is here, and nothing more:
 * - an order state machine: NEW → ACCEPTED → PARTIAL → FILLED, and
 *   CANCELLED / REJECTED, with every other transition refused. PARTIAL means
 *   some but not all of the quantity has filled: it keeps working, may fill
 *   again (PARTIAL → PARTIAL / FILLED), and a cancel or the kill switch keeps
 *   what already filled. `paperOms.test.ts` drives every (from, to) pair of the
 *   six states and requires the observed transitions to equal the table;
 * - per order, the filled quantity, the remaining quantity and the
 *   quantity-weighted average fill price (null before the first fill, never 0);
 * - a kill switch, checked before every order is accepted, that cancels every
 *   working order and refuses new ones until the OMS is discarded;
 * - pre-trade risk checks, supplied by the caller as a function, which can
 *   only refuse an order (a check cannot create, resize or reprice one);
 * - an append-only audit log of every submission, transition and fill.
 *
 * No broker. This module imports nothing that can reach a network, and
 * `paperOms.test.ts` scans it for that. Clock-free: every event carries the
 * instant the caller hands in, so a replay is deterministic.
 *
 * The fill price is the caller's, stated per fill. The backtester supplies it
 * from `LEVEL_TOUCH` (an entry at the trigger close, an exit at the level
 * touched, the rule `research/setupOutcome.ts` grades by) or from Phase 5's
 * next-bar model in `fillModel.ts`; this module prices nothing itself.
 */

export const PAPER_OMS_VERSION = 'paper-oms/2';

export type OrderState = 'NEW' | 'ACCEPTED' | 'PARTIAL' | 'FILLED' | 'CANCELLED' | 'REJECTED';
export type OrderSide = 'BUY' | 'SELL';
export type OrderKind = 'MARKET' | 'STOP' | 'LIMIT';

export const TERMINAL_ORDER_STATES: readonly OrderState[] = ['FILLED', 'CANCELLED', 'REJECTED'];

/** Every legal transition. Anything not listed is refused. */
export const ORDER_TRANSITIONS: Readonly<Record<OrderState, readonly OrderState[]>> = Object.freeze({
  NEW: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: ['PARTIAL', 'FILLED', 'CANCELLED'],
  PARTIAL: ['PARTIAL', 'FILLED', 'CANCELLED'],
  FILLED: [],
  CANCELLED: [],
  REJECTED: [],
});

export interface OrderRequest {
  /** Caller-chosen, unique within the OMS. */
  clientId: string;
  symbol: string;
  side: OrderSide;
  kind: OrderKind;
  qty: number;
  /** Trigger or limit price; null for MARKET. */
  price: number | null;
  /** What the order is for, e.g. an idea id. */
  tag: string;
}

export interface Order extends OrderRequest {
  state: OrderState;
  filledQty: number;
  /** qty − filledQty. Zero only once FILLED; a cancelled PARTIAL keeps its unfilled rest here. */
  remainingQty: number;
  /** Quantity-weighted mean of this order's fills; null before the first. */
  avgFillPrice: number | null;
  reason: string | null;
}

export type AuditEntry =
  | { seq: number; at: number; type: 'SUBMIT'; clientId: string; request: OrderRequest }
  | { seq: number; at: number; type: 'TRANSITION'; clientId: string; from: OrderState; to: OrderState; reason: string | null }
  | { seq: number; at: number; type: 'FILL'; clientId: string; qty: number; price: number }
  | { seq: number; at: number; type: 'KILL'; reason: string; cancelled: string[] };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** A pre-trade check: return reasons to refuse, or [] to allow. */
export type RiskCheck = (req: OrderRequest, at: number) => string[];

export type OmsResult = { ok: true; order: Order } | { ok: false; reasons: string[] };

export function requestRefusals(r: unknown): string[] {
  if (r === null || typeof r !== 'object') return ['order: not an object'];
  const o = r as Record<string, unknown>;
  const out: string[] = [];
  if (typeof o.clientId !== 'string' || o.clientId.length === 0) out.push('order.clientId: a non-empty string is required');
  if (typeof o.symbol !== 'string' || o.symbol.length === 0) out.push('order.symbol: a non-empty string is required');
  if (o.side !== 'BUY' && o.side !== 'SELL') out.push('order.side: BUY or SELL');
  if (o.kind !== 'MARKET' && o.kind !== 'STOP' && o.kind !== 'LIMIT') out.push('order.kind: MARKET, STOP or LIMIT');
  if (typeof o.qty !== 'number' || !Number.isInteger(o.qty) || o.qty <= 0) out.push('order.qty: a positive whole number is required');
  if (o.kind === 'MARKET') { if (o.price !== null) out.push('order.price: a MARKET order carries no price (null)'); }
  else if (typeof o.price !== 'number' || !Number.isFinite(o.price) || o.price <= 0) out.push('order.price: a finite positive price is required for STOP and LIMIT');
  if (typeof o.tag !== 'string') out.push('order.tag: a string is required');
  return out;
}

export class PaperOms {
  private readonly orders = new Map<string, Order>();
  private readonly log: AuditEntry[] = [];
  private killed: string | null = null;

  constructor(private readonly riskCheck: RiskCheck) {}

  private append(e: DistributiveOmit<AuditEntry, 'seq'>): void {
    this.log.push(Object.freeze({ ...e, seq: this.log.length }) as AuditEntry);
  }

  private move(o: Order, to: OrderState, at: number, reason: string | null): void {
    if (!ORDER_TRANSITIONS[o.state].includes(to)) throw new Error(`illegal order transition ${o.state} → ${to} for ${o.clientId}`);
    this.append({ at, type: 'TRANSITION', clientId: o.clientId, from: o.state, to, reason });
    o.state = to;
    o.reason = reason;
  }

  get isKilled(): boolean { return this.killed !== null; }

  /** Submit, then accept or reject. The kill switch is checked first, every time. */
  submit(req: OrderRequest, at: number): OmsResult {
    const bad = requestRefusals(req);
    if (!Number.isFinite(at)) bad.push('at: not a finite instant');
    if (bad.length > 0) return { ok: false, reasons: bad };
    if (this.orders.has(req.clientId)) return { ok: false, reasons: [`order ${req.clientId} already exists`] };
    const o: Order = { ...req, state: 'NEW', filledQty: 0, remainingQty: req.qty, avgFillPrice: null, reason: null };
    this.orders.set(o.clientId, o);
    this.append({ at, type: 'SUBMIT', clientId: o.clientId, request: { ...req } });
    if (this.killed !== null) {
      this.move(o, 'REJECTED', at, `KILL_SWITCH: ${this.killed}`);
      return { ok: true, order: { ...o } };
    }
    const reasons = this.riskCheck(req, at);
    if (reasons.length > 0) this.move(o, 'REJECTED', at, reasons.join('; '));
    else this.move(o, 'ACCEPTED', at, null);
    return { ok: true, order: { ...o } };
  }

  fill(clientId: string, qty: number, price: number, at: number): OmsResult {
    const o = this.orders.get(clientId);
    if (o === undefined) return { ok: false, reasons: [`no order ${clientId}`] };
    if (o.state !== 'ACCEPTED' && o.state !== 'PARTIAL') return { ok: false, reasons: [`order ${clientId} is ${o.state}; only a working order fills`] };
    if (!Number.isInteger(qty) || qty <= 0 || qty > o.qty - o.filledQty) return { ok: false, reasons: [`fill qty ${qty} is not within the ${o.qty - o.filledQty} remaining`] };
    if (!Number.isFinite(price) || price <= 0) return { ok: false, reasons: ['fill price must be finite and positive'] };
    o.avgFillPrice = o.avgFillPrice === null ? price : (o.avgFillPrice * o.filledQty + price * qty) / (o.filledQty + qty);
    o.filledQty += qty;
    o.remainingQty = o.qty - o.filledQty;
    this.append({ at, type: 'FILL', clientId, qty, price });
    this.move(o, o.filledQty === o.qty ? 'FILLED' : 'PARTIAL', at, null);
    return { ok: true, order: { ...o } };
  }

  cancel(clientId: string, at: number, reason: string): OmsResult {
    const o = this.orders.get(clientId);
    if (o === undefined) return { ok: false, reasons: [`no order ${clientId}`] };
    if (o.state !== 'ACCEPTED' && o.state !== 'PARTIAL') return { ok: false, reasons: [`order ${clientId} is ${o.state}; only a working order cancels`] };
    this.move(o, 'CANCELLED', at, reason);
    return { ok: true, order: { ...o } };
  }

  /** Cancel every working order and refuse all new ones. There is no un-kill. */
  kill(at: number, reason: string): string[] {
    const cancelled: string[] = [];
    if (this.killed === null) this.killed = reason;
    for (const o of this.orders.values()) {
      if (o.state === 'ACCEPTED' || o.state === 'PARTIAL') { this.move(o, 'CANCELLED', at, `KILL_SWITCH: ${reason}`); cancelled.push(o.clientId); }
    }
    this.append({ at, type: 'KILL', reason, cancelled });
    return cancelled;
  }

  order(clientId: string): Order | undefined {
    const o = this.orders.get(clientId);
    return o === undefined ? undefined : { ...o };
  }

  workingOrders(): Order[] {
    return [...this.orders.values()].filter((o) => o.state === 'ACCEPTED' || o.state === 'PARTIAL').map((o) => ({ ...o }));
  }

  /** A copy; entries are frozen and the log only grows. */
  audit(): readonly AuditEntry[] { return [...this.log]; }
}
