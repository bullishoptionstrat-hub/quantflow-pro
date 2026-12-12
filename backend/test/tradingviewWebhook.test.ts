/**
 * TradingView webhook → ticket prefill: the versioned adapter, deduplication,
 * and the route's order of checks (configured → secret → payload).
 *
 * The route is driven through a real express server on port 0, because the
 * claim is about what a caller without the secret can learn, and that is a
 * property of the HTTP answers rather than of a function.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TradingViewInbox, TV_ADAPTER_VERSION, TV_DEDUP_WINDOW_MS, TV_INBOX_MAX,
  normalizeSymbol, normalizeTradingViewAlert,
} from '../src/webhooks/tradingview';
import { TV_MIN_SECRET_LENGTH, createTradingViewRouter, secretMatches, webhookSecretState } from '../src/routes/tradingview';

const SECRET = 'x'.repeat(TV_MIN_SECRET_LENGTH);
const good = (o: Record<string, unknown> = {}) => ({
  v: 1, secret: SECRET, symbol: 'CME_MINI:MES1!', side: 'LONG', entry: 5900.25, stop: '5890', target: 5925, time: '2026-12-08T14:31:00Z', ...o,
});

describe('the adapter', () => {
  test('a well-formed v1 alert normalizes, and the secret is not carried', () => {
    const n = normalizeTradingViewAlert(good());
    assert.ok(n.ok);
    assert.equal(n.alert.adapterVersion, TV_ADAPTER_VERSION);
    assert.equal(n.alert.symbol, 'MES');
    assert.equal(n.alert.rawSymbol, 'CME_MINI:MES1!');
    assert.equal(n.alert.stop, 5890, 'a numeric string is read as a number');
    assert.match(n.alert.id, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(n.alert).includes(SECRET));
  });

  const refusals: [string, Record<string, unknown>, RegExp][] = [
    ['an unknown version', { v: 2 }, /^v:/],
    ['no version', { v: undefined }, /^v:/],
    ['an unknown field', { qty: 3 }, /^qty: unknown field/],
    ['no side', { side: 'BUY' }, /^side:/],
    ['a non-numeric entry', { entry: '59oo' }, /^entry:/],
    ['an infinite target', { target: Infinity }, /^target:/],
    ['a placeholder left unsubstituted', { entry: '{{close}}' }, /^entry:/],
    ['a hex string that Number() would read', { entry: '0x1F' }, /^entry:/],
    ['an empty string that Number() would read as 0', { stop: ' ' }, /^stop:/],
    ['a LONG stop above entry', { stop: 5901 }, /stop < entry < target/],
    ['SHORT prices on a LONG side', { side: 'SHORT' }, /target < entry < stop/],
    ['a zero price', { stop: 0, entry: 1, target: 2 }, /above zero/],
    ['no symbol', { symbol: '' }, /^symbol:/],
    ['a setup label that is not text', { setup: 7 }, /^setup:/],
    ['an overlong alertId', { alertId: 'a'.repeat(101) }, /^alertId:/],
  ];
  for (const [name, o, re] of refusals) {
    test(`refused: ${name}`, () => {
      const body = good(o);
      for (const [k, v] of Object.entries(o)) if (v === undefined) delete (body as Record<string, unknown>)[k];
      const n = normalizeTradingViewAlert(body);
      assert.equal(n.ok, false);
      if (!n.ok) assert.ok(n.refusals.some((x) => re.test(x)), n.refusals.join(' | '));
    });
  }

  test('a body that is not an object is refused', () => {
    for (const b of [null, [], 'x', 3]) assert.equal(normalizeTradingViewAlert(b).ok, false);
  });

  test('symbols: the exchange prefix and continuous suffix go; anything unreadable is empty', () => {
    assert.equal(normalizeSymbol('AMEX:SPY'), 'SPY');
    assert.equal(normalizeSymbol('es1!'), 'ES');
    assert.equal(normalizeSymbol('CME_MINI:NQ2!'), 'NQ');
    assert.equal(normalizeSymbol('BRK.B'), 'BRK.B');
    assert.equal(normalizeSymbol('SPY QQQ'), '');
    assert.equal(normalizeSymbol('X:ABCDEFGHIJKL'), '');
  });

  test('the id changes with each priced field and with time, and not with the secret', () => {
    const id = (o: Record<string, unknown>) => { const n = normalizeTradingViewAlert(good(o)); assert.ok(n.ok); return n.alert.id; };
    const base = id({});
    for (const o of [{ entry: 5900.5 }, { stop: 5889 }, { target: 5926 }, { side: 'SHORT', stop: 5910, target: 5880 }, { symbol: 'MNQ1!' }, { time: 'later' }, { alertId: 'a1' }, { setup: 'x' }]) {
      assert.notEqual(id(o), base, JSON.stringify(o));
    }
    assert.equal(id({ secret: 'y'.repeat(30) }), base);
  });
});

describe('the inbox', () => {
  test('the same alert twice is one alert; a re-fire after the window is new', () => {
    const box = new TradingViewInbox();
    assert.equal(box.receive(good(), 1_000).status, 'ACCEPTED');
    assert.equal(box.receive(good(), 2_000).status, 'DUPLICATE');
    assert.equal(box.list().length, 1);
    assert.equal(box.receive(good(), 1_000 + TV_DEDUP_WINDOW_MS).status, 'ACCEPTED');
    assert.deepEqual(box.counts, { accepted: 2, duplicates: 1, refused: 0 });
  });

  test('newest first, bounded, and a refusal is counted and stores nothing', () => {
    const box = new TradingViewInbox();
    for (let i = 0; i < TV_INBOX_MAX + 5; i++) box.receive(good({ time: `t${i}` }), i);
    const l = box.list();
    assert.equal(l.length, TV_INBOX_MAX);
    assert.equal(l[0]!.alertTime, `t${TV_INBOX_MAX + 4}`);
    assert.equal(box.receive(good({ v: 9 }), 99_999).status, 'REFUSED');
    assert.equal(box.list().length, TV_INBOX_MAX);
    assert.equal(box.counts.refused, 1);
  });
});

describe('the secret', () => {
  test('unset or short is off, with the variable named', () => {
    const a = webhookSecretState(undefined), b = webhookSecretState('short'), c = webhookSecretState(SECRET);
    assert.equal(a.enabled, false); assert.equal(b.enabled, false); assert.equal(c.enabled, true);
    if (!a.enabled) assert.match(a.reason, /TRADINGVIEW_WEBHOOK_SECRET is not set/);
    if (!b.enabled) assert.match(b.reason, new RegExp(`shorter than ${TV_MIN_SECRET_LENGTH}`));
    assert.equal(webhookSecretState(' '.repeat(30)).enabled, false);
  });
  test('comparison accepts only the exact text', () => {
    assert.equal(secretMatches(SECRET, SECRET), true);
    for (const g of [undefined, null, 5, '', SECRET + 'x', SECRET.slice(1), SECRET.toUpperCase()]) assert.equal(secretMatches(SECRET, g), false);
  });
});

describe('the route', () => {
  let server: Server;
  let base = '';
  let clock = 0;
  let inbox: TradingViewInbox;
  const saved = process.env.TRADINGVIEW_WEBHOOK_SECRET;

  before(async () => {
    const app = express();
    app.use('/hook', (req, res, next) => createTradingViewRouter(inbox, () => clock)(req, res, next));
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });
  after(async () => {
    if (saved === undefined) delete process.env.TRADINGVIEW_WEBHOOK_SECRET; else process.env.TRADINGVIEW_WEBHOOK_SECRET = saved;
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => { inbox = new TradingViewInbox(); clock = Date.UTC(2026, 11, 8, 14, 31); process.env.TRADINGVIEW_WEBHOOK_SECRET = SECRET; });

  const post = (body: unknown, type = 'application/json') => fetch(base, { method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  test('off when no secret is configured: 503 naming the variable, and nothing stored', async () => {
    delete process.env.TRADINGVIEW_WEBHOOK_SECRET;
    const r = await post(good());
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as { error: string }).error, /TRADINGVIEW_WEBHOOK_SECRET/);
    assert.equal(inbox.list().length, 0);
  });

  test('without the secret a caller learns nothing about the payload', async () => {
    for (const body of [good({ secret: 'wrong'.repeat(6) }), good({ secret: undefined }), { v: 9, side: 'x' }]) {
      const r = await post(body);
      assert.equal(r.status, 401);
      assert.deepEqual(await r.json(), { error: 'Unauthorized' });
    }
    assert.equal(inbox.counts.refused, 0, 'an unauthenticated body is never normalized');
    assert.equal(inbox.list().length, 0);
  });

  test('accepted (202), duplicate (200), refused with reasons (422)', async () => {
    const a = await post(good());
    assert.equal(a.status, 202);
    const id = ((await a.json()) as { id: string }).id;
    const d = await post(good());
    assert.equal(d.status, 200);
    assert.deepEqual(await d.json(), { status: 'DUPLICATE', id });
    const x = await post(good({ stop: 6000 }));
    assert.equal(x.status, 422);
    assert.match(((await x.json()) as { refusals: string[] }).refusals.join(' '), /stop < entry < target/);
  });

  test('TradingView\'s text/plain body is read; a body that is not JSON is a 400 in JSON', async () => {
    assert.equal((await post(JSON.stringify(good({ time: 'plain' })), 'text/plain')).status, 202);
    const bad = await post('not json {', 'text/plain');
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /not a JSON object/);
  });

  test('the alert list needs a session', async () => {
    assert.equal((await fetch(`${base}/alerts`)).status, 401);
  });

  test('what the inbox holds never contains the secret', async () => {
    await post(good({ setup: 'ORB' }));
    assert.ok(!JSON.stringify(inbox.list()).includes(SECRET));
  });
});

test('the secret is declared in the Blueprint as a secret, mounted ahead of the global parser, and absent from fly.toml', () => {
  const root = join(__dirname, '..', '..');
  assert.match(readFileSync(join(root, 'render.yaml'), 'utf8'), /- key: TRADINGVIEW_WEBHOOK_SECRET\n\s+sync: false/);
  assert.doesNotMatch(readFileSync(join(root, 'backend', 'fly.toml'), 'utf8'), /TRADINGVIEW_WEBHOOK_SECRET/);
  const server = readFileSync(join(root, 'backend', 'src', 'server.ts'), 'utf8');
  const mount = server.indexOf("app.use('/api/webhooks/tradingview'");
  assert.ok(mount > 0);
  assert.ok(mount < server.indexOf("app.use(express.json({ limit: '1mb' }));"), 'mounted before the global JSON parser');
  assert.match(server.slice(mount, server.indexOf('\n', mount)), /rateLimiter\(\d+, 60_000, 'tradingview'\)/);
});

test('the frontend reads the alert the backend publishes, field for field', () => {
  const root = join(__dirname, '..', '..');
  const fields = (src: string, name: string) => {
    const m = src.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`));
    assert.ok(m, `${name} found`);
    return [...m[1]!.matchAll(/^\s+(\w+)\??:/gm)].map((x) => x[1]!).sort();
  };
  const back = fields(readFileSync(join(root, 'backend', 'src', 'webhooks', 'tradingview.ts'), 'utf8'), 'TvAlert');
  const front = fields(readFileSync(join(root, 'frontend', 'lib', 'tvAlert.ts'), 'utf8'), 'TvAlert');
  assert.deepEqual(front, back);
  const route = readFileSync(join(root, 'backend', 'src', 'routes', 'tradingview.ts'), 'utf8');
  const body = fields(readFileSync(join(root, 'frontend', 'lib', 'tvAlert.ts'), 'utf8'), 'TvAlertsBody');
  for (const k of body) assert.match(route, new RegExp(`\\b${k}\\b`), `the route publishes ${k}`);
});
