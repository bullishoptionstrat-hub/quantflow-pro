/**
 * The identity check judges recent messages, like every other check.
 *
 * External audit, 2026-12-31, reproduced: the print-quality checks were a
 * rolling window of 500, but `identities` — unsubscribed or malformed records
 * as a share of all timesales — divided two LIFETIME counters. So 10,000 good
 * prints followed by 500 malformed records read 4.8% and stayed VALIDATED,
 * admitting signals to the append-only record through a feed whose every
 * recent message was garbage; and 500 malformed followed by 500 good read 50%
 * and stayed FAILING for the life of the process, holding a feed that had
 * recovered. The share is now over the last `window` messages; the lifetime
 * counts are published beside it, separately, because they answer a
 * different question.
 *
 * The fixtures are the diagnostic's `feedHealth()`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradierValidator, VALIDATION_RULE, timesaleToPrint, type UniverseContract } from '../src/ingestion/tradierStream';

const start = Date.parse('2026-10-14T15:00:00Z');
const date = '2026-10-14';
const contract: UniverseContract = {
  symbol: 'SPXW261016C05500000', underlying: 'SPX', root: 'SPXW', strike: 5500, right: 'C', expiry: '2026-10-16',
};
const universe = new Map([[contract.symbol, contract]]);
const out = timesaleToPrint({
  type: 'timesale', symbol: contract.symbol, exch: 'C', bid: '12.10', ask: '12.40',
  last: '12.40', size: '25', date: start, flag: '', cancel: false, correction: false, session: 'normal', seq: 123,
}, universe);
assert.ok('print' in out);
const print = out.print;

function validate(good: number, bad: number, goodFirst: boolean) {
  const v = new TradierValidator();
  v.observeUniverse(universe, date);
  const valid = () => {
    for (let i = 0; i < good; i++) {
      const ts = start + i;
      v.observePrint({ ...print, id: 'mock-' + i, ts, quoteTs: ts }, ts + 1);
    }
  };
  if (goodFirst) valid();
  for (let i = 0; i < bad; i++) v.observeRefusal('MALFORMED');
  if (!goodFirst) valid();
  return v.report();
}
const identity = (r: ReturnType<TradierValidator['report']>) => r.checks.find((c) => c.name === 'identities')!;

test('control: a clean stream validates', () => {
  const r = validate(500, 0, true);
  assert.equal(r.state, 'VALIDATED');
  assert.equal(identity(r).observed, '0.0%');
});

test('a bad tail after a long clean run closes admission', () => {
  const r = validate(10_000, 500, true);
  assert.equal(r.state, 'FAILING', 'every recent message is malformed');
  assert.equal(r.recording, 'HELD');
  assert.equal(identity(r).observed, '100.0%');
  assert.deepEqual(r.lifetime, { messages: 10_500, refused: 500, prints: 10_000 },
    'the lifetime counts are still published, beside the window rather than instead of it');
});

test('a clean window after a bad start reopens admission', () => {
  const r = validate(500, 500, false);
  assert.equal(r.state, 'VALIDATED', 'the feed recovered; the window says so');
  assert.equal(r.recording, 'ADMITTED');
  assert.equal(identity(r).observed, '0.0%');
  assert.deepEqual(r.lifetime, { messages: 1_000, refused: 500, prints: 500 });
});

test('the identity window is the stated window, and says so', () => {
  const r = validate(VALIDATION_RULE.window - 10, 10, true);
  assert.equal(identity(r).observed, `${(10 / VALIDATION_RULE.window * 100).toFixed(1)}%`);
  assert.match(identity(r).required, new RegExp(`last ${VALIDATION_RULE.window} timesales`));
});

test('one more good message pushes the oldest refusal out of the window', () => {
  const v = new TradierValidator();
  v.observeUniverse(universe, date);
  v.observeRefusal('MALFORMED');
  for (let i = 0; i < VALIDATION_RULE.window - 1; i++) v.observePrint({ ...print, ts: start + i }, start + i + 1);
  assert.equal(identity(v.report()).observed, `${(100 / VALIDATION_RULE.window).toFixed(1)}%`);
  v.observePrint({ ...print, ts: start }, start + 1);
  assert.equal(identity(v.report()).observed, '0.0%');
});
