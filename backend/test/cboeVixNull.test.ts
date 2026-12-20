/**
 * An unavailable VIX is null and "unavailable", never 0.
 *
 * Production logged `[cboe] Updated — VIX: 0.00 | P/C Ratio: unavailable
 * (HTTP 403 — AccessDenied …)` every five minutes. The put/call half had been
 * made honest; the VIX half of the same object still wrote a failed tenor as 0
 * behind a bare `catch`, so the log, `/api/macro/vix` and the `cboe_update`
 * socket event all stated a volatility index of zero, and `/api/health` said
 * `cboe: connected` while every request was refused.
 *
 * These drive the real connector with axios stubbed, the way
 * `deadSources.test.ts` drives the put/call block.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';

const VIX_KEYS = ['vix', 'vix9d', 'vix3m', 'vix6m', 'vix1y', 'vxn'] as const;

function denied() {
  const err: any = new Error('Request failed with status code 403');
  err.response = { status: 403, data: '<Error><Code>AccessDenied</Code></Error>' };
  err.isAxiosError = true;
  return err;
}

const PCR_ROW = { data: { data: [{
  equity_put_call_ratio: '0.71', index_put_call_ratio: '1.35',
  total_put_call_ratio: '0.88', equity_call_volume: '100',
  equity_put_volume: '71', index_call_volume: '20',
  index_put_volume: '27', total_volume: '218',
}] } };

/**
 * `vix`: how each VIX quote answers — a price, 'deny', or 'empty' (200 with no
 * price). `pcr`: 'ok' or 'deny'.
 */
function loadCboe(vix: (symbol: string) => number | 'deny' | 'empty', pcr: 'ok' | 'deny') {
  const get = async (url: string) => {
    if (url.includes('options_volume.json')) {
      if (pcr === 'deny') throw denied();
      return PCR_ROW;
    }
    const symbol = url.split('/').pop()!.replace('.json', '');
    const v = vix(symbol);
    if (v === 'deny') throw denied();
    if (v === 'empty') return { data: { data: {} } };
    return { data: { data: { current_price: v } } };
  };
  const stub = { default: { get }, get };
  const resolved = require.resolve('../src/ingestion/connectors/cboe');
  const axiosPath = require.resolve('axios');
  delete require.cache[resolved];
  const realAxios = require.cache[axiosPath];
  require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: stub } as any;
  try {
    return require(resolved);
  } finally {
    if (realAxios) require.cache[axiosPath] = realAxios;
    else delete require.cache[axiosPath];
    delete require.cache[resolved];
  }
}

async function run(mod: any) {
  const lines: string[] = [];
  const health: any[] = [];
  const { log, error } = console;
  console.log = (...a: any[]) => { lines.push(a.join(' ')); };
  console.error = (...a: any[]) => { lines.push(a.join(' ')); };
  mod.onCBOEHealth((h: any) => health.push(h));
  try {
    await mod.startCBOE();
  } finally {
    console.log = log;
    console.error = error;
  }
  return { d: mod.getCBOEData(), lines, health };
}

