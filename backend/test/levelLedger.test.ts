/**
 * The Level Ledger (L-001): the hypothesis is pinned, the publisher refuses
 * what it cannot record honestly, the grader reads only bars after `knownAt`
 * and records gaps instead of grading them, and no rate appears below n = 30.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Bar } from '../src/market/bar';
import {
  LEDGER_METHOD_VERSION, LEDGER_PARAMS, buildLevelEvent, gradeLevel, ledgerReport, LevelGrader, killzoneOf, progressText,
  initLedgerStore, __resetLedgerForTests, type LevelEvent, type LevelOutcome, type BarSource,
} from '../src/ledger';
import { InMemoryLedgerStore } from '../src/ledger/memoryStore';
import { T_LEVEL_EVENTS, T_LEVEL_OUTCOMES } from '../src/ledger/supabaseStore';
import { wilsonInterval } from '../src/research/walkForward';
import ledgerRouter from '../src/routes/ledger';

const ROOT = join(__dirname, '..', '..');
const L001 = join(ROOT, 'research', 'hypotheses', 'L-001-level-ledger.md');
const MIGRATION = join(ROOT, 'supabase', 'migrations', '20261206120000_level_ledger.sql');
const MIN = 60_000;
/** 2026-01-06 (a Tuesday) 10:00 ET. */
const T = Date.parse('2026-01-06T15:00:00.000Z');

function input(over: Record<string, unknown> = {}) {
  return { symbol: 'SPY', levelType: 'CALL_WALL', price: 600, refPrice: 598, tickSize: 0.01, knownAt: T, source: 'cboe_options', rightsClass: 'UNVERIFIED', ...over } as any;
}
function ev(over: Record<string, unknown> = {}): LevelEvent {
  const r = buildLevelEvent(input(over));
  assert.equal(r.status, 'OK', JSON.stringify(r));
  return (r as { event: LevelEvent }).event;
}
/** One flat bar per minute from `from` for `n` minutes, below the level unless overridden. */
function bars(from: number, n: number, at: (i: number, t: number) => Partial<Bar> = () => ({})): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const t = from + i * MIN;
    return { symbol: 'SPY', tf: '1m', tOpen: t, closedAt: t + MIN, o: 598, h: 598.5, l: 597.5, c: 598, v: 1000, source: 'TEST', ...at(i, t) } as Bar;
  });
}
const END = T + 60 * MIN;

// ── The hypothesis ──────────────────────────────────────────────────────────

test('L-001 is pinned, registered, and states every parameter the code uses', () => {
  assert.equal(createHash('sha256').update(readFileSync(L001)).digest('hex'),
    '0f16793e454d9932826f75b05eb91f00574685988faab7890337c615d63f3ecf',
    'L-001 changed. Before any outcome is viewed, update this pin in the same diff; after, register L-002 instead.');
  const doc = readFileSync(L001, 'utf8');
  for (const [k, v] of Object.entries(LEDGER_PARAMS)) assert.ok(doc.includes(`${k}: ${v}`), `L-001 does not state ${k}: ${v}`);
  const ledger = readFileSync(join(ROOT, 'research', 'SEARCH_LEDGER.csv'), 'utf8');
  assert.ok(ledger.split('\n').some((l) => l.startsWith('L-001,v1,')), 'L-001 v1 has a search-ledger row');
  assert.match(LEDGER_METHOD_VERSION, /^level-ledger-rules\/1:[0-9a-f]{16}$/);
});

// ── The publisher ───────────────────────────────────────────────────────────

test('a level is recorded with its side, method and a content-hash id; the same content is the same id', () => {
  const a = ev(), b = ev();
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{64}$/);
  assert.equal(a.side, 'RESISTANCE');
  assert.equal(ev({ price: 590 }).side, 'SUPPORT');
  assert.equal(a.windowMinutes, LEDGER_PARAMS.windowMinutes);
  assert.equal(a.methodVersion, LEDGER_METHOD_VERSION);
  assert.notEqual(ev({ knownAt: T + MIN }).id, a.id);
  assert.notEqual(ev({ source: 'USER_IMPORT' }).id, a.id);
});

