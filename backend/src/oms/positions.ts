/**
 * POSITION LEDGER — position, P&L and R accounting over paper fills.
 * `positions/1`.
 *
 * Fills come in signed (BUY +, SELL −). A fill that adds to a position moves
 * the average price; one that reduces it realizes `(exit − avg) × qty ×
 * pointValue` for the closed units (sign by direction). A fill that crosses
 * through flat closes the old side and opens the remainder at the fill price.
 *
 * Fees are recorded per fill and are null until stated: an unknown fee is not
 * a zero fee, so `realizedNet` is null whenever any fee is unknown, while
 * `realizedGross` is always known. R is realized net divided by the stated
 * initial risk in dollars, and is null without a positive risk or a net figure.
 */
export const POSITIONS_VERSION = 'positions/1';

export interface LedgerFill { symbol: string; side: 'BUY' | 'SELL'; qty: number; price: number; at: number; fee: number | null }

export interface Position { symbol: string; qty: number; avgPrice: number | null }

export interface LedgerSummary {
  positions: Position[];
  realizedGross: number;
  fees: number | null;
  realizedNet: number | null;
  rMultiple: number | null;
}

export function fillRefusals(f: LedgerFill): string[] {
  const out: string[] = [];
  if (!(typeof f.symbol === 'string' && f.symbol.length > 0)) out.push('symbol required');
  if (f.side !== 'BUY' && f.side !== 'SELL') out.push('side: BUY or SELL');
  if (!Number.isInteger(f.qty) || f.qty <= 0) out.push('qty: positive whole number');
  if (!Number.isFinite(f.price) || f.price <= 0) out.push('price: finite positive');
  if (!Number.isFinite(f.at)) out.push('at: finite instant');
  if (f.fee !== null && !(Number.isFinite(f.fee) && f.fee >= 0)) out.push('fee: finite non-negative or null');
  return out;
}

export class PositionLedger {
  private readonly pos = new Map<string, { qty: number; avg: number }>();
  private gross = 0;
  private fees: number | null = 0;
  private lastAt = -Infinity;

  constructor(private readonly pointValue: number) {
    if (!(Number.isFinite(pointValue) && pointValue > 0)) throw new Error('pointValue: finite positive required');
  }

  apply(f: LedgerFill): string[] {
    const bad = fillRefusals(f);
    if (bad.length === 0 && f.at < this.lastAt) bad.push('fills must arrive in time order');
    if (bad.length > 0) return bad;
    this.lastAt = f.at;
    const signed = f.side === 'BUY' ? f.qty : -f.qty;
    const cur = this.pos.get(f.symbol) ?? { qty: 0, avg: 0 };
    if (cur.qty === 0 || Math.sign(cur.qty) === Math.sign(signed)) {
      const q = cur.qty + signed;
      cur.avg = (cur.avg * Math.abs(cur.qty) + f.price * f.qty) / Math.abs(q);
      cur.qty = q;
    } else {
      const closing = Math.min(Math.abs(cur.qty), f.qty);
      this.gross += (f.price - cur.avg) * closing * Math.sign(cur.qty) * this.pointValue;
      const q = cur.qty + signed;
      if (q === 0) cur.avg = 0;
      else if (Math.sign(q) !== Math.sign(cur.qty)) cur.avg = f.price;
      cur.qty = q;
    }
    this.pos.set(f.symbol, cur);
    this.fees = this.fees === null || f.fee === null ? null : this.fees + f.fee;
    return [];
  }

  summary(initialRiskDollars: number | null): LedgerSummary {
    const net = this.fees === null ? null : this.gross - this.fees;
    const r = net !== null && initialRiskDollars !== null && Number.isFinite(initialRiskDollars) && initialRiskDollars > 0 ? net / initialRiskDollars : null;
    const positions = [...this.pos.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([symbol, p]) => ({ symbol, qty: p.qty, avgPrice: p.qty === 0 ? null : p.avg }));
    return { positions, realizedGross: this.gross, fees: this.fees, realizedNet: net, rMultiple: r };
  }
}
