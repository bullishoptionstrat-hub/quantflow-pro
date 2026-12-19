/**
 * POST /api/webhook/tradingview and GET .../recent, driven over HTTP against
 * the real router, plus the `tradingview/v1` adapter and the dedup inbox.
 *
 * The claims: no secret configured is a 503 naming the variable; any failure
 * to authenticate is the same bare 401; validation is by name and only after
 * the secret matched; an absent optional field is null, never 0; a retry is a
 * duplicate and two distinct alerts never collapse; the list is behind a
 * session; and nothing here can reach an order, a gate or the recorder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import express, { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import { createTradingViewRouter, secretMatches, TRADINGVIEW_MAX_BYTES } from '../src/routes/tradingview';
import { normalizeTradingViewAlert, resolveSymbol, TRADINGVIEW_SYMBOLS, type TradingViewIdea } from '../src/tradingview/adapter';
import { TradingViewInbox, dedupKey } from '../src/tradingview/inbox';

// Assembled at run time so this file contributes no credential-shaped literal.
const SECRET = ['tv', 'test', 'shared', 'value', '0123'].join('-');
const ROOT = join(__dirname, '..', '..');

const ALERT = { ticker: 'CME_MINI:ES1!', signal: 'buy', entry: 5000.25, stop: 4990, tp: 5030, timeframe: '5', time: '2026-11-09T15:05:00Z' };

type Res = { status: number; json: any };

async function withServer<T>(opts: Parameters<typeof createTradingViewRouter>[0], fn: (url: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use('/api/webhook/tradingview', createTradingViewRouter(opts));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}/api/webhook/tradingview`);
  } finally { server.close(); }
}

async function send(url: string, body: string, contentType = 'application/json'): Promise<Res> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': contentType }, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

function withSecret<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.TRADINGVIEW_WEBHOOK_SECRET;
  if (value === undefined) delete process.env.TRADINGVIEW_WEBHOOK_SECRET; else process.env.TRADINGVIEW_WEBHOOK_SECRET = value;
  return fn().finally(() => { if (prev === undefined) delete process.env.TRADINGVIEW_WEBHOOK_SECRET; else process.env.TRADINGVIEW_WEBHOOK_SECRET = prev; });
}

const allow: RequestHandler = (_req, _res, next) => next();

// ---- auth --------------------------------------------------------------------

test('secret unset: 503 naming the variable, and nothing is received', async () => {
  const inbox = new TradingViewInbox();
  await withSecret(undefined, () => withServer({ inbox }, async (url) => {
    const r = await send(url, JSON.stringify({ ...ALERT, secret: SECRET }));
    assert.equal(r.status, 503);
    assert.match(r.json.error, /^TRADINGVIEW_WEBHOOK_SECRET is not set/);
  }));
  await withSecret('   ', () => withServer({ inbox }, async (url) => {
    assert.equal((await send(url, JSON.stringify({ ...ALERT, secret: '   ' }))).status, 503);
  }));
  assert.equal(inbox.recent().length, 0);
});

test('a secret shorter than 16 characters is a configuration refusal, not a weak lock', async () => {
  await withSecret('short-secret', () => withServer({}, async (url) => {
    const r = await send(url, JSON.stringify({ ...ALERT, secret: 'short-secret' }));
    assert.equal(r.status, 503);
    assert.match(r.json.error, /TRADINGVIEW_WEBHOOK_SECRET.*shorter than 16/);
  }));
});

test('wrong, missing, mistyped or unparseable: the same bare 401, which says nothing about which check failed', async () => {
  const inbox = new TradingViewInbox();
  await withSecret(SECRET, () => withServer({ inbox }, async (url) => {
    const bodies = [
      JSON.stringify({ ...ALERT, secret: SECRET + 'x' }),
      JSON.stringify({ ...ALERT, secret: SECRET.slice(0, -1) }),
      JSON.stringify({ ...ALERT }),
      JSON.stringify({ ...ALERT, secret: 12345 }),
      JSON.stringify([ALERT]),
      'ES1! buy 5000',
      // An invalid alert with a wrong secret must not get validation reasons.
      JSON.stringify({ ticker: 'NOPE', secret: 'wrong' }),
    ];
    for (const b of bodies) {
      const r = await send(url, b, b.startsWith('{') || b.startsWith('[') ? 'application/json' : 'text/plain');
      assert.equal(r.status, 401, b);
      assert.deepEqual(r.json, { error: 'Unauthorized' });
    }
  }));
  assert.equal(inbox.recent().length, 0);
  assert.equal(inbox.counts.unauthorized, 7);
});

test('the right secret is accepted, from application/json or text/plain, and is never stored or echoed', async () => {
  const inbox = new TradingViewInbox();
  await withSecret(SECRET, () => withServer({ inbox, auth: allow }, async (url) => {
    const r = await send(url, JSON.stringify({ ...ALERT, secret: SECRET }));
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ACCEPTED');
    assert.equal(r.json.duplicate, false);
    const r2 = await send(url, JSON.stringify({ ...ALERT, time: '2026-11-09T15:10:00Z', secret: SECRET }), 'text/plain');
    assert.equal(r2.status, 200);
    assert.equal(r2.json.status, 'ACCEPTED');
    const list = await (await fetch(`${url}/recent`)).text();
    assert.ok(!list.includes(SECRET), 'the secret reached the list');
    assert.ok(!JSON.stringify(r.json).includes(SECRET));
  }));
  assert.equal(inbox.recent().length, 2);
  assert.ok(inbox.recent().every((i) => !('secret' in i)));
});

test('secretMatches is equality, for any lengths', () => {
  assert.equal(secretMatches(SECRET, SECRET), true);
  assert.equal(secretMatches(SECRET, SECRET + ' '), false);
  assert.equal(secretMatches('', SECRET), false);
  assert.equal(secretMatches('a'.repeat(5000), SECRET), false);
});

test('the comparison is constant-time: timingSafeEqual over digests, never === on the secret', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'routes', 'tradingview.ts'), 'utf8');
  assert.match(src, /timingSafeEqual\(digest\(provided\), digest\(expected\)\)/);
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /(provided|expected)(\.trim\(\))?\s*[!=]==?\s*(provided|expected)/);
});

test('a body over the cap is 413 and is not parsed', async () => {
  await withSecret(SECRET, () => withServer({}, async (url) => {
    const r = await send(url, JSON.stringify({ ...ALERT, secret: SECRET, message: 'x'.repeat(TRADINGVIEW_MAX_BYTES) }));
    assert.equal(r.status, 413);
  }));
});

test('validation reasons are given only after the secret matched, and by name', async () => {
  await withSecret(SECRET, () => withServer({}, async (url) => {
    const r = await send(url, JSON.stringify({ secret: SECRET, ticker: 'AAPL', signal: 'buy', entry: 'NaN', colour: 'red' }));
    assert.equal(r.status, 400);
    assert.equal(r.json.status, 'REFUSED');
    assert.ok(r.json.reasons.some((x: string) => x.startsWith('ticker:')));
    assert.ok(r.json.reasons.some((x: string) => x.startsWith('entry:')));
    assert.ok(r.json.reasons.some((x: string) => x === 'colour: unknown field'));
  }));
});

// ---- GET /recent -------------------------------------------------------------

test('the list is behind requireAuth: no session, 401', async () => {
  // The real requireAuth, with no Supabase client configured in tests.
  await withServer({}, async (url) => {
    const res = await fetch(`${url}/recent`);
    assert.equal(res.status, 401);
  });
});

test('the list is newest first, says it is memory, and carries no secret field', async () => {
  const inbox = new TradingViewInbox();
  const n = (o: object) => { const r = normalizeTradingViewAlert({ ...ALERT, ...o }); if (!r.ok) throw new Error(r.reasons.join()); return r.idea; };
  inbox.receive(n({ time: '2026-11-09T15:00:00Z' }), 1);
  inbox.receive(n({ time: '2026-11-09T15:05:00Z' }), 2);
  await withServer({ inbox, auth: allow }, async (url) => {
    const body = await (await fetch(`${url}/recent`)).json() as any;
    assert.equal(body.adapter, 'tradingview/v1');
    assert.match(body.storage, /MEMORY/);
    assert.deepEqual(body.ideas.map((i: any) => i.receivedAt), [2, 1]);
    assert.match(body.note, /not an order/);
  });
});

// ---- adapter -----------------------------------------------------------------

const ok = (o: object): TradingViewIdea => {
  const r = normalizeTradingViewAlert({ ...ALERT, ...o });
  if (!r.ok) throw new Error(r.reasons.join('; '));
  return r.idea;
};
const refused = (body: object): string[] => {
  const r = normalizeTradingViewAlert(body);
  assert.equal(r.ok, false, JSON.stringify(body));
  return (r as { reasons: string[] }).reasons;
};

test('a full alert normalizes to the typed idea', () => {
  const i = ok({ alertId: 'tv-1', message: ' sweep of PDL ' });
  assert.deepEqual({ ...i, contentHash: undefined }, {
    adapter: 'tradingview/v1', source: 'TRADINGVIEW_WEBHOOK', contentHash: undefined, alertId: 'tv-1',
    symbol: 'ES', rawTicker: 'CME_MINI:ES1!', side: 'LONG', entry: 5000.25, stop: 4990, targets: [5030],
    timeframe: '5', barTime: Date.UTC(2026, 10, 9, 15, 5), message: 'sweep of PDL',
  });
  assert.match(i.contentHash, /^[0-9a-f]{64}$/);
});

test('missing optional fields are null (or an empty list), never 0', () => {
  const i = ok({ entry: undefined, stop: undefined, tp: undefined, timeframe: undefined, time: undefined });
  assert.equal(i.entry, null);
  assert.equal(i.stop, null);
  assert.deepEqual(i.targets, []);
  assert.equal(i.timeframe, null);
  assert.equal(i.barTime, null);
  assert.equal(i.alertId, null);
  assert.equal(i.message, null);
  // Explicit null and empty text are absent too.
  const j = ok({ entry: null, stop: null, tp: null, timeframe: '', message: '  ', alertId: '' });
  assert.deepEqual([j.entry, j.stop, j.timeframe, j.message, j.alertId], [null, null, null, null, null]);
});

test('prices sent as text (a quoted {{close}}) are read; anything else is refused by name', () => {
  assert.equal(ok({ entry: '5000.25', stop: '4990', tp: '5030' }).entry, 5000.25);
  for (const [field, v] of [
    ['entry', 0], ['entry', -1], ['entry', 'NaN'], ['entry', 'Infinity'], ['entry', ''], ['entry', '1e3'], ['entry', true], ['entry', {}],
    ['stop', -4990], ['stop', '{{low}}'], ['tp', '5,030'],
  ] as const) {
    const reasons = refused({ ...ALERT, [field]: v });
    assert.ok(reasons.some((x) => x.startsWith(`${field}:`)), `${field}=${String(v)} -> ${reasons.join('; ')}`);
  }
  // 1e400 parses to Infinity: a JSON number that is not finite.
  const r = normalizeTradingViewAlert(JSON.parse(`{"ticker":"ES1!","signal":"buy","entry":1e400}`));
  assert.ok(!r.ok && r.reasons.some((x) => x.startsWith('entry: must be a positive finite number')));
});

test('a stop or target on the wrong side of the entry is refused, in both directions', () => {
  assert.ok(refused({ ...ALERT, stop: 5001 }).some((x) => /^stop: must be below the entry for a LONG/.test(x)));
  assert.ok(refused({ ...ALERT, stop: 5000.25 }).some((x) => /^stop:/.test(x)));
  assert.ok(refused({ ...ALERT, tp: 4999 }).some((x) => /^tp: must be above the entry for a LONG/.test(x)));
  const short = { ...ALERT, signal: 'sell', stop: 5010, tp: 4970 };
  assert.equal(ok(short).side, 'SHORT');
  assert.ok(refused({ ...short, stop: 4995 }).some((x) => /^stop: must be above the entry for a SHORT/.test(x)));
  assert.ok(refused({ ...short, tp: undefined, targets: [4970, 5005] }).some((x) => /^targets\[1\]: must be below the entry/.test(x)));
  // With no entry, targets are checked against the stop.
  assert.ok(refused({ ...ALERT, entry: undefined, stop: 5040 }).some((x) => /^tp: must be above the stop/.test(x)));
});

test('direction: buy/long/sell/short in any case; anything else, a missing one, or a disagreement is refused', () => {
  assert.equal(ok({ signal: 'LONG' }).side, 'LONG');
  assert.equal(ok({ signal: undefined, direction: 'Buy' }).side, 'LONG');
  assert.equal(ok({ signal: 'buy', direction: 'long' }).side, 'LONG');
  assert.ok(refused({ ...ALERT, signal: 'exit' }).some((x) => x.startsWith('signal:')));
  assert.ok(refused({ ...ALERT, signal: 'flat' }).some((x) => x.startsWith('signal:')));
  assert.ok(refused({ ...ALERT, signal: undefined }).some((x) => x.startsWith('signal: required')));
  assert.ok(refused({ ...ALERT, signal: 'buy', direction: 'sell', stop: undefined, tp: undefined }).some((x) => x === 'signal: disagrees with direction'));
});

test('symbols: the ticket presets only, through TradingView ticker forms', () => {
  for (const [t, s] of [['ES1!', 'ES'], ['CME_MINI:MES1!', 'MES'], ['ESZ2026', 'ES'], ['MNQH27', 'MNQ'], ['COMEX:GC1!', 'GC'], ['SIL1!', 'SIL'], ['SIH2027', 'SI'], ['AMEX:SPY', 'SPY'], ['nasdaq:qqq', 'QQQ'], ['NQ2!', 'NQ']] as const) {
    assert.equal(resolveSymbol(t), s, t);
  }
  for (const t of ['AAPL', 'ES3!', 'ESA2026', 'SPYZ26', 'ES1!X', 'BINANCE:BTCUSDT', 'E S', 'ES:', '']) assert.equal(resolveSymbol(t), null, t);
  assert.ok(refused({ ...ALERT, ticker: 'BINANCE:BTCUSDT' }).some((x) => x.startsWith('ticker: "BINANCE:BTCUSDT" is not a known symbol')));
  assert.ok(refused({ ...ALERT, ticker: undefined }).some((x) => x === 'ticker: required'));
});

test('the symbol list is the ticket presets, exactly', () => {
  const specs = readFileSync(join(ROOT, 'frontend', 'lib', 'contractSpecs.ts'), 'utf8');
  const presets = [...specs.matchAll(/\{\s*symbol:\s*'([A-Z]+)'/g)].map((m) => m[1]).sort();
  assert.ok(presets.length >= 10);
  assert.deepEqual([...TRADINGVIEW_SYMBOLS].sort(), presets);
});

test('unknown fields, a foreign schema, bad text fields and malformed lists are refused by name', () => {
  assert.ok(refused({ ...ALERT, qty: 5 }).includes('qty: unknown field'));
  assert.ok(refused({ ...ALERT, order: 'market' }).includes('order: unknown field'));
  assert.ok(refused({ ...ALERT, schema: 'tradingview/v2' }).some((x) => x.startsWith('schema:')));
  assert.equal(ok({ schema: 'tradingview/v1' }).symbol, 'ES');
  assert.ok(refused({ ...ALERT, timeframe: '5 minutes' }).some((x) => x.startsWith('timeframe:')));
  assert.ok(refused({ ...ALERT, alertId: 'has space' }).some((x) => x.startsWith('alertId:')));
  assert.ok(refused({ ...ALERT, alertId: 'x'.repeat(129) }).some((x) => x.startsWith('alertId:')));
  assert.ok(refused({ ...ALERT, message: 'x'.repeat(501) }).some((x) => x.startsWith('message:')));
  assert.ok(refused({ ...ALERT, message: 7 }).some((x) => x.startsWith('message:')));
  assert.ok(refused({ ...ALERT, tp: 5030, targets: [5040] }).some((x) => x.startsWith('tp: send tp or targets')));
  assert.ok(refused({ ...ALERT, tp: undefined, targets: 5040 }).some((x) => x.startsWith('targets:')));
  assert.ok(refused({ ...ALERT, tp: undefined, targets: [5031, 5032, 5033, 5034, 5035, 5036] }).some((x) => x.startsWith('targets: at most 5')));
  assert.ok(refused({ ...ALERT, tp: undefined, targets: [5031, null] }).some((x) => x === 'targets[1]: required'));
  assert.deepEqual(ok({ tp: undefined, targets: [5031, '5040'] }).targets, [5031, 5040]);
  assert.ok(refused(null as unknown as object).length > 0);
});

test('time: ISO-8601 UTC or epoch ms; an impossible instant or out-of-range number is refused', () => {
  assert.equal(ok({ time: Date.UTC(2026, 0, 2) }).barTime, Date.UTC(2026, 0, 2));
  assert.equal(ok({ time: '2026-11-09T15:05Z' }).barTime, Date.UTC(2026, 10, 9, 15, 5));
  for (const t of ['2026-02-30T10:00:00Z', '2026-11-09T24:00:00Z', '2026-12-31T24:00:00Z', '2026-11-09T25:00:00Z', '2026-11-09T15:60:00Z', '2026-11-09 15:05:00', '2026-11-09T15:05:00+01:00', 1767225600, 1.5e12 + 0.5, 'tomorrow']) {
    assert.ok(refused({ ...ALERT, time: t }).some((x) => x.startsWith('time:')), String(t));
  }
});

// ---- dedup -------------------------------------------------------------------

test('a retry with the same alertId and content is a duplicate: 200, duplicate: true, listed once', async () => {
  const inbox = new TradingViewInbox();
  await withSecret(SECRET, () => withServer({ inbox }, async (url) => {
    const body = JSON.stringify({ ...ALERT, alertId: 'fire-1', secret: SECRET });
    assert.equal((await send(url, body)).json.duplicate, false);
    const again = await send(url, body);
    assert.equal(again.status, 200);
    assert.equal(again.json.duplicate, true);
    assert.equal(again.json.status, 'DUPLICATE');
  }));
  assert.equal(inbox.recent().length, 1);
});

test('the same alertId with different content is a 409 conflict, never silently merged', async () => {
  const inbox = new TradingViewInbox();
  await withSecret(SECRET, () => withServer({ inbox }, async (url) => {
    await send(url, JSON.stringify({ ...ALERT, alertId: 'fire-2', secret: SECRET }));
    const r = await send(url, JSON.stringify({ ...ALERT, alertId: 'fire-2', entry: 5001, secret: SECRET }));
    assert.equal(r.status, 409);
    assert.equal(r.json.duplicate, false);
    assert.match(r.json.reasons[0], /^alertId: "fire-2"/);
  }));
  assert.equal(inbox.recent().length, 1);
  assert.equal(inbox.counts.conflicts, 1);
});

test('no alertId: an identical body is a duplicate by content hash', () => {
  const inbox = new TradingViewInbox(1000);
  assert.equal(inbox.receive(ok({}), 0).status, 'ACCEPTED');
  assert.equal(inbox.receive(ok({}), 999).status, 'DUPLICATE');
  // Past the window it is a new alert again.
  assert.equal(inbox.receive(ok({}), 2000).status, 'ACCEPTED');
  assert.equal(inbox.recent().length, 2);
});

test('distinct legitimate alerts never collapse: any field that differs makes a different idea', () => {
  const inbox = new TradingViewInbox();
  const variants: object[] = [
    {}, { time: '2026-11-09T15:10:00Z' }, { time: undefined }, { entry: 5000.5 }, { stop: 4991 }, { tp: 5031 },
    { tp: undefined, targets: [5030, 5040] }, { tp: undefined, targets: [5040, 5030] }, { timeframe: '15' },
    { message: 'a' }, { message: 'b' }, { ticker: 'ESZ2026' }, { ticker: 'ES2!' }, { ticker: 'MES1!' },
    { signal: 'sell', stop: 5010, tp: 4970 }, { entry: undefined }, { stop: undefined }, { tp: undefined },
  ];
  const hashes = new Set<string>();
  for (const v of variants) {
    const i = ok(v);
    hashes.add(i.contentHash);
    assert.equal(inbox.receive(i, 0).status, 'ACCEPTED', JSON.stringify(v));
  }
  assert.equal(hashes.size, variants.length);
  // Distinct alertIds on identical content are distinct firings.
  assert.equal(inbox.receive(ok({ alertId: 'a' }), 0).status, 'ACCEPTED');
  assert.equal(inbox.receive(ok({ alertId: 'b' }), 0).status, 'ACCEPTED');
  assert.equal(inbox.recent().length, variants.length + 2);
});

test('an alertId never collides with a content-hash key', () => {
  const i = ok({});
  const inbox = new TradingViewInbox();
  inbox.receive(i, 0);
  assert.equal(inbox.receive(ok({ alertId: i.contentHash.slice(0, 64), entry: 5000.5 }), 0).status, 'ACCEPTED');
  assert.notEqual(dedupKey(i), dedupKey({ alertId: i.contentHash, contentHash: i.contentHash }));
});

test('bounded: the list keeps the newest, and keys evicted before the window are counted', () => {
  const inbox = new TradingViewInbox(60_000, 3, 4);
  for (let k = 0; k < 6; k++) inbox.receive(ok({ entry: 5000 + k / 8 }), k);
  assert.equal(inbox.recent().length, 3);
  assert.deepEqual(inbox.recent().map((i) => i.receivedAt), [5, 4, 3]);
  assert.equal(inbox.counts.evictedBeforeTtl, 2);
  // The evicted first alert is accepted again; the count is what says so.
  assert.equal(inbox.receive(ok({ entry: 5000 }), 6).status, 'ACCEPTED');
});

test('expired keys are swept in arrival order', () => {
  const inbox = new TradingViewInbox(10);
  inbox.receive(ok({ entry: 5000 }), 0);
  inbox.receive(ok({ entry: 5000.5 }), 5);
  // At t=10 the first expired and the second did not.
  assert.equal(inbox.receive(ok({ entry: 5000 }), 10).status, 'ACCEPTED');
  assert.equal(inbox.receive(ok({ entry: 5000.5 }), 10).status, 'DUPLICATE');
});

// ---- wiring and reach ----------------------------------------------------------

function code(p: string): string { return readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''); }

test('nothing here can place an order or reach the engine, recorder, OMS or a vendor', () => {
  const files = [
    join(__dirname, '..', 'src', 'routes', 'tradingview.ts'),
    ...readdirSync(join(__dirname, '..', 'src', 'tradingview')).map((f) => join(__dirname, '..', 'src', 'tradingview', f)),
  ];
  for (const f of files) {
    const imports = [...code(f).matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const i of imports) {
      assert.ok(['express', 'node:crypto'].includes(i) || /^\.\.?\/(tradingview\/)?(adapter|inbox)$|^\.\.\/tradingview\/(adapter|inbox)$|^\.\.\/middleware\/(rateLimiter|auth)$/.test(i), `${f} imports ${i}`);
    }
    assert.doesNotMatch(code(f), /\bfetch\(|axios|ingestPrint|submit\(|placeOrder/);
  }
});

test('server.ts mounts the webhook ahead of the global parser, and not on the demo tier', () => {
  const s = code(join(__dirname, '..', 'src', 'server.ts'));
  const mount = s.indexOf("app.use('/api/webhook/tradingview', tradingviewRouter)");
  assert.ok(mount > 0);
  assert.ok(mount < s.indexOf("app.use(express.json("));
  assert.doesNotMatch(s, /tradingview[^\n]*requireAuthOrDemo|requireAuthOrDemo[^\n]*tradingview/i);
  const r = code(join(__dirname, '..', 'src', 'routes', 'tradingview.ts'));
  assert.match(r, /router\.get\('\/recent', rateLimiter\([^)]*\), auth,/);
  assert.match(r, /router\.post\('\/',\s*rateLimiter\(\d+, 60_000, 'tradingview'\),\s*express\.text\(\{ type: \(\) => true, limit: TRADINGVIEW_MAX_BYTES \}\)/);
});

test('the secret is declared in render.yaml and never in fly.toml [env]', () => {
  assert.match(readFileSync(join(ROOT, 'render.yaml'), 'utf8'), /- key: TRADINGVIEW_WEBHOOK_SECRET\n\s+sync: false/);
  const fly = readFileSync(join(ROOT, 'backend', 'fly.toml'), 'utf8');
  assert.doesNotMatch(fly, /TRADINGVIEW_WEBHOOK_SECRET/);
});

test('the frontend reads the wire the backend publishes: TradingViewIdea plus receivedAt, field for field', () => {
  const keys = (src: string, name: string) => {
    const body = src.slice(src.indexOf(`interface ${name}`));
    const block = body.slice(body.indexOf('{') + 1, body.indexOf('\n}'));
    return [...code_(block).matchAll(/^\s*([a-zA-Z]+)\??:/gm)].map((m) => m[1]).sort();
  };
  const be = keys(readFileSync(join(__dirname, '..', 'src', 'tradingview', 'adapter.ts'), 'utf8'), 'TradingViewIdea');
  const fe = keys(readFileSync(join(ROOT, 'frontend', 'lib', 'tradingviewIdea.ts'), 'utf8'), 'TvIdeaWire');
  assert.ok(be.length >= 12);
  assert.deepEqual(fe, [...be, 'receivedAt'].sort());
});
function code_(s: string): string { return s.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''); }

// Last: it spends this process's rate bucket.
test('the POST has its own rate bucket', async () => {
  await withSecret(undefined, () => withServer({}, async (url) => {
    let limited = 0;
    for (let k = 0; k < 70; k++) if ((await send(url, '{}')).status === 429) limited++;
    assert.ok(limited > 0);
  }));
});