test('the publisher refuses by name what it cannot record honestly; nothing is defaulted', () => {
  const refused = (over: Record<string, unknown>, match: RegExp) => {
    const r = buildLevelEvent(input(over));
    assert.equal(r.status, 'REFUSED', JSON.stringify(over));
    assert.ok((r as { reasons: string[] }).reasons.some((x) => match.test(x)), `${JSON.stringify(over)}: ${JSON.stringify(r)}`);
  };
  refused({ rightsClass: 'PROHIBITED' }, /^rightsClass: PROHIBITED/);
  refused({ price: 598 }, /^AT_REFERENCE/);
  refused({ price: 0 }, /^price/);
  refused({ refPrice: Number.NaN }, /^refPrice/);
  refused({ tickSize: undefined }, /^tickSize/);
  refused({ knownAt: Math.floor(T / 1000) }, /^knownAt/);
  refused({ source: ' ' }, /^source/);
  refused({ levelType: 'GAMMA_FLIP' }, /^levelType/);
  refused({ symbol: 'spy' }, /^symbol/);
});

// ── The grader ──────────────────────────────────────────────────────────────

test('nothing is graded before the data reaches the window end', () => {
  const e = ev();
  assert.equal(gradeLevel(e, bars(T, 59), END - MIN, 'TEST', END), 'PENDING');
  assert.notEqual(gradeLevel(e, bars(T, 60), END, 'TEST', END), 'PENDING');
});

test('HELD, BROKE and UNTESTED follow L-001 exactly', () => {
  const e = ev(); // RESISTANCE at 600, tick 0.01: touch at h >= 599.98, break at c >= 600.10
  const untested = gradeLevel(e, bars(T, 60), END, 'TEST', END) as LevelOutcome;
  assert.equal(untested.label, 'UNTESTED');
  assert.equal(untested.touchAt, null);
  assert.equal(untested.barsExpected, 60);
  assert.equal(untested.barsSeen, 60);

  const held = gradeLevel(e, bars(T, 60, (i) => (i === 10 ? { h: 599.98 } : i === 20 ? { h: 600.5, c: 600.09 } : {})), END, 'TEST', END) as LevelOutcome;
  assert.equal(held.label, 'HELD');
  assert.equal(held.touchAt, T + 11 * MIN);
  assert.equal(held.breakAt, null);

  const nearly = gradeLevel(e, bars(T, 60, (i) => (i === 10 ? { h: 599.97 } : {})), END, 'TEST', END) as LevelOutcome;
  assert.equal(nearly.label, 'UNTESTED', 'a high two ticks and a fraction short is not a touch');

  const broke = gradeLevel(e, bars(T, 60, (i) => (i === 30 ? { h: 600.3, c: 600.1 } : {})), END, 'TEST', END) as LevelOutcome;
  assert.equal(broke.label, 'BROKE');
  assert.equal(broke.breakAt, T + 31 * MIN);
  assert.equal(broke.touchAt, T + 31 * MIN);

  const support = ev({ price: 597 }); // SUPPORT: touch at l <= 597.02, break at c <= 596.90
  const sb = gradeLevel(support, bars(T, 60, (i) => (i === 5 ? { l: 596.5, c: 596.9 } : {})), END, 'TEST', END) as LevelOutcome;
  assert.equal(sb.label, 'BROKE');
  const sh = gradeLevel(support, bars(T, 60, (i) => (i === 5 ? { l: 597.02 } : {})), END, 'TEST', END) as LevelOutcome;
  assert.equal(sh.label, 'HELD');
});

test('a bar that opened before knownAt is never read, nor one past the window', () => {
  const e = ev({ knownAt: T + 30_000 }); // half a minute in: the 10:00 bar opened before it
  const early = bars(T, 61, (i) => (i === 0 ? { h: 601, c: 600.5 } : i === 60 ? { h: 601, c: 600.5 } : {}));
  const o = gradeLevel(e, early, e.knownAt + 60 * MIN + MIN, 'TEST', 0) as LevelOutcome;
  assert.equal(o.barsExpected, 59, 'the window holds 59 whole minutes after a mid-minute knownAt');
  assert.notEqual(o.label, 'BROKE', 'the breaking bar opened before the level was knowable, or after the window');
  assert.equal(o.label, 'UNTESTED');
});

