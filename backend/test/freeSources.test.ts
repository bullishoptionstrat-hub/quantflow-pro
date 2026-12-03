/**
 * Treasury FiscalData and CFTC COT: keyless public-domain sources. Parsers are
 * driven with bodies recorded from the real APIs (test/fixtures/free), and
 * every field the vendor did not send stays absent rather than becoming zero.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDebtToPenny } from '../src/ingestion/connectors/treasury';
import { parseCotRow, latestByMarket, COT_MARKETS } from '../src/ingestion/connectors/cftc';
import { classifySource, datasetIdForSource, mayOperateConnector } from '../src/provenance/rights';
import { CONNECTOR_CREDENTIALS, connectorRegistry } from '../src/ingestion/index';

const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'free', n), 'utf8'));

test('Debt to the Penny: the recorded row parses to its own figures', () => {
  const r = parseDebtToPenny(fx('treasury_debt_to_penny.json'), '2026-12-03T00:00:00Z');
  assert.ok('debt' in r);
  assert.equal(r.debt.recordDate, '2026-12-02');
  assert.equal(r.debt.totalPublicDebt, 40850688793544.69);
  assert.equal(r.debt.debtHeldByPublic, 33085512384663.94);
  assert.equal(r.debt.intragovernmentalHoldings, 7765176408880.75);
});

test('Debt to the Penny: no rows, no total or no date is a reason, never a zero', () => {
  assert.ok('reason' in parseDebtToPenny({ data: [] }, ''));
  assert.ok('reason' in parseDebtToPenny(null, ''));
  const row = fx('treasury_debt_to_penny.json').data[0];
  assert.ok('reason' in parseDebtToPenny({ data: [{ ...row, tot_pub_debt_out_amt: null }] }, ''));
  assert.ok('reason' in parseDebtToPenny({ data: [{ ...row, tot_pub_debt_out_amt: '0' }] }, ''));
  assert.ok('reason' in parseDebtToPenny({ data: [{ ...row, record_date: '12/02/2026' }] }, ''));
  const partial = parseDebtToPenny({ data: [{ ...row, intragov_hold_amt: undefined, debt_held_public_amt: null }] }, '');
  assert.ok('debt' in partial);
  assert.equal(partial.debt.intragovernmentalHoldings, null);
  assert.equal(partial.debt.debtHeldByPublic, null);
});

test('COT: the recorded E-mini row parses, dated by the report Tuesday', () => {
  const r = parseCotRow(fx('cftc_tff_es.json')[0]);
  assert.ok(r);
  assert.equal(r.reportDate, '2026-11-24');
  assert.equal(r.market, 'E-mini S&P 500');
  assert.equal(r.openInterest, 2177354);
  assert.deepEqual(r.dealer, { long: 198242, short: 1040872 });
  assert.deepEqual(r.assetManager, { long: 1150142, short: 233592 });
  assert.deepEqual(r.leveragedFunds, { long: 209829, short: 442266 });
});

test('COT: unknown market, unreadable date or open interest is not a report', () => {
  const row = fx('cftc_tff_es.json')[0];
  assert.equal(parseCotRow({ ...row, cftc_contract_market_code: '999999' }), null);
  assert.equal(parseCotRow({ ...row, report_date_as_yyyy_mm_dd: 'x' }), null);
  assert.equal(parseCotRow({ ...row, open_interest_all: undefined }), null);
  assert.equal(parseCotRow({ ...row, open_interest_all: '0' }), null);
  assert.equal(parseCotRow({ ...row, dealer_positions_long_all: undefined })!.dealer.long, null);
});

test('COT: the newest report per market wins, whatever the row order', () => {
  const row = fx('cftc_tff_es.json')[0];
  const older = { ...row, report_date_as_yyyy_mm_dd: '2026-11-17T00:00:00.000', open_interest_all: '1' };
  for (const body of [[row, older], [older, row]]) {
    const got = latestByMarket(body);
    assert.equal(got.length, 1);
    assert.equal(got[0]!.reportDate, '2026-11-24');
  }
  assert.deepEqual(latestByMarket({ error: true }), []);
  assert.deepEqual(Object.keys(COT_MARKETS).sort(), ['1170E1', '13874A', '209742']);
});

test('both are keyless, registered with quoted terms, and permitted in both modes', () => {
  for (const [source, id] of [['treasury', 'TREASURY_FISCALDATA'], ['cftc', 'CFTC_COT']] as const) {
    assert.deepEqual([...CONNECTOR_CREDENTIALS[source]!], []);
    assert.equal(datasetIdForSource(source), id);
    for (const mode of ['PRIVATE_RESEARCH', 'PUBLIC_COMMERCIAL'] as const) {
      assert.equal(classifySource(source, 'DISPLAY', mode).rightsClass, 'PERMITTED');
      assert.equal(classifySource(source, 'PERSIST', mode).rightsClass, 'PERMITTED');
      assert.equal(mayOperateConnector(source, mode).allowed, true);
    }
    assert.ok(connectorRegistry().some((c) => c.source === source));
  }
});
