/**
 * The in-memory ledger store: the reference implementation. `supabaseStore.ts`
 * is held to the same answers by `test-pg/ledgerStore.pg.test.ts`. Lost on
 * restart, and `/api/ledger` says so.
 */
import { LedgerStore, LevelEvent, LevelOutcome } from './types';

export class InMemoryLedgerStore implements LedgerStore {
  readonly kind = 'memory' as const;
  private events = new Map<string, LevelEvent>();
  private outcomes = new Map<string, LevelOutcome>();

  async publish(e: LevelEvent): Promise<'inserted' | 'duplicate'> {
    if (this.events.has(e.id)) return 'duplicate';
    this.events.set(e.id, Object.freeze({ ...e }));
    return 'inserted';
  }

  async listUngraded(sinceMs: number, limit: number): Promise<LevelEvent[]> {
    return [...this.events.values()]
      .filter((e) => e.knownAt >= sinceMs && !this.outcomes.has(e.id))
      .sort((a, b) => a.knownAt - b.knownAt || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  }

  async writeOutcome(o: LevelOutcome): Promise<'inserted' | 'duplicate'> {
    if (!this.events.has(o.eventId)) throw new Error(`level_outcomes: no level event ${o.eventId}`);
    if (this.outcomes.has(o.eventId)) return 'duplicate';
    assertOutcomeShape(o);
    this.outcomes.set(o.eventId, Object.freeze({ ...o }));
    return 'inserted';
  }

  async listEvents(): Promise<LevelEvent[]> {
    return [...this.events.values()].sort((a, b) => a.knownAt - b.knownAt || (a.id < b.id ? -1 : 1));
  }

  async listOutcomes(): Promise<LevelOutcome[]> {
    return [...this.outcomes.values()].sort((a, b) => a.windowStart - b.windowStart || (a.eventId < b.eventId ? -1 : 1));
  }
}

/** The CHECK constraints of `level_outcomes`, restated so the memory store refuses what Postgres refuses. */
export function assertOutcomeShape(o: LevelOutcome): void {
  const bad = (why: string) => { throw new Error(`level_outcomes: ${why}`); };
  if (!['HELD', 'BROKE', 'UNTESTED', 'GAP'].includes(o.label)) bad(`unknown label ${o.label}`);
  if (o.label === 'BROKE' && o.breakAt === null) bad('BROKE needs a break time');
  if (o.label !== 'BROKE' && o.breakAt !== null) bad('only BROKE carries a break time');
  if (o.label === 'HELD' && o.touchAt === null) bad('HELD needs a touch time');
  if (o.label === 'UNTESTED' && o.touchAt !== null) bad('UNTESTED carries no touch time');
  if (o.label === 'GAP' && (o.reason === null || o.reason.trim() === '')) bad('a GAP states its reason');
  if (!(o.windowEnd > o.windowStart)) bad('the window must end after it starts');
  if (o.barsSeen + o.missingMinutes !== o.barsExpected) bad('bars seen plus missing must equal bars expected');
}