test('a missing minute is a recorded gap, never a grade — unless a break came first', () => {
  const e = ev();
  const holed = bars(T, 60).filter((_, i) => i !== 40);
  const gap = gradeLevel(e, holed, END, 'TEST', END) as LevelOutcome;
  assert.equal(gap.label, 'GAP');
  assert.equal(gap.missingMinutes, 1);
  assert.equal(gap.barsSeen, 59);
  assert.match(gap.reason!, /1 of 60 expected minutes have no bar from TEST/);

  const breakFirst = bars(T, 60, (i) => (i === 10 ? { h: 601, c: 600.2 } : {})).filter((_, i) => i !== 40);
  assert.equal((gradeLevel(e, breakFirst, END, 'TEST', END) as LevelOutcome).label, 'BROKE');

  const breakAfterGap = bars(T, 60, (i) => (i === 50 ? { h: 601, c: 600.2 } : {})).filter((_, i) => i !== 40);
  const late = gradeLevel(e, breakAfterGap, END, 'TEST', END) as LevelOutcome;
  assert.equal(late.label, 'GAP', 'a break after an unseen minute cannot be told from one inside it');
  assert.equal(late.breakAt, null);

  const touchThenGap = bars(T, 60, (i) => (i === 5 ? { h: 600 } : {})).filter((_, i) => i !== 40);
  const t = gradeLevel(e, touchThenGap, END, 'TEST', END) as LevelOutcome;
  assert.equal(t.label, 'GAP');
  assert.equal(t.touchAt, T + 6 * MIN);

  const nothing = gradeLevel(e, [], END, 'TEST', END) as LevelOutcome;
  assert.equal(nothing.label, 'GAP');
  assert.equal(nothing.missingMinutes, 60);
});

test('the calendar bounds the window: half days, weekends and dates it cannot answer for', () => {
  const halfDay = Date.parse('2026-11-27T17:30:00.000Z'); // 12:30 ET on the day after Thanksgiving, closes 13:00
  const h = gradeLevel(ev({ knownAt: halfDay }), [], halfDay + 60 * MIN, 'TEST', 0) as LevelOutcome;
  assert.equal(h.barsExpected, 30);
  const sat = Date.parse('2026-01-10T15:00:00.000Z');
  const w = gradeLevel(ev({ knownAt: sat }), [], sat + 60 * MIN, 'TEST', 0) as LevelOutcome;
  assert.equal(w.label, 'GAP');
  assert.match(w.reason!, /no regular-session minute/);
  const far = Date.parse('2028-03-07T15:00:00.000Z');
  const u = gradeLevel(ev({ knownAt: far }), [], far + 60 * MIN, 'TEST', 0) as LevelOutcome;
  assert.equal(u.label, 'GAP');
  assert.match(u.reason!, /calendar cannot answer/);
});

test('the grader writes each due level once, and counts pending and unreadable ones', async () => {
  const store = new InMemoryLedgerStore();
  const due = ev(), later = ev({ knownAt: T + 120 * MIN }), noData = ev({ symbol: 'QQQ' });
  for (const e of [due, later, noData]) await store.publish(e);
  const source: BarSource = { name: 'TEST', read: (s) => (s === 'SPY' ? { bars: bars(T, 200), asOf: T + 100 * MIN } : null) };
  const g = new LevelGrader(store, source, 24 * 60 * MIN);
  const r = await g.tick(T + 100 * MIN);
  assert.deepEqual(r, { examined: 3, graded: 1, pending: 1, unreadable: 1, writeFailures: 0 });
  const again = await g.tick(T + 100 * MIN);
  assert.equal(again!.graded, 0);
  assert.equal((await store.listOutcomes()).length, 1);
});

test('a tick that overlaps a running one does nothing, so no level is graded twice at different instants', async () => {
  const store = new InMemoryLedgerStore();
  await store.publish(ev());
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(store) as InMemoryLedgerStore;
  slow.listUngraded = async (a, b) => { await gate; return store.listUngraded(a, b); };
  const source: BarSource = { name: 'TEST', read: () => ({ bars: bars(T, 60), asOf: END }) };
  const g = new LevelGrader(slow, source, 24 * 60 * MIN);
  const first = g.tick(END);
  assert.equal(await g.tick(END), null);
  release();
  assert.equal((await first)!.graded, 1);
  assert.equal((await store.listOutcomes()).length, 1);
});

// ── The store ───────────────────────────────────────────────────────────────

test('the memory store is write-once and refuses what the migration refuses', async () => {
  const s = new InMemoryLedgerStore();
  const e = ev();
  assert.equal(await s.publish(e), 'inserted');
  assert.equal(await s.publish(e), 'duplicate');
  const o = gradeLevel(e, bars(T, 60), END, 'TEST', END) as LevelOutcome;
  assert.equal(await s.writeOutcome(o), 'inserted');
  assert.equal(await s.writeOutcome({ ...o, label: 'HELD', touchAt: T }), 'duplicate');
  assert.equal((await s.listOutcomes())[0]!.label, 'UNTESTED', 'the first grade stands');
  await assert.rejects(s.writeOutcome({ ...o, eventId: 'f'.repeat(64) }), /no level event/);
  const e2 = ev({ knownAt: T + MIN });
  await s.publish(e2);
  await assert.rejects(s.writeOutcome({ ...o, eventId: e2.id, label: 'GAP', reason: null }), /GAP states its reason/);
  await assert.rejects(s.writeOutcome({ ...o, eventId: e2.id, label: 'BROKE', breakAt: null }), /BROKE needs a break/);
  await assert.rejects(s.writeOutcome({ ...o, eventId: e2.id, missingMinutes: 3 }), /must equal bars expected/);
  assert.deepEqual((await s.listUngraded(0, 10)).map((x) => x.id), [e2.id]);
  assert.deepEqual(await s.listUngraded(T + 2 * MIN, 10), []);
});

