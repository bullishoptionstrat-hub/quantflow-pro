/**
 * Tradier as a second grader mark source, registered on evidence: the REST
 * quote is parsed only with a positive `last` and a usable `trade_date`, and
 * `markSources` registers Tradier only after this process has parsed one.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseTradierQuotes, ingestTradierQuotes, noteTradierQuoteFailure, tradierQuoteObserved,
  tradierQuoteHealth, getTradierMark, resetTradierQuotesForTest, startTradierQuotes, TRADIER_QUOTE_POLL_MS,
} from '../src/ingestion/tradierQuotes';
import { registeredMarkSources, resolveMark, markSourceStandings, markRightsClass } from '../src/ingestion/markSources';

const T = Date.parse('2026-12-24T18:00:00Z');
beforeEach(() => resetTradierQuotesForTest());
afterEach(() => resetTradierQuotesForTest());

test('a row is priced only with a positive last and a usable trade_date; everything else is named', () => {
  const one = parseTradierQuotes({ quotes: { quote: { symbol: 'spy', last: 600.5, trade_date: T } } });
  assert.deepEqual([...one.priced], [['SPY', { price: 600.5, asOf: T }]]);
  const many = parseTradierQuotes({ quotes: {
    quote: [
      { symbol: 'QQQ', last: 520, trade_date: T / 1000 },
      { symbol: 'NVDA', last: 0, trade_date: T },
      { symbol: 'AAPL', last: '230', trade_date: T },
      { symbol: 'TSLA', last: 400 },
      { symbol: 'AMD', last: 150, trade_date: 0 },
      { symbol: 'META', last: Number.NaN, trade_date: T },
      { last: 1, trade_date: T },
    ],
    unmatched_symbols: { symbol: 'XYZ' },
  } });
  assert.deepEqual([...many.priced], [['QQQ', { price: 520, asOf: T }]], 'a stamp in seconds is read as seconds');
  assert.match(many.refused.NVDA!, /no positive last/);
  assert.match(many.refused.AAPL!, /no positive last/, 'a string is not a price');
  assert.match(many.refused.TSLA!, /cannot date/);
  assert.match(many.refused.AMD!, /cannot date/);
  assert.match(many.refused.META!, /no positive last/);
  assert.match(many.refused['(no symbol)']!, /without a symbol/);
  assert.equal(many.refused.XYZ, 'unmatched symbol');
  assert.equal(parseTradierQuotes({ quotes: 'null' }).priced.size, 0);
  assert.equal(parseTradierQuotes(null).priced.size, 0);
});

test('the observation latch: nothing observed until a dated price is parsed, and a later failure does not unset it', () => {
  assert.equal(tradierQuoteHealth().state, 'NOT_STARTED');
  ingestTradierQuotes({ quotes: { quote: { symbol: 'SPY', last: 0, trade_date: T } } }, T + 1);
  assert.equal(tradierQuoteObserved(), false);
  assert.equal(tradierQuoteHealth().state, 'WAITING');
  ingestTradierQuotes({ quotes: { quote: { symbol: 'SPY', last: 600, trade_date: T } } }, T + 2);
  assert.equal(tradierQuoteObserved(), true);
  const h = tradierQuoteHealth();
  assert.equal(h.state, 'OBSERVED'); assert.equal(h.firstObservedAt, T + 2); assert.deepEqual(h.priced, ['SPY']); assert.equal(h.polls, 2);
  noteTradierQuoteFailure(new Error('socket hang up'), T + 3);
  assert.equal(tradierQuoteHealth().state, 'ERROR');
  assert.equal(tradierQuoteObserved(), true, 'the latch records that a price was returned, which a later failure does not undo');
  assert.deepEqual(getTradierMark('spy'), { price: 600, asOf: T }, 'the cached mark keeps its own stamp');
  ingestTradierQuotes({ quotes: { quote: { symbol: 'SPY', last: 0, trade_date: T } } }, T + 4);
  assert.equal(tradierQuoteHealth().state, 'OBSERVED');
  assert.equal(tradierQuoteHealth().firstObservedAt, T + 2, 'the first observation is not overwritten');
  ingestTradierQuotes({ quotes: { quote: { symbol: 'SPY', last: 601, trade_date: T + 60_000 } } }, T + 6);
  assert.equal(tradierQuoteHealth().firstObservedAt, T + 2, 'not even by a later price');
  assert.deepEqual(getTradierMark('SPY'), { price: 601, asOf: T + 60_000 });
});

test('the registry holds Tradier out until it has returned a price, then ranks it above Twelve Data', () => {
  assert.deepEqual(registeredMarkSources(), ['twelvedata']);
  const before = markSourceStandings({ TRADIER_TOKEN: 'x', TWELVE_DATA_API_KEY: 'y' }, 'PRIVATE_RESEARCH');
  const tr = before.find((s) => s.source === 'tradier')!;
  assert.equal(tr.observed, false); assert.equal(tr.usable, false);
  assert.match(tr.reason, /has not returned a dated price in this process/);
  assert.equal(before.find((s) => s.source === 'twelvedata')!.observed, true);
  assert.notEqual(resolveMark('SPY', 'PRIVATE_RESEARCH')?.source, 'tradier');

  ingestTradierQuotes({ quotes: { quote: [{ symbol: 'SPY', last: 600, trade_date: T }] } }, T + 5);
  assert.deepEqual(registeredMarkSources(), ['tradier', 'twelvedata']);
  const m = resolveMark('SPY', 'PRIVATE_RESEARCH');
  assert.deepEqual(m, { price: 600, source: 'tradier', rightsClass: 'PERMITTED', asOf: T });
  const after = markSourceStandings({ TRADIER_TOKEN: 'x', TWELVE_DATA_API_KEY: 'y' }, 'PRIVATE_RESEARCH');
  assert.equal(after[0]!.source, 'tradier', 'PERMITTED ranks first');
  assert.equal(after[0]!.usable, true);
  // An unobserved symbol falls through to the next source, not to a guess.
  assert.notEqual(resolveMark('NVDA', 'PRIVATE_RESEARCH')?.source, 'tradier');
  assert.equal(markRightsClass('tradier', 'PRIVATE_RESEARCH'), 'PERMITTED');
});

test('restart recovery can still resolve a Tradier-priced row before this process has observed a quote', () => {
  // The gate is about pricing new marks, not about forgetting the standing of old ones.
  assert.equal(tradierQuoteObserved(), false);
  assert.equal(markRightsClass('tradier', 'PRIVATE_RESEARCH'), 'PERMITTED');
});

test('the poller asks the quotes endpoint once at start, single-flight, every minute, and releases the event loop', async () => {
  const calls: [string, Record<string, string>][] = [];
  const t = startTradierQuotes(async (path, params) => {
    calls.push([path, params]);
    return { quotes: { quote: { symbol: 'QQQ', last: 520, trade_date: T } } };
  }, ['SPY', 'QQQ']);
  try {
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [['/v1/markets/quotes', { symbols: 'SPY,QQQ' }]]);
    assert.equal(tradierQuoteObserved(), true);
    assert.equal(t.hasRef(), false);
    assert.equal(TRADIER_QUOTE_POLL_MS, 60_000);
  } finally { clearInterval(t); }
  const failing = startTradierQuotes(async () => { throw new Error('HTTP 401'); }, ['SPY']);
  try {
    await new Promise((r) => setImmediate(r));
    assert.equal(tradierQuoteHealth().state, 'ERROR');
    assert.match(tradierQuoteHealth().lastError!, /401/);
  } finally { clearInterval(failing); }
});

test('the pipeline starts the poller only with a token, and /api/health carries what it observed', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'ingestion', 'index.ts'), 'utf8');
  const start = src.indexOf('function startTradierIngestion');
  const noToken = src.indexOf('if (!TRADIER_TOKEN)', start);
  const poll = src.indexOf('startTradierQuotes(tradierGet, WATCHED_SYMBOLS)', start);
  assert.ok(start > 0 && noToken > start && poll > noToken, 'started after the no-token return');
  assert.match(src, /tradierQuotes: tradierQuoteHealth\(\)/);
});
