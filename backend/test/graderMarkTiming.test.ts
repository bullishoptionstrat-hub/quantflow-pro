/**
 * An exit mark the grader cannot use YET is not an exit mark it can never use.
 *
 * External audit, 2026-12-31, reproduced against `SignalGrader`:
 *
 * - **A future-stamped exit graded.** At the M15 tick (15.1 min) a mark
 *   stamped at 90 min passed every check — the stale guard asks only whether
 *   the stamp is *before* the checkpoint — and the row published a 90-minute
 *   "M15" measured from a price nobody could have seen at evaluation.
 * - **A stale exit finalised at once.** A mark stamped 6 s before the
 *   checkpoint wrote UNGRADED on the first tick, though the next poll brought
 *   a fresh one. CLAUDE.md had described the intended behaviour — "the
 *   checkpoint grades whenever a refresh lands in that window", bounded by
 *   `maxLatenessMs` — and the code finalised on the first tick instead.
 *
 * Both now keep the horizon pending until `maxLatenessMs`, then close it
 * UNGRADED naming the last mark that was refused. The fixtures are the
 * diagnostic's `timing(entryMinute, exitMinute, evaluatedMinute)`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_GRADER_CONFIG, SignalGrader, type Mark } from '../src/persistence/grader';
import type { OutcomeRecord, SignalRecord, SignalStore } from '../src/persistence/types';

const START = Date.parse('2026-10-14T15:00:00Z');
const MIN = 60_000;

function signal(): SignalRecord {
  return {
    signalKey: 'synthetic-fixture', underlying: 'SPY', decisionAt: START, synthetic: false,
    legs: [{ side: 'BUY', right: 'C', totalPremium: 100_000 }],
  } as unknown as SignalRecord;
}

/** The diagnostic's polling clock: one tick at `evaluatedMinute`, one a minute later with a fresh mark. */
async function timing(entryMinute: number, exitMinute: number, evaluatedMinute: number) {
  let now = START;
  let mark: Mark = { source: 'tradier', rightsClass: 'PERMITTED', price: 100, asOf: START + entryMinute * MIN };
  const rows: OutcomeRecord[] = [];
  const store = {
    writeOutcome: async (r: OutcomeRecord) => { rows.push(r); },
    writeEntryMark: async () => 'WRITTEN',
  } as unknown as SignalStore;
  const grader = new SignalGrader(store, () => mark, {}, () => now);
  grader.register(signal());
  now = START + evaluatedMinute * MIN;
  mark = { ...mark, price: 101, asOf: START + exitMinute * MIN };
  await grader.tick();
  const firstTick = rows.find((r) => r.horizon === 'M15')?.label ?? 'PENDING';
  now += MIN;
  mark = { ...mark, asOf: now };
  await grader.tick();
  const r = rows.find((row) => row.horizon === 'M15');
  return {
    firstTick,
    afterFreshTick: r?.label ?? 'PENDING',
    measuredMinutes: r?.exitMarkAt != null && r.entryMarkAt != null ? (r.exitMarkAt - r.entryMarkAt) / MIN : null,
    reason: r?.ungradedReason,
  };
}

test('control: a mark stamped at the checkpoint grades on the first tick', async () => {
  assert.deepEqual(await timing(0, 15, 15.1), {
    firstTick: 'POSITIVE', afterFreshTick: 'POSITIVE', measuredMinutes: 15, reason: undefined,
  });
});

test('a 58-minute move inside the polling grace period never grades as M15', async () => {
  const r = await timing(-14, 44, 44);
  assert.equal(r.firstTick, 'UNGRADED');
  assert.equal(r.afterFreshTick, 'UNGRADED');
  assert.equal(r.measuredMinutes, 58);
  assert.match(r.reason!, /3480000ms outside .*m15-window\/1/);
});

test('M15 admits both bounds and judges quote time independently of poll time', async () => {
  assert.equal((await timing(1, 15, 15)).firstTick, 'POSITIVE');
  assert.equal((await timing(0, 17, 17)).firstTick, 'POSITIVE');
  assert.equal((await timing(0, 17 + 1 / MIN, 18)).firstTick, 'UNGRADED');
  assert.equal((await timing(0, 15, 44)).firstTick, 'POSITIVE');
});