// ── The report ──────────────────────────────────────────────────────────────

function graded(n: number, labelOf: (i: number) => LevelOutcome['label'], over: Record<string, unknown> = {}): { events: LevelEvent[]; outcomes: LevelOutcome[] } {
  const events: LevelEvent[] = [], outcomes: LevelOutcome[] = [];
  for (let i = 0; i < n; i++) {
    const e = ev({ price: 600 + i * 0.01, ...over });
    events.push(e);
    const label = labelOf(i);
    outcomes.push({
      eventId: e.id, label, touchAt: label === 'HELD' || label === 'BROKE' ? e.knownAt + MIN : null, breakAt: label === 'BROKE' ? e.knownAt + (i + 1) * MIN : null,
      windowStart: e.knownAt, windowEnd: e.knownAt + 60 * MIN, barsExpected: 60, barsSeen: label === 'GAP' ? 59 : 60, missingMinutes: label === 'GAP' ? 1 : 0,
      reason: label === 'GAP' ? 'one minute missing' : null, barSource: 'TEST', methodVersion: e.methodVersion, gradedAt: e.knownAt + 61 * MIN,
    });
  }
  return { events, outcomes };
}

test('no rate and no interval below n = 30; the row says how far it is', () => {
  const g = graded(40, (i) => (i < 12 ? (i % 3 === 0 ? 'BROKE' : 'HELD') : i < 30 ? 'UNTESTED' : 'GAP'));
  const r = ledgerReport(g.events, g.outcomes);
  assert.equal(r.rows.length, 1);
  const row = r.rows[0]!;
  assert.equal(row.n, 12);
  assert.equal(row.untested, 18);
  assert.equal(row.gaps, 10);
  assert.equal(row.holdRate, null);
  assert.equal(row.wilson95, null);
  assert.equal(row.suppressed, `INSUFFICIENT_SAMPLE: ${progressText(12)}`);
  assert.equal(progressText(12), 'n=12 of 30 — no rate yet');
  assert.equal(r.totals.gaps, 10);
});

test('at n = 30 the hold rate and its Wilson interval are published, and pending levels are counted, not rated', () => {
  const g = graded(30, (i) => (i < 21 ? 'HELD' : 'BROKE'));
  const pend = ev({ price: 650 });
  const r = ledgerReport([...g.events, pend], g.outcomes);
  const row = r.rows[0]!;
  assert.equal(row.n, 30);
  assert.equal(row.pending, 1);
  assert.equal(row.published, 31);
  assert.equal(row.holdRate, 21 / 30);
  assert.deepEqual(row.wilson95, wilsonInterval(21, 30));
  assert.equal(row.suppressed, null);
  const w = row.wilson95!;
  assert.ok(w.low < 0.7 && w.high > 0.7 && w.low > 0.5 && w.high < 0.85);
  const g29 = graded(29, (i) => (i < 21 ? 'HELD' : 'BROKE'));
  assert.equal(ledgerReport(g29.events, g29.outcomes).rows[0]!.holdRate, null);
});

