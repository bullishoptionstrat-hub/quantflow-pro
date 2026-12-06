/**
 * The publisher: turns a level into a `LevelEvent` at publication time. Every
 * field is required and checked; nothing is defaulted. A level with no side
 * (equal to its reference price) and a source whose rights forbid keeping
 * anything derived from it are refused by name.
 */
import {
  LEDGER_METHOD_VERSION, LEDGER_PARAMS, LEVEL_TYPES, LevelEvent, LevelType, eventIdOf,
} from './types';

export interface LevelInput {
  symbol: string;
  levelType: LevelType;
  price: number;
  refPrice: number;
  tickSize: number;
  knownAt: number;
  source: string;
  rightsClass: 'PERMITTED' | 'UNVERIFIED' | 'PROHIBITED';
}

const SYMBOL = /^[A-Z0-9.]{1,10}$/;
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function levelInputRefusals(i: LevelInput): string[] {
  const r: string[] = [];
  if (typeof i.symbol !== 'string' || !SYMBOL.test(i.symbol)) r.push('symbol: a symbol is required');
  if (!(LEVEL_TYPES as readonly string[]).includes(i.levelType)) r.push(`levelType: must be one of ${LEVEL_TYPES.join(', ')}`);
  if (!fin(i.price) || !(i.price > 0)) r.push('price: must be a positive finite number');
  if (!fin(i.refPrice) || !(i.refPrice > 0)) r.push('refPrice: must be a positive finite number');
  if (!fin(i.tickSize) || !(i.tickSize > 0)) r.push('tickSize: must be a positive finite number');
  // Epoch milliseconds between 2000 and 2100: a units check, as at the ingestion seam.
  if (!fin(i.knownAt) || i.knownAt < 946_684_800_000 || i.knownAt > 4_102_444_800_000) r.push('knownAt: must be epoch milliseconds');
  if (typeof i.source !== 'string' || i.source.trim() === '') r.push('source: must name the feed');
  if (i.rightsClass === 'PROHIBITED') r.push('rightsClass: PROHIBITED — nothing derived from this source may be kept');
  else if (i.rightsClass !== 'PERMITTED' && i.rightsClass !== 'UNVERIFIED') r.push('rightsClass: must be PERMITTED or UNVERIFIED');
  if (fin(i.price) && fin(i.refPrice) && i.price === i.refPrice) r.push('AT_REFERENCE: a level equal to its reference price has no side');
  return r;
}

export type PublishResult = { status: 'OK'; event: LevelEvent } | { status: 'REFUSED'; reasons: string[] };

export function buildLevelEvent(i: LevelInput): PublishResult {
  const reasons = levelInputRefusals(i);
  if (reasons.length > 0) return { status: 'REFUSED', reasons };
  const body: Omit<LevelEvent, 'id'> = {
    symbol: i.symbol,
    levelType: i.levelType,
    price: i.price,
    side: i.price > i.refPrice ? 'RESISTANCE' : 'SUPPORT',
    refPrice: i.refPrice,
    tickSize: i.tickSize,
    knownAt: i.knownAt,
    windowMinutes: LEDGER_PARAMS.windowMinutes,
    methodVersion: LEDGER_METHOD_VERSION,
    source: i.source,
    rightsClass: i.rightsClass as 'PERMITTED' | 'UNVERIFIED',
  };
  return { status: 'OK', event: { id: eventIdOf(body), ...body } };
}