test('every VIX tenor refused: each is null, the reason is kept, the log says unavailable', async () => {
  const { d, lines } = await run(loadCboe(() => 'deny', 'deny'));
  for (const k of VIX_KEYS) assert.equal(d[k], null, `${k} must be null, not 0`);
  assert.match(d.vixUnavailable, /403/);
  assert.match(d.vixUnavailable, /AccessDenied/);
  // One reason, all six tenors named once — not the same 403 six times.
  assert.equal(d.vixUnavailable.match(/403/g)!.length, 1);
  for (const k of VIX_KEYS) assert.match(d.vixUnavailable, new RegExp(`\\b${k}\\b`));

  const line = lines.find((l) => l.startsWith('[cboe] Updated'))!;
  assert.ok(line, 'the status line is still printed');
  assert.match(line, /VIX: unavailable \(/);
  assert.doesNotMatch(line, /VIX: 0\.00/);
});

test('a 200 with no price is unavailable too, not 0', async () => {
  const { d } = await run(loadCboe((s) => (s === '_VIX' ? 'empty' : 15), 'ok'));
  assert.equal(d.vix, null);
  assert.equal(d.vix3m, 15);
  assert.match(d.vixUnavailable, /_VIX\.json carried no positive current_price/);
  assert.doesNotMatch(d.vixUnavailable, /vix3m/);
});

test('a zero or negative price is not a reading', async () => {
  const { d } = await run(loadCboe((s) => (s === '_VIX' ? 0 : s === '_VXN' ? -1 : 14), 'ok'));
  assert.equal(d.vix, null);
  assert.equal(d.vxn, null);
  assert.equal(d.vix9d, 14);
});

test('everything answering: numbers, no reason, a plain log line', async () => {
  const { d, lines, health } = await run(loadCboe(() => 14.92, 'ok'));
  for (const k of VIX_KEYS) assert.equal(d[k], 14.92);
  assert.equal(d.vixUnavailable, undefined);
  assert.match(lines.find((l) => l.startsWith('[cboe] Updated'))!, /VIX: 14\.92 \| P\/C Ratio: 0\.88/);
  assert.deepEqual(health.at(-1), { ok: true });
});

// ─── /api/health ────────────────────────────────────────────────────────────

test('nothing answered: health is an error, carrying the vendor\'s words', async () => {
  const { health } = await run(loadCboe(() => 'deny', 'deny'));
  const h = health.at(-1);
  assert.equal(h.ok, false);
  assert.match(h.reason, /VIX tenors unavailable — .*403/);
  assert.match(h.reason, /put\/call unavailable — .*403/);
});

test('VIX arriving while put/call is refused: connected and degraded, not down', async () => {
  const { health } = await run(loadCboe(() => 16, 'deny'));
  const h = health.at(-1);
  assert.equal(h.ok, true);
  assert.equal(h.degraded, true);
  assert.match(h.reason, /put\/call unavailable/);
  assert.doesNotMatch(h.reason, /VIX tenors/);
});

test('put/call arriving while every VIX tenor is refused: degraded, naming the VIX', async () => {
  const { health } = await run(loadCboe(() => 'deny', 'ok'));
  const h = health.at(-1);
  assert.equal(h.ok, true);
  assert.equal(h.degraded, true);
  assert.match(h.reason, /VIX tenors unavailable/);
});

test('the ingestion pipeline routes Cboe health to /api/health', () => {
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../src/ingestion/index.ts'), 'utf8');
  const at = src.indexOf('onCBOEHealth((h)');
  assert.ok(at > 0, 'onCBOEHealth must be wired in startIngestion');
  const block = src.slice(at, at + 700);
  assert.match(block, /sources\['cboe'\] = 'error'/);
  assert.match(block, /sourceErrors\['cboe'\] = /);
  assert.match(block, /connectorNotes\['cboe'\] = h\.reason/);
});

// ─── /api/macro/vix ─────────────────────────────────────────────────────────

test('/api/macro/vix publishes null and vixUnavailable, never 0', async () => {
  const mod = loadCboe(() => 'deny', 'deny');
  await run(mod);
  // The route imports the connector by path; seat this loaded instance there.
  const connPath = require.resolve('../src/ingestion/connectors/cboe');
  const routePath = require.resolve('../src/routes/macro');
  delete require.cache[routePath];
  require.cache[connPath] = { id: connPath, filename: connPath, loaded: true, exports: mod } as any;
  try {
    const router = require(routePath).default;
    const app = express();
    app.use('/api/macro', router);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/macro/vix`);
      assert.equal(res.status, 200);
      const body: any = await res.json();
      for (const k of VIX_KEYS) assert.equal(body[k], null, `${k} on the wire must be null`);
      assert.match(body.vixUnavailable, /403/);
      assert.equal(body.putCallRatioEquity, null);
    } finally {
      server.close();
    }
  } finally {
    delete require.cache[connPath];
    delete require.cache[routePath];
  }
});
