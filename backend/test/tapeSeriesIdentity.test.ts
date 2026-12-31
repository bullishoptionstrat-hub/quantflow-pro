/**
 * The recorded tape keeps the series and the asset apart, and answers the
 * dates it was asked for.
 *
 * External audit, 2026-12-31, reproduced with one SPXW print on SPX:
 * - asked by `SPX`, the tape returned **zero** trades. The export writes the
 *   series root as `instrument.underlying` — on purpose: the contract
 *   lifecycle keys on it, and an AM-settled SPX monthly and a PM-settled SPXW
 *   weekly at the same strike and date are two contracts — and the asset (SPX)
 *   was dropped on the way out, so nothing could ask for it.
 * - asked for **2026-10-15**, it returned the 2026-10-14 trade:
 *   `recordedTapeSource` ignored `from`/`to`, and `importHistorical` does not
 *   re-filter, so a multi-day file imported every day under any request.
 *
 * The instrument now carries `underlyingAsset` beside the series. It is not
 * identity: event ids and the lifecycle still read `underlying`, the series.
 * A request names either; SPX, SPXW and SPXO stay distinct series.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryTapeStore, encodeBatch, tapeRowOf } from '../src/persistence/tape';
import { exportTapeDay } from '../src/events/tapeExport';
import { parseTapeLines, recordedTapeSource, type TapeLine } from '../src/events/tapeSource';
import { timesaleToPrint, type UniverseContract } from '../src/ingestion/tradierStream';
import { rawContentOf } from '../src/events/eventId';
import { buildTradeEvent } from '../src/events/build';

const start = Date.parse('2026-10-14T15:00:00Z');
const date = '2026-10-14';
const spxw: UniverseContract = { symbol: 'SPXW261016C05500000', underlying: 'SPX', root: 'SPXW', strike: 5500, right: 'C', expiry: '2026-10-16' };

function accepted(c: UniverseContract, ts: number) {
  const out = timesaleToPrint({
    type: 'timesale', symbol: c.symbol, exch: 'C', bid: '12.10', ask: '12.40', last: '12.40', size: '25',
    date: ts, flag: '', cancel: false, correction: false, session: 'normal', seq: ts,
  }, new Map([[c.symbol, c]]));
  assert.ok('print' in out);
  return { ts, receivedAt: ts + 250, print: out.print };
}

async function exported(rows: ReturnType<typeof tapeRowOf>[], day = date): Promise<TapeLine[]> {
  const store = new MemoryTapeStore();
  await store.insertBatch(encodeBatch(day, rows));
  const exp = await exportTapeDay(store, day);
  assert.equal(exp.status, 'OK');
  return parseTapeLines((exp as { text: string }).text);
}

async function count(lines: TapeLine[], underlying: string, from = date, to = date) {
  let n = 0;
  for await (const x of recordedTapeSource(lines).trades({ underlying, from, to })) if (x.ok) n++;
  return n;
}

test('the diagnostic: an SPXW trade is found by its asset and by its series', async () => {
  const lines = await exported([tapeRowOf(accepted(spxw, start))]);
  assert.deepEqual(lines[0]!.record.instrument,
    { underlying: 'SPXW', underlyingAsset: 'SPX', expiry: '2026-10-16', strike: 5500, right: 'C' });
  assert.equal(await count(lines, 'SPX'), 1, 'an SPX query includes the SPXW series');
  assert.equal(await count(lines, 'SPXW'), 1);
});

test('the diagnostic: a request for another day returns nothing from this one', async () => {
  const lines = await exported([tapeRowOf(accepted(spxw, start))]);
  assert.equal(await count(lines, 'SPXW', '2026-10-15', '2026-10-15'), 0);
  assert.equal(await count(lines, 'SPX', '2026-10-13', '2026-10-13'), 0);
});

test('the date bound is inclusive at both ends, in market time', async () => {
  // 2026-10-14 23:30 ET is 2026-10-15 03:30Z: a UTC reading would put it on
  // the wrong day.
  const late = Date.parse('2026-10-15T03:30:00Z');
  const lines = await exported([tapeRowOf(accepted(spxw, start)), tapeRowOf(accepted(spxw, late))]);
  assert.equal(await count(lines, 'SPX', '2026-10-14', '2026-10-14'), 2);
  assert.equal(await count(lines, 'SPX', '2026-10-15', '2026-10-15'), 0);
  assert.equal(await count(lines, 'SPX', '2026-10-13', '2026-10-14'), 2);
  // Quotes and pairs answer the same window as trades.
  const src = recordedTapeSource(lines);
  let q = 0; let p = 0;
  for await (const x of src.quotes!({ underlying: 'SPX', from: '2026-10-15', to: '2026-10-15' })) if (x.ok) q++;
  for await (const x of src.tradeQuotes!({ underlying: 'SPX', from: '2026-10-15', to: '2026-10-15' })) if (x.ok) p++;
  assert.deepEqual([q, p], [0, 0]);
});

test('SPX, SPXW and SPXO stay distinct series under one asset', async () => {
  const spx: UniverseContract = { ...spxw, symbol: 'SPX261016C05500000', root: 'SPX' };
  const spxo: UniverseContract = { ...spxw, symbol: 'SPXO261016C05500000', root: 'SPXO' };
  const lines = await exported([spxw, spx, spxo].map((c, i) => tapeRowOf(accepted(c, start + i))));
  assert.equal(await count(lines, 'SPX'), 3, 'the asset finds every series written on it');
  assert.equal(await count(lines, 'SPXW'), 1);
  assert.equal(await count(lines, 'SPXO'), 1);
  assert.deepEqual(lines.filter((l) => l.type === 'trade').map((l) => l.record.instrument.underlying).sort(), ['SPX', 'SPXO', 'SPXW']);
});

test('the asset is not identity: the event id reads the series alone', async () => {
  const [line] = await exported([tapeRowOf(accepted(spxw, start))]);
  const rec = line!.record as Parameters<typeof buildTradeEvent>[0];
  const withAsset = buildTradeEvent(rec);
  const { underlyingAsset: _a, ...bare } = rec.instrument as typeof rec.instrument & { underlyingAsset?: string };
  const without = buildTradeEvent({ ...rec, instrument: bare });
  assert.equal(rawContentOf(withAsset), rawContentOf(without));
  assert.equal(withAsset.instrument.underlying, 'SPXW');
});