test('a future-stamped exit is never graded; the next fresh mark is', async () => {
  const r = await timing(0, 90, 15.1);
  assert.equal(r.firstTick, 'PENDING', 'a price stamped 75 minutes after evaluation was not available at it');
  assert.equal(r.afterFreshTick, 'POSITIVE');
  assert.ok(Math.abs(r.measuredMinutes! - 16.1) < 1e-9, `measured ${r.measuredMinutes}`);
});

test('a mark six seconds before the checkpoint waits for the next poll', async () => {
  const r = await timing(0, 14.9, 15.1);
  assert.equal(r.firstTick, 'PENDING', 'stale is not final while a fresh mark can still arrive');
  assert.equal(r.afterFreshTick, 'POSITIVE');
  assert.ok(Math.abs(r.measuredMinutes! - 16.1) < 1e-9, `measured ${r.measuredMinutes}`);
});

test('a vendor clock a second ahead of ours is inside the stated skew', async () => {
  // `maxMarkClockSkewMs` exists because the stamp is the vendor's clock and
  // ours is NTP-close, not equal. A second is a clock; 75 minutes is not.
  const r = await timing(0, 15.1 + 1 / 60, 15.1);
  assert.equal(r.firstTick, 'POSITIVE');
  assert.ok(DEFAULT_GRADER_CONFIG.maxMarkClockSkewMs >= 1_000);
  assert.ok(DEFAULT_GRADER_CONFIG.maxMarkClockSkewMs < MIN);
});

/** Ticks once a minute from the checkpoint to past the lateness bound, with a mark that never becomes usable. */
async function neverUsable(markAt: (now: number) => number) {
  let now = START;
  const rows: OutcomeRecord[] = [];
  const store = {
    writeOutcome: async (r: OutcomeRecord) => { rows.push(r); },
    writeEntryMark: async () => 'WRITTEN',
  } as unknown as SignalStore;
  let entry = true;
  const grader = new SignalGrader(store, () => {
    const asOf = entry ? START : markAt(now);
    return { source: 'tradier', rightsClass: 'PERMITTED', price: 101, asOf };
  }, {}, () => now);
  grader.register(signal());
  entry = false;
  const pendingAt: number[] = [];
  for (let m = 15; m <= 15 + DEFAULT_GRADER_CONFIG.maxLatenessMs / MIN + 1; m++) {
    now = START + m * MIN + 1;
    await grader.tick();
    if (!rows.some((r) => r.horizon === 'M15')) pendingAt.push(m);
  }
  return { row: rows.find((r) => r.horizon === 'M15'), pendingAt };
}

test('a mark that stays stale closes UNGRADED at the lateness bound, naming why', async () => {
  const { row, pendingAt } = await neverUsable(() => START + 14 * MIN);
  assert.equal(pendingAt.length, DEFAULT_GRADER_CONFIG.maxLatenessMs / MIN, 'pending for every poll inside the window');
  assert.equal(row?.label, 'UNGRADED');
  assert.match(row!.ungradedReason!, /before the checkpoint came due/);
  assert.match(row!.ungradedReason!, /within 30 minutes/);
});

test('a mark that stays future-stamped closes UNGRADED at the lateness bound, naming why', async () => {
  const { row } = await neverUsable((now) => now + 10 * MIN);
  assert.equal(row?.label, 'UNGRADED');
  assert.match(row!.ungradedReason!, /after this evaluation/);
  assert.equal(row!.exitMark, undefined, 'no price from the future is recorded, even on a refusal');
});

test('no mark at all also waits for the bound rather than closing at once', async () => {
  let now = START;
  const rows: OutcomeRecord[] = [];
  const store = {
    writeOutcome: async (r: OutcomeRecord) => { rows.push(r); },
    writeEntryMark: async () => 'WRITTEN',
  } as unknown as SignalStore;
  let lookup: () => Mark | undefined = () => ({ source: 'tradier', rightsClass: 'PERMITTED', price: 100, asOf: START });
  const grader = new SignalGrader(store, () => lookup(), {}, () => now);
  grader.register(signal());
  // The lookup answers nothing at the checkpoint …
  lookup = () => undefined;
  now = START + 15 * MIN + 1;
  await grader.tick();
  assert.equal(rows.length, 0, 'a missing mark at one poll is not a missing mark for the checkpoint');
  // … and a usable one a minute later.
  lookup = () => ({ source: 'tradier', rightsClass: 'PERMITTED', price: 101, asOf: now });
  now += MIN;
  await grader.tick();
  assert.equal(rows.find((r) => r.horizon === 'M15')?.label, 'POSITIVE');
});
