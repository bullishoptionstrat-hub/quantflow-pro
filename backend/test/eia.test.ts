/**
 * EIA (api.eia.gov v2): crude stocks, WTI, Brent, Henry Hub. The fixture is
 * constructed from EIA's documented shape (see fixtures/free/README.md), not
 * recorded. A value EIA did not send is never published as zero.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEiaSeries, EIA_SERIES } from '../src/ingestion/connectors/eia';
import { classifySource, datasetIdForSource, mayOperateConnector } from '../src/provenance/rights';
import { CONNECTOR_CREDENTIALS, connectorRegistry } from '../src/ingestion/index';

const FX = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'free', 'eia_v2_series.json'), 'utf8'));
const def = (id: string) => EIA_SERIES.find((s) => s.id === id)!;

test('each series parses to its own newest row and the one before it', () => {
  const stocks = parseEiaSeries(FX.WCESTUS1, def('WCESTUS1'), 'T');
  assert.ok('reading' in stocks);
  assert.equal(stocks.reading.period, '2026-11-27');
  assert.equal(stocks.reading.value, 423412);
  assert.equal(stocks.reading.previousValue, 426151);
  assert.equal(stocks.reading.units, 'MBBL');
  assert.equal(stocks.reading.frequency, 'weekly');
  const hh = parseEiaSeries(FX.RNGWHHD, def('RNGWHHD'), 'T');
  assert.ok('reading' in hh);
  assert.equal(hh.reading.value, 3.41);
  assert.deepEqual(EIA_SERIES.map((s) => s.id), ['WCESTUS1', 'RWTC', 'RBRTE', 'RNGWHHD']);
});

test('a missing previous value is null, not zero', () => {
  const b = parseEiaSeries(FX.RBRTE, def('RBRTE'), 'T');
  assert.ok('reading' in b);
  assert.equal(b.reading.value, 72.15);
  assert.equal(b.reading.previousValue, null);
});

test('newest row wins whatever order EIA returns', () => {
  const rows = [...FX.RWTC.response.data].reverse();
  const r = parseEiaSeries({ response: { data: rows } }, def('RWTC'), 'T');
  assert.ok('reading' in r);
  assert.equal(r.reading.period, '2026-12-01');
  assert.equal(r.reading.previousValue, 67.9);
});

test('no rows, an error body, an unreadable value or period, or another series is a reason', () => {
  const d = def('RWTC');
  const row = FX.RWTC.response.data[0];
  assert.ok('reason' in parseEiaSeries(null, d, ''));
  assert.ok('reason' in parseEiaSeries({ response: { data: [] } }, d, ''));
  const err = parseEiaSeries({ error: 'invalid api_key' }, d, '');
  assert.ok('reason' in err && /invalid api_key/.test(err.reason));
  for (const value of [null, undefined, '', 'NA', '0', 0, -1]) {
    assert.ok('reason' in parseEiaSeries({ response: { data: [{ ...row, value }] } }, d, ''), String(value));
  }
  assert.ok('reason' in parseEiaSeries({ response: { data: [{ ...row, period: '2026-12' }] } }, d, ''));
  assert.ok('reason' in parseEiaSeries({ response: { data: [{ ...row, series: 'RBRTE' }] } }, d, ''));
  const noUnits = parseEiaSeries({ response: { data: [{ ...row, units: undefined }] } }, d, '');
  assert.ok('reading' in noUnits && noUnits.reading.units === null);
});

test('credentialed, registered with quoted terms, permitted in both modes', () => {
  assert.deepEqual([...CONNECTOR_CREDENTIALS.eia!], ['EIA_API_KEY']);
  assert.equal(datasetIdForSource('eia'), 'EIA_OPEN_DATA');
  for (const mode of ['PRIVATE_RESEARCH', 'PUBLIC_COMMERCIAL'] as const) {
    assert.equal(classifySource('eia', 'DISPLAY', mode).rightsClass, 'PERMITTED');
    assert.equal(classifySource('eia', 'PERSIST', mode).rightsClass, 'PERMITTED');
    assert.equal(mayOperateConnector('eia', mode).allowed, true);
  }
  assert.ok(connectorRegistry().some((c) => c.source === 'eia'));
});

test('the poller is single-flight, unref\'d and shutdown-aware', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'ingestion', 'connectors', 'eia.ts'), 'utf8');
  assert.match(src, /setInterval\(singleFlight\('eia', fetchAll\), [^)]+\)\.unref\(\)/);
  assert.match(src, /async function fetchAll\(\)[^{]*\{\s*if \(isShuttingDown\(\)\) return;/);
  assert.doesNotMatch(src, /\?\? 0\b|\|\| 0\b/);
});
