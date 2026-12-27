/**
 * The Alpaca bar importer: request → pages → the CSV `/setups` accepts.
 *
 * The vendor host is refused from this container and no key is held, so the
 * pages come from `fixtures/free/alpaca_bars_spy.json`, which is CONSTRUCTED
 * from Alpaca's documented response shape (see that folder's README). What is
 * tested is everything this repo decides: the request it sends, where the keys
 * go, what it refuses, and that its output is read by the real importer with
 * the convention it claims.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALPACA_MAX_PAGES, AlpacaCredentials, FetchLike, alpacaBarsToCsv, alpacaBarsUrl, alpacaCredentials,
  alpacaRequestRefusals, fetchAlpacaBars, parseAlpacaBarsPage,
} from '../src/market/alpacaBars';
import { importBarsCsv } from '../src/market/barImport';
import { classify, mayOperateConnector } from '../src/provenance/rights';

const FIX = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'free', 'alpaca_bars_spy.json'), 'utf8'));
const CREDS: AlpacaCredentials = { keyId: 'PKTESTKEYID0001', secret: 'S3cretValueThatMustNeverPrint99' };
const REQ = { symbol: 'SPY', start: '2026-12-01T14:30:00Z', end: '2026-12-01T21:00:00Z', feed: 'iex' as const };

function stub(bodies: { status: number; body: string }[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const r = bodies[Math.min(calls.length - 1, bodies.length - 1)]!;
    return { status: r.status, text: async () => r.body };
  };
  return { f, calls };
}
const pages = () => stub(FIX.pages.map((p: unknown) => ({ status: 200, body: JSON.stringify(p) })));

test('two pages become one CSV the real importer reads with timestampMarks OPEN', async () => {
  const { f, calls } = pages();
  const res = await fetchAlpacaBars(REQ, CREDS, f);
  assert.equal(res.status, 'OK');
  assert.equal(res.pages, 2);
  assert.equal(res.bars.length, 5);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.url, /page_token=U1BZ/);
  assert.doesNotMatch(calls[0]!.url, /page_token/);

  const csv = alpacaBarsToCsv(res.bars);
  const imp = importBarsCsv(csv, { symbol: 'SPY', timestampMarks: 'OPEN', source: 'alpaca' });
  assert.equal(imp.status, 'OK');
  if (imp.status !== 'OK') return;
  assert.equal(imp.bars.length, 5);
  assert.equal(imp.rejected.length, 0);
  // `t` is the bar's start: OPEN means tOpen is exactly t, not a minute either side.
  assert.equal(imp.bars[0]!.tOpen, Date.parse('2026-12-01T14:30:00Z'));
  // 09:33 ET was not sent; it is reported, never filled.
  assert.deepEqual(imp.gaps.map((g) => g.missingMinutes), [1]);
  // A bar with no `v` is null volume, not zero.
  assert.equal(imp.bars[4]!.v, null);
  assert.equal(imp.bars[0]!.v, 12034);
});

test('keys travel only in headers; the URL states feed, raw adjustment and 1Min', async () => {
  const { f, calls } = pages();
  await fetchAlpacaBars(REQ, CREDS, f);
  for (const c of calls) {
    assert.equal(c.headers['APCA-API-KEY-ID'], CREDS.keyId);
    assert.equal(c.headers['APCA-API-SECRET-KEY'], CREDS.secret);
    assert.ok(!c.url.includes(CREDS.keyId) && !c.url.includes(CREDS.secret));
  }
  const u = new URL(alpacaBarsUrl({ ...REQ, feed: 'sip' }, null));
  assert.equal(u.host, 'data.alpaca.markets');
  assert.equal(u.pathname, '/v2/stocks/SPY/bars');
  assert.equal(u.searchParams.get('feed'), 'sip');
  assert.equal(u.searchParams.get('adjustment'), 'raw');
  assert.equal(u.searchParams.get('timeframe'), '1Min');
  assert.equal(u.searchParams.get('sort'), 'asc');
});

test('a vendor refusal is FAILED, names the status, and never prints a key', async () => {
  const body = `{"message":"forbidden for key ${CREDS.keyId} / ${CREDS.secret}"}`;
  const res = await fetchAlpacaBars(REQ, CREDS, stub([{ status: 403, body }]).f);
  assert.equal(res.status, 'FAILED');
  assert.match(res.failure!, /HTTP 403/);
  assert.ok(!res.failure!.includes(CREDS.keyId) && !res.failure!.includes(CREDS.secret));
  const thrown = await fetchAlpacaBars(REQ, CREDS, async () => { throw new Error(`socket ${CREDS.secret}`); });
  assert.equal(thrown.status, 'FAILED');
  assert.ok(!thrown.failure!.includes(CREDS.secret));
});

test('a failure part-way keeps what arrived and says FAILED', async () => {
  const { f } = stub([{ status: 200, body: JSON.stringify(FIX.pages[0]) }, { status: 429, body: '{"message":"too many requests"}' }]);
  const res = await fetchAlpacaBars(REQ, CREDS, f);
  assert.equal(res.status, 'FAILED');
  assert.equal(res.pages, 1);
  assert.equal(res.bars.length, 3);
  assert.match(res.failure!, /429/);
});

test('a page token that repeats, or never ends, stops the fetch', async () => {
  const loop = { ...FIX.pages[0], next_page_token: 'SAME' };
  const rep = await fetchAlpacaBars(REQ, CREDS, stub([{ status: 200, body: JSON.stringify(loop) }]).f);
  assert.equal(rep.status, 'FAILED');
  assert.match(rep.failure!, /repeated a page token/);
  let n = 0;
  const endless: FetchLike = async () => ({ status: 200, text: async () => JSON.stringify({ ...FIX.pages[0], next_page_token: `T${n++}` }) });
  const end = await fetchAlpacaBars(REQ, CREDS, endless);
  assert.equal(end.status, 'FAILED');
  assert.equal(end.pages, ALPACA_MAX_PAGES);
});

test('a body that is not the bars shape is refused whole; a bad bar is rejected by index', () => {
  assert.ok('refused' in parseAlpacaBarsPage({ message: 'subscription does not permit querying recent SIP data' }, 'SPY'));
  assert.ok('refused' in parseAlpacaBarsPage({ bars: [], symbol: 'QQQ', next_page_token: null }, 'SPY'));
  assert.ok('refused' in parseAlpacaBarsPage({ bars: {}, symbol: 'SPY' }, 'SPY'));
  assert.ok('refused' in parseAlpacaBarsPage({ bars: [], next_page_token: '' }, 'SPY'));
  assert.ok('refused' in parseAlpacaBarsPage([], 'SPY'));
  const empty = parseAlpacaBarsPage({ bars: null, symbol: 'SPY', next_page_token: null }, 'SPY');
  assert.ok(!('refused' in empty) && empty.bars.length === 0 && empty.nextPageToken === null);

  const mixed = parseAlpacaBarsPage({
    bars: [
      { t: '2026-12-01T14:30:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
      { t: '2026-12-01 09:31', o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
      { t: '2026-12-01T14:32:00Z', o: 'x', h: 2, l: 0.5, c: 1.5 },
      { t: '2026-12-01T14:33:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: -1 },
      { t: '2026-12-01T14:34:00Z', o: 1, h: Infinity, l: 0.5, c: 1.5 },
    ],
    symbol: 'SPY', next_page_token: null,
  }, 'SPY');
  assert.ok(!('refused' in mixed));
  if ('refused' in mixed) return;
  assert.equal(mixed.bars.length, 1);
  assert.deepEqual(mixed.rejected.map((r) => r.index), [1, 2, 3, 4]);
});

test('a request is refused before anything is sent: no default feed, zoned bounds only', () => {
  assert.deepEqual(alpacaRequestRefusals(REQ), []);
  const noFeed = alpacaRequestRefusals({ ...REQ, feed: undefined });
  assert.ok(noFeed.some((r) => /feed is required/.test(r)));
  assert.ok(alpacaRequestRefusals({ ...REQ, feed: 'otc' as never }).length > 0);
  assert.ok(alpacaRequestRefusals({ ...REQ, symbol: 'spy' }).length > 0);
  assert.ok(alpacaRequestRefusals({ ...REQ, start: '2026-12-01 09:30' }).length > 0);
  assert.ok(alpacaRequestRefusals({ ...REQ, end: REQ.start }).some((r) => /after start/.test(r)));
});

test('credentials are read from the two names only and their absence is named', () => {
  assert.deepEqual(alpacaCredentials({}), { missing: ['ALPACA_KEY', 'ALPACA_SECRET'] });
  assert.deepEqual(alpacaCredentials({ ALPACA_KEY: 'k', ALPACA_SECRET: '  ' }), { missing: ['ALPACA_SECRET'] });
  assert.deepEqual(alpacaCredentials({ ALPACA_KEY: ' k ', ALPACA_SECRET: 's' }), { keyId: 'k', secret: 's' });
});

test('rights: runs in PRIVATE_RESEARCH as UNVERIFIED, refused in PUBLIC_COMMERCIAL, never persisted', () => {
  const priv = mayOperateConnector('alpaca', 'PRIVATE_RESEARCH');
  assert.equal(priv.allowed, true);
  assert.equal(priv.rightsClass, 'UNVERIFIED');
  assert.equal(priv.datasetId, 'ALPACA_BARS');
  assert.equal(mayOperateConnector('alpaca', 'PUBLIC_COMMERCIAL').allowed, false);
  for (const mode of ['PRIVATE_RESEARCH', 'PUBLIC_COMMERCIAL'] as const) {
    assert.equal(classify('ALPACA_BARS', 'PERSIST', mode).allowed, false);
  }
});

test('the CLI asks the rights gate before the keys, writes no database, and prints no key', () => {
  const src = readFileSync(join(__dirname, '..', 'tools', 'research', 'alpacaBars.ts'), 'utf8');
  assert.ok(src.indexOf('mayOperateConnector(') < src.indexOf('alpacaCredentials(process.env)'));
  assert.doesNotMatch(src, /persistence|supabase|recordSignal/i);
  assert.doesNotMatch(src, /console\.\w+\([^)]*creds(?!\.missing)/);
  assert.match(src, /timestampMarks: 'OPEN'/);
  assert.match(src, /preflightBars\(symbol, csv, 'OPEN'\)/);
  // A failed symbol's partial bars are not written as though complete.
  const failedBranch = src.slice(src.indexOf("res.status !== 'OK'"), src.indexOf('alpacaBarsToCsv(res.bars)'));
  assert.match(failedBranch, /continue;/);
  assert.doesNotMatch(failedBranch, /writeFileSync/);
});
