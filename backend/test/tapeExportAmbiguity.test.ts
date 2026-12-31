/**
 * The tape export drops a print only when it is a proven retransmission.
 *
 * External audit, 2026-12-31, reproduced: Tradier timesales without a `seq`
 * get the id `tradier-<symbol>-<ms>-`, so two DIFFERENT prints of one
 * contract in the same millisecond — 25 @ 12.40 and 12 @ 12.35 — share it, and
 * `exportTapeDay` kept the first row per id: two prints in, one out, reported
 * as a "duplicate". That silently deletes a trade from the only options
 * history this deployment owns.
 *
 * Now a row is dropped only when its vendor payload (everything but this
 * process's receipt time) is identical to one already kept. Rows that share
 * an id with different payloads are all kept, each under the id plus a short
 * hash of its own payload, and counted as `ambiguous` — the export cannot
 * tell which is "the" print, and neither can anyone downstream.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryTapeStore, encodeBatch, tapeRowOf, type TapeRow } from '../src/persistence/tape';
import { exportTapeDay } from '../src/events/tapeExport';
import { parseTapeLines } from '../src/events/tapeSource';
import { timesaleToPrint } from '../src/ingestion/tradierStream';

const start = Date.parse('2026-10-14T15:00:00Z');
const date = '2026-10-14';
const contract = { symbol: 'SPXW261016C05500000', underlying: 'SPX', root: 'SPXW', strike: 5500, right: 'C' as const, expiry: '2026-10-16' };
const universe = new Map([[contract.symbol, contract]]);
const event = {
  type: 'timesale', symbol: contract.symbol, exch: 'C', bid: '12.10', ask: '12.40',
  last: '12.40', size: '25', date: start, flag: '', cancel: false, correction: false, session: 'normal',
};
const row = (e: Record<string, unknown>, receivedAt = start + 250): TapeRow => {
  const out = timesaleToPrint(e, universe);
  assert.ok('print' in out);
  return tapeRowOf({ ts: out.print.ts!, receivedAt, print: out.print });
};

async function exported(batches: TapeRow[][]) {
  const store = new MemoryTapeStore();
  for (const b of batches) await store.insertBatch(encodeBatch(date, b));
  const res = await exportTapeDay(store, date);
  assert.equal(res.status, 'OK');
  return res as Extract<typeof res, { status: 'OK' }>;
}

test('the diagnostic: two different prints with no sequence in one millisecond both survive', async () => {
  const pair = [row(event), row({ ...event, last: '12.35', size: '12' })];
  assert.equal(pair[0]!.id, pair[1]!.id, 'the premise: no seq, one millisecond, one id');
  const res = await exported([pair]);
  assert.deepEqual({ output: res.prints, duplicates: res.duplicates, ambiguous: res.ambiguous }, { output: 2, duplicates: 0, ambiguous: 1 });
  const trades = parseTapeLines(res.text).filter((l) => l.type === 'trade');
  assert.deepEqual(trades.map((t) => (t.record as { size: number }).size).sort((a, b) => a - b), [12, 25]);
  const ids = trades.map((t) => t.record.providerEventId!);
  assert.equal(new Set(ids).size, 2, 'each kept print has its own id, so downstream identity cannot merge them');
  assert.ok(ids.every((i) => i.startsWith(pair[0]!.id + '~')));
});

test('a retransmission — same vendor payload, a later receipt — is a duplicate', async () => {
  const res = await exported([[row(event)], [row(event, start + 9_000)]]);
  assert.deepEqual({ output: res.prints, duplicates: res.duplicates, ambiguous: res.ambiguous }, { output: 1, duplicates: 1, ambiguous: 0 });
  const [t] = parseTapeLines(res.text).filter((l) => l.type === 'trade');
  assert.equal(t!.record.providerEventId, row(event).id, 'an unambiguous id is kept as the vendor gave it');
  assert.equal(t!.record.quantflowReceiveTime, start + 250, 'the earliest receipt is the one kept');
});

test('the same row recorded in two batches is a duplicate, in either batch order', async () => {
  const a = row(event);
  const b = row({ ...event, last: '12.35', size: '12' });
  const one = await exported([[a, b], [b]]);
  const two = await exported([[b], [a, b]]);
  assert.equal(one.text, two.text, 'the export does not depend on which batch arrived first');
  assert.deepEqual([one.prints, one.duplicates, one.ambiguous], [2, 1, 1]);
});

test('a print with a sequence is unaffected', async () => {
  const res = await exported([[row({ ...event, seq: 1 }), row({ ...event, seq: 2, last: '12.35' })]]);
  assert.deepEqual([res.prints, res.duplicates, res.ambiguous], [2, 0, 0]);
});
