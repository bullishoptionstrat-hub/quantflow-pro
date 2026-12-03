import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dailyLockReasons, dailyLockRiskCheck, STOP_OUT_LOCK, type DayState } from '../src/oms/dailyLock';
import { PaperOms, type OrderRequest } from '../src/oms/paperOms';

const clear: DayState = { stopOuts: 0, realizedLoss: 0, attempts: 0 };
const none = { lossLimit: null, maxAttempts: null };

test('the stop-out constant and comparisons match the ticket rule', () => {
  const src = readFileSync(join(__dirname, '../../frontend/lib/tradeTicket.ts'), 'utf8');
  assert.match(src, new RegExp(`export const STOP_OUT_LOCK = ${STOP_OUT_LOCK}\\b`));
  assert.match(src, /stopOutsToday >= STOP_OUT_LOCK/);
  assert.match(src, /realizedLoss >= plan\.lossLimit/);
  assert.match(src, /attempts >= plan\.maxAttempts/);
});

test('stop-outs lock at the constant, not before', () => {
  assert.deepEqual(dailyLockReasons({ ...clear, stopOuts: STOP_OUT_LOCK - 1 }, none), []);
  assert.equal(dailyLockReasons({ ...clear, stopOuts: STOP_OUT_LOCK }, none).length, 1);
});

test('loss limit and attempts lock at equality', () => {
  const lim = { lossLimit: 500, maxAttempts: 3 };
  assert.deepEqual(dailyLockReasons({ stopOuts: 0, realizedLoss: 499.99, attempts: 2 }, lim), []);
  assert.equal(dailyLockReasons({ stopOuts: 0, realizedLoss: 500, attempts: 2 }, lim).length, 1);
  assert.equal(dailyLockReasons({ stopOuts: 0, realizedLoss: 0, attempts: 3 }, lim).length, 1);
});

test('unwritten limits add no check', () => {
  assert.deepEqual(dailyLockReasons({ stopOuts: 1, realizedLoss: 1e9, attempts: 1e6 }, none), []);
});

test('an unknown day or unknown loss under a written limit refuses', () => {
  assert.equal(dailyLockReasons(null, none).length, 1);
  assert.equal(dailyLockReasons({ ...clear, realizedLoss: null }, { lossLimit: 100, maxAttempts: null }).length, 1);
  assert.deepEqual(dailyLockReasons({ ...clear, realizedLoss: null }, none), []);
});

test('the OMS rejects a locked entry and never an exit', () => {
  const day: DayState = { stopOuts: 2, realizedLoss: 0, attempts: 0 };
  const oms = new PaperOms(dailyLockRiskCheck(() => day, none, (r) => r.tag === 'entry'));
  const base: OrderRequest = { clientId: 'a', symbol: 'SPY', side: 'BUY', kind: 'MARKET', qty: 1, price: null, tag: 'entry' };
  const e = oms.submit(base, 1);
  assert.ok(e.ok && e.order.state === 'REJECTED' && /DAILY_LOCK/.test(e.order.reason ?? ''));
  const x = oms.submit({ ...base, clientId: 'b', side: 'SELL', tag: 'exit' }, 2);
  assert.ok(x.ok && x.order.state === 'ACCEPTED');
});

test('the check reads the day at the submission instant', () => {
  const seen: number[] = [];
  const check = dailyLockRiskCheck((at) => { seen.push(at); return clear; }, none, () => true);
  check({ clientId: 'a', symbol: 'SPY', side: 'BUY', kind: 'MARKET', qty: 1, price: null, tag: '' }, 42);
  assert.deepEqual(seen, [42]);
});
