/**
 * The durable ledger store (`supabase/migrations/20261206120000_level_ledger.sql`).
 * Mirrors `memoryStore.ts`; `test-pg/ledgerStore.pg.test.ts` holds the two to
 * the same answers. PostgREST sends `numeric` as a string and `timestamptz` as
 * ISO text, so every read converts, and an unreadable value throws rather than
 * becoming a zero.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { inListChunks } from '../persistence/supabaseStore';
import { LedgerStore, LevelEvent, LevelOutcome } from './types';

export const T_LEVEL_EVENTS = 'level_events';
export const T_LEVEL_OUTCOMES = 'level_outcomes';
const PAGE = 1000;

const num = (v: unknown, field: string): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`ledger store: ${field} is not a number (${String(v)})`);
  return n;
};
const ms = (v: unknown, field: string): number => {
  const n = typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`ledger store: ${field} is not a timestamp (${String(v)})`);
  return n;
};
const msOrNull = (v: unknown, field: string): number | null => (v === null ? null : ms(v, field));
const iso = (t: number) => new Date(t).toISOString();

function eventRow(e: LevelEvent) {
  return {
    id: e.id, symbol: e.symbol, level_type: e.levelType, price: e.price, side: e.side, ref_price: e.refPrice,
    tick_size: e.tickSize, known_at: iso(e.knownAt), window_minutes: e.windowMinutes,
    method_version: e.methodVersion, source: e.source, rights_class: e.rightsClass,
  };
}
function eventOf(d: Record<string, unknown>): LevelEvent {
  return {
    id: String(d.id), symbol: String(d.symbol), levelType: d.level_type as LevelEvent['levelType'],
    price: num(d.price, 'price'), side: d.side as LevelEvent['side'], refPrice: num(d.ref_price, 'ref_price'),
    tickSize: num(d.tick_size, 'tick_size'), knownAt: ms(d.known_at, 'known_at'), windowMinutes: num(d.window_minutes, 'window_minutes'),
    methodVersion: String(d.method_version), source: String(d.source), rightsClass: d.rights_class as LevelEvent['rightsClass'],
  };
}
function outcomeRow(o: LevelOutcome) {
  return {
    event_id: o.eventId, label: o.label, touch_at: o.touchAt === null ? null : iso(o.touchAt),
    break_at: o.breakAt === null ? null : iso(o.breakAt), window_start: iso(o.windowStart), window_end: iso(o.windowEnd),
    bars_expected: o.barsExpected, bars_seen: o.barsSeen, missing_minutes: o.missingMinutes, reason: o.reason,
    bar_source: o.barSource, method_version: o.methodVersion, graded_at: iso(o.gradedAt),
  };
}
function outcomeOf(d: Record<string, unknown>): LevelOutcome {
  return {
    eventId: String(d.event_id), label: d.label as LevelOutcome['label'],
    touchAt: msOrNull(d.touch_at, 'touch_at'), breakAt: msOrNull(d.break_at, 'break_at'),
    windowStart: ms(d.window_start, 'window_start'), windowEnd: ms(d.window_end, 'window_end'),
    barsExpected: num(d.bars_expected, 'bars_expected'), barsSeen: num(d.bars_seen, 'bars_seen'),
    missingMinutes: num(d.missing_minutes, 'missing_minutes'), reason: d.reason === null ? null : String(d.reason),
    barSource: String(d.bar_source), methodVersion: String(d.method_version), gradedAt: ms(d.graded_at, 'graded_at'),
  };
}

export class SupabaseLedgerStore implements LedgerStore {
  readonly kind = 'supabase' as const;
  constructor(private readonly db: SupabaseClient) {}

  async publish(e: LevelEvent): Promise<'inserted' | 'duplicate'> {
    const { error } = await this.db.from(T_LEVEL_EVENTS).insert(eventRow(e));
    if (error?.code === '23505') return 'duplicate';
    if (error) throw new Error(`level_events insert: ${error.message}`);
    return 'inserted';
  }

  async writeOutcome(o: LevelOutcome): Promise<'inserted' | 'duplicate'> {
    const { error } = await this.db.from(T_LEVEL_OUTCOMES).insert(outcomeRow(o));
    if (error?.code === '23505') return 'duplicate';
    if (error) throw new Error(`level_outcomes insert: ${error.message}`);
    return 'inserted';
  }

  async listUngraded(sinceMs: number, limit: number): Promise<LevelEvent[]> {
    const out: LevelEvent[] = [];
    for (let from = 0; out.length < limit; from += PAGE) {
      const { data, error } = await this.db.from(T_LEVEL_EVENTS).select('*')
        .gte('known_at', iso(sinceMs)).order('known_at', { ascending: true }).order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`level_events select: ${error.message}`);
      const page = (data ?? []).map(eventOf);
      if (page.length === 0) break;
      const graded = new Set<string>();
      for (const chunk of inListChunks(page.map((e) => e.id))) {
        const r = await this.db.from(T_LEVEL_OUTCOMES).select('event_id').in('event_id', chunk);
        if (r.error) throw new Error(`level_outcomes select: ${r.error.message}`);
        for (const x of r.data ?? []) graded.add(String((x as { event_id: unknown }).event_id));
      }
      for (const e of page) if (!graded.has(e.id) && out.length < limit) out.push(e);
      if (page.length < PAGE) break;
    }
    return out;
  }

  async listEvents(): Promise<LevelEvent[]> {
    return (await this.all(T_LEVEL_EVENTS, 'known_at', 'id')).map(eventOf);
  }

  async listOutcomes(): Promise<LevelOutcome[]> {
    return (await this.all(T_LEVEL_OUTCOMES, 'window_start', 'event_id')).map(outcomeOf);
  }

  private async all(table: string, order: string, tie: string): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.db.from(table).select('*')
        .order(order, { ascending: true }).order(tie, { ascending: true }).range(from, from + PAGE - 1);
      if (error) throw new Error(`${table} select: ${error.message}`);
      rows.push(...((data ?? []) as Record<string, unknown>[]));
      if ((data ?? []).length < PAGE) return rows;
    }
  }
}