test('rows split by killzone, symbol and method version; recent misses are newest first', () => {
  const am = graded(3, () => 'BROKE');
  const pm = graded(2, () => 'HELD', { knownAt: Date.parse('2026-01-06T19:00:00.000Z') });
  const qqq = graded(1, () => 'HELD', { symbol: 'QQQ' });
  const r = ledgerReport([...am.events, ...pm.events, ...qqq.events], [...am.outcomes, ...pm.outcomes, ...qqq.outcomes]);
  assert.deepEqual(r.rows.map((x) => `${x.symbol}:${x.killzone}`), ['QQQ:NY_AM', 'SPY:NY_AM', 'SPY:NY_PM']);
  assert.equal(killzoneOf(T), 'NY_AM');
  assert.equal(killzoneOf(Date.parse('2026-01-06T17:30:00.000Z')), 'NY_LUNCH');
  assert.equal(killzoneOf(Date.parse('2026-01-06T13:00:00.000Z')), 'OUTSIDE_RTH');
  assert.equal(killzoneOf(Date.parse('2026-01-06T14:30:00.000Z')), 'NY_AM', '09:30 ET opens NY_AM');
  assert.equal(killzoneOf(Date.parse('2026-01-06T14:29:00.000Z')), 'OUTSIDE_RTH');
  assert.equal(killzoneOf(Date.parse('2026-01-06T17:00:00.000Z')), 'NY_LUNCH', '12:00 ET opens NY_LUNCH');
  assert.equal(killzoneOf(Date.parse('2026-01-06T18:30:00.000Z')), 'NY_PM', '13:30 ET opens NY_PM');
  assert.equal(killzoneOf(Date.parse('2026-01-06T21:00:00.000Z')), 'OUTSIDE_RTH', '16:00 ET ends NY_PM');
  assert.deepEqual(r.recentMisses.map((m) => m.breakAt), [...r.recentMisses.map((m) => m.breakAt)].sort((a, b) => b - a));
  assert.equal(r.recentMisses.length, 3);
  const other = { ...am.events[0]!, id: 'a'.repeat(64), methodVersion: 'level-ledger-rules/0:x' };
  assert.equal(ledgerReport([...am.events, other], am.outcomes).rows.length, 2, 'two method versions are never pooled');
});

// ── The route ───────────────────────────────────────────────────────────────

test('GET /api/ledger publishes the report, the method, the store and that no bar source exists', async () => {
  __resetLedgerForTests();
  const store = initLedgerStore({});
  const g = graded(12, (i) => (i % 2 === 0 ? 'HELD' : 'BROKE'));
  for (const e of g.events) await store.publish(e);
  for (const o of g.outcomes) await store.writeOutcome(o);
  const app = express();
  app.use('/api/ledger', ledgerRouter);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ledger`);
    const body = await res.json() as any;
    assert.equal(res.status, 200);
    assert.equal(body.rows[0].n, 12);
    assert.equal(body.rows[0].holdRate, null);
    assert.equal(body.rows[0].suppressed, 'INSUFFICIENT_SAMPLE: n=12 of 30 — no rate yet');
    assert.equal(body.minSample, 30);
    assert.equal(body.method.methodVersion, LEDGER_METHOD_VERSION);
    assert.equal(body.method.hypothesis, 'research/hypotheses/L-001-level-ledger.md');
    assert.equal(body.grading.barSource, null);
    assert.match(body.grading.reason, /No intraday bar source/);
    assert.equal(body.store.kind, 'memory');
    assert.match(body.store.reason, /LOST on every restart/);
  } finally { server.close(); __resetLedgerForTests(); }
});

// ── The migration ───────────────────────────────────────────────────────────

test('the migration creates exactly the tables the store addresses, write-once, default-deny, search_path pinned', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  for (const t of [T_LEVEL_EVENTS, T_LEVEL_OUTCOMES]) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${t} \\(`));
    assert.match(sql, new RegExp(`before update or delete on public\\.${t}\\b`));
    assert.match(sql, new RegExp(`alter table public\\.${t} enable row level security;`));
    assert.match(sql, new RegExp(`alter table public\\.${t} force row level security;`));
  }
  assert.doesNotMatch(sql, /create policy/i, 'default-deny: the service role is the only path');
  assert.match(sql, /returns trigger\s+language plpgsql\s+set search_path = ''/);
  const src = readFileSync(join(__dirname, '..', 'src', 'ledger', 'supabaseStore.ts'), 'utf8');
  const used = new Set([...src.matchAll(/\.from\((T_\w+)\)/g)].map((m) => m[1]));
  assert.deepEqual([...used].sort(), ['T_LEVEL_EVENTS', 'T_LEVEL_OUTCOMES']);
});

test('no raw bar is ever persisted: the ledger schema and stores carry no OHLCV column', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  for (const col of ['open', 'high', 'low', 'close', 'volume', 'ohlc']) assert.doesNotMatch(sql, new RegExp(`^\\s+${col}\\s`, 'm'), `a ${col} column`);
  for (const f of readdirSync(join(__dirname, '..', 'src', 'ledger'))) {
    const src = readFileSync(join(__dirname, '..', 'src', 'ledger', f), 'utf8');
    assert.doesNotMatch(src, /\b(insert|upsert)\([^)]*\bbars?\b/, `${f} writes bars`);
  }
});
