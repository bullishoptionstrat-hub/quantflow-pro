/**
 * Refused socket handshakes are logged on the server — category and Origin,
 * never the token — rate-limited the way `noteUnparsedFrame` is, while the
 * client is told "Unauthorized" and nothing more.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from 'socket.io';
import { authenticateSocket, refusalCategory, socketGate } from '../src/middleware/auth';
import {
  noteSocketRefusal, originForLog, socketRefusalCounts, resetSocketRefusalsForTest,
  LOG_EVERY, SOCKET_REFUSAL_CATEGORIES, SocketRefusalCategory,
} from '../src/middleware/socketRefusals';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: connect } = require(join(__dirname, '..', '..', 'frontend', 'node_modules', 'socket.io-client'));

const realDemo = process.env.DEMO_MODE;
beforeEach(() => { delete process.env.DEMO_MODE; resetSocketRefusalsForTest(); });
afterEach(() => { if (realDemo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = realDemo; });

const category = async (auth: Record<string, unknown>) => {
  const r = await authenticateSocket(auth);
  assert.equal(r.ok, false);
  return r.ok === false ? r.category : null;
};

test('each refusal carries the condition that failed; the reason stays "Unauthorized"', async () => {
  assert.equal(await category({}), 'NO_CREDENTIALS');
  assert.equal(await category({ demo: true }), 'DEMO_DISABLED');
  // No Supabase client in tests: a token cannot be checked at all.
  assert.equal(await category({ token: 'a.b.c' }), 'VERIFIER_UNAVAILABLE');
  assert.equal(await category({ token: 'a.b.c', demo: true }), 'VERIFIER_UNAVAILABLE', 'the token outranks the demo ask');
  assert.equal(await category({ token: '   ' }), 'NO_CREDENTIALS', 'a blank token is no token');
  process.env.DEMO_MODE = '1';
  assert.equal(await category({}), 'NO_CREDENTIALS');
  for (const auth of [{}, { demo: true }, { token: 'x' }]) {
    delete process.env.DEMO_MODE;
    const r = await authenticateSocket(auth);
    assert.ok(r.ok === false && r.reason === 'Unauthorized');
  }
});

test('the category rule covers every combination', () => {
  assert.equal(refusalCategory('REJECTED', true), 'TOKEN_REJECTED');
  assert.equal(refusalCategory('REJECTED', false), 'TOKEN_REJECTED');
  assert.equal(refusalCategory('UNVERIFIABLE', true), 'VERIFIER_UNAVAILABLE');
  assert.equal(refusalCategory('NONE', true), 'DEMO_DISABLED');
  assert.equal(refusalCategory('NONE', false), 'NO_CREDENTIALS');
});

test('the first refusal of a category is logged, then every LOG_EVERY-th, counted per category', () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  for (let i = 0; i < LOG_EVERY * 2 + 5; i++) noteSocketRefusal('NO_CREDENTIALS', 'https://a.example', log);
  noteSocketRefusal('DEMO_DISABLED', 'https://b.example', log);
  assert.equal(LOG_EVERY, 100);
  assert.equal(lines.length, 4, 'first, 100th, 200th of one category; first of another');
  assert.match(lines[0]!, /^\[socket\] handshake refused: NO_CREDENTIALS from https:\/\/a\.example \(1 NO_CREDENTIALS refusal\(s\) since boot\)$/);
  assert.match(lines[1]!, /\(100 NO_CREDENTIALS/);
  assert.match(lines[2]!, /\(200 NO_CREDENTIALS/);
  assert.match(lines[3]!, /DEMO_DISABLED from https:\/\/b\.example \(1 /);
  assert.deepEqual(socketRefusalCounts(), { NO_CREDENTIALS: 205, TOKEN_REJECTED: 0, VERIFIER_UNAVAILABLE: 0, DEMO_DISABLED: 1 });
  assert.deepEqual([...SOCKET_REFUSAL_CATEGORIES].sort(), Object.keys(socketRefusalCounts()).sort());
});

test('the origin is printed as one bounded line, and an absent one is said to be absent', () => {
  assert.equal(originForLog(undefined), '(no origin)');
  assert.equal(originForLog(''), '(no origin)');
  assert.equal(originForLog(['https://a', 'https://b']), '(no origin)');
  assert.equal(originForLog('https://x\n[socket] forged'), 'https://x?[socket] forged');
  const long = originForLog('h'.repeat(500));
  assert.equal(long.length, 201); assert.ok(long.endsWith('…'));
  assert.equal(originForLog('https://quantflow.example'), 'https://quantflow.example');
});

test('through a real Socket.IO handshake: the client sees "Unauthorized", the log sees category and origin, never the token', async () => {
  const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.secret-payload.sig';
  const noted: [SocketRefusalCategory, unknown][] = [];
  const http = createServer();
  const server = new Server(http);
  server.use(socketGate((c, o) => noted.push([c, o])));
  const port: number = await new Promise((r) => http.listen(0, () => r((http.address() as { port: number }).port)));
  try {
    const message: string = await new Promise((resolve) => {
      const client = connect(`http://localhost:${port}`, {
        auth: { token: TOKEN }, extraHeaders: { origin: 'https://caller.example' },
        transports: ['websocket'], reconnection: false,
      });
      client.on('connect_error', (e: Error) => { client.close(); resolve(e.message); });
    });
    assert.equal(message, 'Unauthorized');
    assert.deepEqual(noted, [['VERIFIER_UNAVAILABLE', 'https://caller.example']]);
    assert.ok(!JSON.stringify(noted).includes('secret-payload'));
  } finally {
    server.close(); http.close();
  }
});

test('server.ts installs the gate with the logger, and the logger is never handed the token', () => {
  const server = readFileSync(join(__dirname, '..', 'src', 'server.ts'), 'utf8');
  assert.match(server, /io\.use\(socketGate\(noteSocketRefusal\)\)/);
  const auth = readFileSync(join(__dirname, '..', 'src', 'middleware', 'auth.ts'), 'utf8');
  const gate = auth.slice(auth.indexOf('export function socketGate'), auth.indexOf('/** Whether socket auth can succeed'));
  assert.match(gate, /note\(result\.category, socket\.handshake\.headers\.origin\)/);
  assert.match(gate, /next\(new Error\('Unauthorized'\)\)/);
  assert.doesNotMatch(gate, /note\([^)]*token/);
  const mod = readFileSync(join(__dirname, '..', 'src', 'middleware', 'socketRefusals.ts'), 'utf8');
  assert.doesNotMatch(mod.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').replace(/TOKEN_REJECTED/g, ''), /token/i, 'the logger has no way to receive a token');
});

test('a token the verifier answers 401 for is TOKEN_REJECTED; one it cannot reach is VERIFIER_UNAVAILABLE', async () => {
  const resolved = require.resolve('../src/middleware/auth');
  const prev = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_KEY, fetch: globalThis.fetch };
  const load = (f: typeof fetch) => {
    delete require.cache[resolved];
    globalThis.fetch = f;
    return require('../src/middleware/auth') as typeof import('../src/middleware/auth');
  };
  process.env.SUPABASE_URL = 'https://stub.supabase.test';
  process.env.SUPABASE_SERVICE_KEY = 'service-key';
  try {
    const rejecting = load((async () => new Response(JSON.stringify({ code: 401, msg: 'invalid JWT' }),
      { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch);
    const a = await rejecting.authenticateSocket({ token: 'bad.jwt.token' });
    assert.ok(a.ok === false && a.category === 'TOKEN_REJECTED' && a.reason === 'Unauthorized', JSON.stringify(a));
    const down = load((async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
    const b = await down.authenticateSocket({ token: 'some.jwt.token' });
    assert.ok(b.ok === false && b.category === 'VERIFIER_UNAVAILABLE', JSON.stringify(b));
    const erroring = load((async () => new Response('upstream', { status: 503 })) as typeof fetch);
    const c = await erroring.authenticateSocket({ token: 'third.jwt.token' });
    assert.ok(c.ok === false && c.category === 'VERIFIER_UNAVAILABLE', JSON.stringify(c));
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prev.url;
    if (prev.key === undefined) delete process.env.SUPABASE_SERVICE_KEY; else process.env.SUPABASE_SERVICE_KEY = prev.key;
    delete require.cache[resolved];
  }
});
