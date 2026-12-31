/**
 * Variant B withholds what baseline A admits on a non-engulfing trigger, and
 * A is unchanged.
 *
 * External audit, 2026-12-31: with prepared structure events, a trigger
 * candle sitting inside the previous bar's body AND range made A ACTIONABLE.
 * That is A's written definition (the trigger is any later close beyond the
 * zone), so A stays as the reproducible baseline and B adds the gate. The
 * fixture is the diagnostic's `trigger()`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Bar } from '../src/market/bar';
import { runSweepReclaim, EMPTY_LEDGER } from '../src/setups/sweepReclaim';
import { FULL_ENGULF_RULES_VERSION, fullEngulfFailure, runSweepReclaimFullEngulf } from '../src/setups/fullEngulf';

const start = Date.parse('2026-10-14T15:00:00Z');
const minute = 60_000;
const AUDIT = [[99.8, 100.1, 99.4, 100], [100, 100.9, 99.9, 100.8], [100.8, 101.1, 100.5, 101], [101, 101.1, 100.3, 100.4], [100.6, 100.9, 100.55, 100.8]];

function input(candles: number[][]) {
  const bars: Bar[] = candles.map(([o, h, l, c], i) => ({
    symbol: 'SPY', tf: '1m', tOpen: start + i * minute, closedAt: start + (i + 1) * minute,
    o: o!, h: h!, l: l!, c: c!, v: null, source: 'LOCAL_FIXTURE',
  }) as unknown as Bar);
  const make = (i: number, kind: string, extra: object) => ({ id: `${kind}-${i}`, symbol: 'SPY', kind, knownAt: bars[i]!.closedAt, ...extra });
  const events = [
    make(0, 'DEALING_RANGE', { high: { price: 110 }, low: { price: 99.5 }, eq: 104.75 }),
    make(0, 'SWEEP_RECLAIM', { side: 'LOW', level: { id: 'mock-low' }, extreme: 99.4 }),
    make(0, 'SMT_DIVERGENCE', { side: 'LOW' }),
    make(2, 'FVG_FORMED', { direction: 'BULLISH', top: 100.5, bottom: 100.1 }),
    make(2, 'DISPLACEMENT', { direction: 'BULL' }),
  ];
  return { symbol: 'SPY', pairSymbol: 'QQQ', bars, events: events as never, ledger: EMPTY_LEDGER, costs: { roundTripPerUnit: 0.02 } };
}
const last = (r: { ideas: { history: { state: string }[] }[] }) => r.ideas[0]?.history.at(-1)?.state;

test('the diagnostic: A admits a non-engulfing trigger, B withholds it', () => {
  const a = runSweepReclaim(input(AUDIT));
  const b = runSweepReclaimFullEngulf(input(AUDIT));
  assert.equal(last(a), 'ACTIONABLE', 'A is the baseline and is not changed');
  assert.equal(last(b), 'BLOCKED');
  const blocked = b.ideas[0]!.history.at(-1)!;
  assert.deepEqual(blocked.reasons.map((r) => r.code), ['NO_FULL_ENGULF']);
  assert.match(blocked.reasons[0]!.detail, /does not engulf/);
  assert.match(blocked.reasons[0]!.detail, /does not cover/);
  assert.equal(blocked.knownAt, a.ideas[0]!.history.find((t) => t.state === 'TRIGGER_CONFIRMED')!.knownAt,
    'decided at the same bar A decided it — no later trigger is searched for');
  assert.equal(b.ideas[0]!.ideaId, a.ideas[0]!.ideaId, 'the same idea, so the variants pair one to one');
  assert.equal(Object.keys(b.ledger.used).length, 0, 'a withheld idea leaves no attempt in B\'s ledger');
  assert.equal(Object.keys(a.ledger.used).length, 1);
});

test('a trigger that engulfs the prior bar in body and range is admitted by both', () => {
  const engulfing = [...AUDIT.slice(0, 4), [100.3, 101.2, 100.25, 101.15]];
  assert.equal(last(runSweepReclaim(input(engulfing))), 'ACTIONABLE');
  const b = runSweepReclaimFullEngulf(input(engulfing));
  assert.equal(last(b), 'ACTIONABLE');
  assert.equal(Object.keys(b.ledger.used).length, 1);
});

test('body without range, and range without body, both fail', () => {
  const p = { o: 101, h: 101.1, l: 100.3, c: 100.4 } as Bar;
  const t = (o: number, h: number, l: number, c: number) => ({ symbol: 'SPY', tf: '1m', tOpen: 0, o, h, l, c } as Bar);
  assert.equal(fullEngulfFailure(t(100.3, 101.2, 100.25, 101.15), p, 'LONG'), null);
  assert.match(fullEngulfFailure(t(100.35, 101.05, 100.31, 101.02), p, 'LONG')!, /range/, 'body engulfs, range does not');
  assert.match(fullEngulfFailure(t(100.5, 101.2, 100.2, 100.9), p, 'LONG')!, /body/, 'range engulfs, body does not');
  assert.match(fullEngulfFailure(t(101.15, 101.2, 100.25, 100.3), p, 'LONG')!, /body/, 'a down bar never confirms a long');
  // SHORT mirrors the body; the range test is the same.
  const up = { o: 100.4, h: 101.1, l: 100.3, c: 101 } as Bar;
  assert.equal(fullEngulfFailure(t(101.15, 101.2, 100.25, 100.3), up, 'SHORT'), null);
  assert.match(fullEngulfFailure(t(100.3, 101.2, 100.25, 101.15), up, 'SHORT')!, /body/);
  assert.match(fullEngulfFailure(t(1, 2, 0, 1.5), undefined, 'LONG')!, /cannot be measured/);
});

test('B is versioned on top of A, not instead of it', () => {
  const b = runSweepReclaimFullEngulf(input(AUDIT));
  const a = runSweepReclaim(input(AUDIT));
  assert.equal(b.baselineMethodVersion, a.methodVersion);
  assert.equal(b.methodVersion, `${FULL_ENGULF_RULES_VERSION}+${a.methodVersion}`);
});

test('baseline A is byte-for-byte the A it was', () => {
  // The A rules pin in setupLookahead.test.ts excludes this variant's file,
  // so B cannot move it; this checks the exclusion is that narrow.
  const pin = readFileSync(join(__dirname, 'setupLookahead.test.ts'), 'utf8');
  assert.match(pin, /f !== 'fullEngulf\.ts'/);
  assert.match(pin, /rulesVersion: 'setup-rules\/1'/);
});

test('an idea A already blocked keeps every reason and gains the engulf one', () => {
  const noSmt = input(AUDIT);
  noSmt.events = (noSmt.events as { kind: string }[]).filter((e) => e.kind !== 'SMT_DIVERGENCE') as never;
  const a = runSweepReclaim(noSmt);
  const b = runSweepReclaimFullEngulf(noSmt);
  assert.deepEqual(a.ideas[0]!.history.at(-1)!.reasons.map((r) => r.code), ['NO_SMT']);
  assert.equal(last(b), 'BLOCKED');
  assert.deepEqual(b.ideas[0]!.history.at(-1)!.reasons.map((r) => r.code), ['NO_SMT', 'NO_FULL_ENGULF']);
});
