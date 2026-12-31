import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleDailySymbol, historyAccess, validateHistory } from '../src/market/researchHistory';
import { boardQuote } from '../src/market/boardQuote';
import { quoteClock } from '../src/ingestion/connectors/twelveData';

const row = {
  symbol: 'PLTR',
  price: 212.92,
  change: 1.48,
  changePct: 2.11,
  volume: null,
  timestamp: 123,
  source: 'twelvedata' as const,
};

test('a single reference close accounts for both fields, otherwise withhold contradictory changes', () => {
  const fixed = boardQuote({ ...row, previousClose: 208.53 });
  assert.equal(fixed.change?.toFixed(2), '4.39');
  assert.equal(fixed.changePct?.toFixed(2), '2.11');
  assert.equal(boardQuote(row).changeBasis, 'conflict');
  assert.equal(boardQuote(row).changePct, null);
  assert.equal(boardQuote({ ...row, change: 4.39 }).changeBasis, 'vendor');
  assert.equal(boardQuote({ ...row, change: null, changePct: null }).change, null);
  assert.equal(quoteClock(null), 'receipt');
  assert.equal(quoteClock(1700000000), 'vendor');
});

test('futures roots must never resolve to unrelated US stocks', () => {
  for (const symbol of ['ES', 'NQ', 'GC', 'SI', 'ES=F', 'NQ1!', ['SPY']])
    assert.equal(eligibleDailySymbol(symbol), false);
  assert.equal(eligibleDailySymbol('SPY'), true);
});
test('private history is explicitly entitled to one user and has its own budget', () => {
  const env = {
    BUSINESS_MODE: 'PRIVATE_RESEARCH',
    MARKET_HISTORY_KEY: 'history',
    MARKET_HISTORY_USER_ID: 'owner',
  };
  assert.equal(historyAccess('owner', env), true);
  assert.equal(historyAccess('someone', env), false);
  assert.equal(historyAccess(undefined, {}), false);
  assert.equal(historyAccess('owner', { ...env, BUSINESS_MODE: 'PUBLIC_COMMERCIAL' }), false);
  assert.equal(historyAccess('owner', { ...env, TWELVE_DATA_API_KEY: 'history' }), false);
});
test('refuse wrong instruments, incomplete or invalid rows and preserve absent volume', () => {
  const meta = { symbol: 'SPY', interval: '1day', currency: 'USD', exchange_timezone: 'America/New_York' };
  const one = { datetime: '2026-12-29', open: '7', high: '9', low: '6', close: '8' };
  const parse = (values: unknown[]) => validateHistory({ meta, values }, 'SPY', '2026-12-29');
  assert.equal(parse([one])[0].volume, null);
  assert.throws(() => validateHistory({ meta, values: [one] }, 'QQQ', '2026-12-29'));
  for (const wrong of [{ low: '8' }, { close: '8xx' }, { datetime: '2026-12-30' }, { volume: -1 }]) {
    assert.throws(() => parse([{ ...one, ...wrong }]));
  }
  assert.throws(() => parse([one, one]));
});
