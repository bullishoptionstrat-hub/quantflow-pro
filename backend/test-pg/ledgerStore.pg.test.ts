/**
 * The Level Ledger's durable store against a real PostgreSQL + PostgREST, beside
 * the in-memory reference: the same writes give the same answers, and the
 * database refuses what the ledger promises it refuses (a second grade, an
 * edit, a delete, a gap with no reason, an anonymous read).
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { startStack, type Stack } from '../tools/pgstack/stack';
import { SupabaseLedgerStore } from '../src/ledger/supabaseStore';
import { InMemoryLedgerStore } from '../src/ledger/memoryStore';
import { buildLevelEvent, gradeLevel, ledgerReport, type LedgerStore, type LevelEvent, type LevelOutcome } from '../src/ledger';
import type { Bar } from '../src/market/bar';

let stack: Stack;
let db: SupabaseClient;
let anon: SupabaseClient;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };

before(async () => {
  stack = await startStack();
  db = createClient(stack.url, stack.serviceKey, opts);
  anon = createClient(stack.url, stack.anonKey, opts);
});
after(async () => { await stack?.stop(); });
beforeEach(() => { stack.psql('truncate public.level_outcomes, public.level_events cascade;'); });

const MIN = 60_000;
const T = Date.parse('2026-01-06T15:00:00.000Z');

function ev(i: number, over: Record<string, unknown> = {}): LevelEvent {
  const r = buildLevelEvent({ symbol: 'SPY', levelType: 'CALL_WALL', price: 600 + i * 0.01, refPrice: 598, tickSize: 0.01, knownAt: T + i * MIN, source: 'cboe_options', rightsClass: 'UNVERIFIED', ...over } as any);
  assert.equal(r.status, 'OK');
  return (r as { event: LevelEvent }).event;
}
const flat = (from: number, n: number): Bar[] => Array.from({ length: n }, (_, i) => ({
  symbol: 'SPY', tf: '1m', tOpen: from + i * MIN, closedAt: from + (i + 1) * MIN, o: 598, h: 598.5, l: 597.5, c: 598, v: 1, source: 'TEST',
} as Bar));

async function both(fn: (s: LedgerStore) => Promise<unknown>): Promise<[unknown, unknown]> {
  return [await fn(new InMemoryLedgerStore()), await fn(new SupabaseLedgerStore(db))];
}

test('the same writes give the same events, outcomes and report in both stores', async () => {
  const [mem, pg] = await both(async (s) => {
    const events = Array.from({ length: 35 }, (_, i) => ev(i));
    for (const e of events) assert.equal(await s.publish(e), 'inserted');
    assert.equal(await s.publish(events[0]!), 'duplicate');
    for (const e of events.slice(0, 31)) {
      const o = gradeLevel(e, flat(e.knownAt, 60), e.knownAt + 60 * MIN, 'TEST', e.knownAt + 61 * MIN) as LevelOutcome;
      assert.equal(await s.writeOutcome(o), 'inserted');
    }
    return {
      events: await s.listEvents(),
      outcomes: await s.listOutcomes(),
      ungraded: (await s.listUngraded(T, 10)).map((e) => e.id),
      report: ledgerReport(await s.listEvents(), await s.listOutcomes()),
    };
  });
  assert.deepEqual(pg, mem);
});

test('a second grade is a duplicate and the first stands; an edit or a delete is refused by the trigger', async () => {
  const s = new SupabaseLedgerStore(db);
  const e = ev(0);
  await s.publish(e);
  const o = gradeLevel(e, flat(T, 60), T + 60 * MIN, 'TEST', T + 61 * MIN) as LevelOutcome;
  assert.equal(await s.writeOutcome(o), 'inserted');
  assert.equal(await s.writeOutcome({ ...o, label: 'HELD', touchAt: T + MIN }), 'duplicate');
  assert.equal((await s.listOutcomes())[0]!.label, 'UNTESTED');
  assert.throws(() => stack.psql("update public.level_outcomes set label = 'HELD'"), /write-once/);
  assert.throws(() => stack.psql('delete from public.level_outcomes'), /write-once/);
  assert.throws(() => stack.psql('update public.level_events set price = 1'), /write-once/);
  assert.throws(() => stack.psql('delete from public.level_events'), /write-once/);
});

test('the database refuses an outcome the memory store refuses', async () => {
  const s = new SupabaseLedgerStore(db);
  const e = ev(0);
  await s.publish(e);
  const o = gradeLevel(e, flat(T, 60), T + 60 * MIN, 'TEST', T + 61 * MIN) as LevelOutcome;
  await assert.rejects(s.writeOutcome({ ...o, label: 'GAP', reason: null }));
  await assert.rejects(s.writeOutcome({ ...o, label: 'BROKE', breakAt: null }));
  await assert.rejects(s.writeOutcome({ ...o, missingMinutes: 3 }));
  await assert.rejects(s.writeOutcome({ ...o, eventId: 'f'.repeat(64) }));
  await assert.rejects(s.publish({ ...ev(1), side: 'SUPPORT' }), 'a side that contradicts the prices');
});

test('anon reads nothing and writes nothing: default-deny RLS', async () => {
  await new SupabaseLedgerStore(db).publish(ev(0));
  const { data } = await anon.from('level_events').select('*');
  assert.deepEqual(data ?? [], []);
  const ins = await anon.from('level_events').insert({ id: 'x' });
  assert.ok(ins.error, 'anon insert must be refused');
});

test('listUngraded finds pending levels behind more graded ones than one id list can carry', async () => {
  const s = new SupabaseLedgerStore(db);
  const events = Array.from({ length: 600 }, (_, i) => ev(i, { price: 700 + i * 0.01 }));
  for (const e of events) await s.publish(e);
  for (const e of events.slice(0, 590)) {
    await s.writeOutcome({ eventId: e.id, label: 'UNTESTED', touchAt: null, breakAt: null, windowStart: e.knownAt, windowEnd: e.knownAt + 60 * MIN,
      barsExpected: 60, barsSeen: 60, missingMinutes: 0, reason: null, barSource: 'TEST', methodVersion: e.methodVersion, gradedAt: e.knownAt });
  }
  assert.deepEqual((await s.listUngraded(T, 50)).map((e) => e.id), events.slice(590).map((e) => e.id));
});
