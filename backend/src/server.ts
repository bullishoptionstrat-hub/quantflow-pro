/**
 * `.env` is loaded here, on the first line, and that position is load-bearing.
 *
 * `config()` used to be called in the statement body below the imports. With
 * `module: commonjs`, TypeScript compiles imports to `require` calls in source
 * order and evaluates each module fully before the importer's body runs — so
 * every module-level `process.env.X` in the import graph had already read an
 * **empty** environment by the time `config()` populated it.
 *
 * That silently disabled every connector configured from a `.env` file, and
 * the reporting made it worse rather than obvious: `startConnector` calls
 * `missingCredentials()` at *call* time, when `process.env` is finally
 * populated, so it concluded the credentials were present and marked the
 * source `connected` — while the connector itself had skipped at import time
 * for want of the same key. `/api/health` showed:
 *
 *     fred        connected
 *     finnhub     connected
 *
 * while the log showed `[fred] No key — skipped` and no `[finnhub]` line at
 * all. Render injects real environment variables before the process starts, so
 * this never bit in production — it bit every developer with a `.env`, and it
 * bit them by lying.
 *
 * A side-effect import runs before any later import in the same file, so this
 * must stay the first line. `dotenvOrder.test.ts` fails if it moves.
 */
import 'dotenv/config';
// There is deliberately no in-source fallback for vendor keys. `bundledKeys.ts`
// (#87) shipped seven of them in a public repository; every one is disclosed
// and due for rotation, and a replacement placed back in source would be
// disclosed the same way. Keys come from the environment only: `backend/.env`
// locally, Render's secret environment in deployment.

import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import { startIngestion, flushTapeAtShutdown } from './ingestion/index';
import { startEnrichment } from './enrichment/index';
import flowRouter from './routes/flow';
import darkpoolRouter from './routes/darkpool';
import gexRouter from './routes/gex';
import chainRouter from './routes/chain';
import healthRouter from './routes/health';
import trackRecordRouter from './routes/trackRecord';
import ledgerRouter from './routes/ledger';
import tapeRouterDefault from './routes/tape';
import { initLedgerStore } from './ledger';
import backtestRouter from './routes/backtest';
import macroRouter from './routes/macro';
import sentimentRouter from './routes/sentiment';
import setupsRouter from './routes/setups';
import tradingviewRouter from './routes/tradingview';
import { rateLimiter } from './middleware/rateLimiter';
import { makeShutdown, drainWrites } from './lifecycle';
import {
  requireAuth, requireAuthOrDemo, isDemoModeEnabled, DEMO_HEADER,
  socketGate, socketAuthConfigured,
} from './middleware/auth';
import { noteSocketRefusal } from './middleware/socketRefusals';

export const app = express();
export const httpServer = createServer(app);

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

// `NEXT_PUBLIC_WS_URL` points the browser straight at this server rather than
// through the frontend's /api/* rewrite, so unlike the HTTP path below this is
// a real browser-to-backend connection and the allowed origin actually does
// something. It was `'*'` with `credentials: true`.
const CORS_ORIGINS = [FRONTEND_URL, 'http://localhost:3000'];

export const io = new Server(httpServer, {
  cors: { origin: CORS_ORIGINS, methods: ['GET', 'POST'], credentials: true },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ['websocket', 'polling'],
});

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
// HTTP traffic now arrives via the frontend's /api/* rewrite proxy, which is
// server-to-server and sends no Origin — so this only has to cover a browser
// talking to the backend directly, i.e. local development. (`CORS_ORIGINS` is
// declared above, with the Socket.IO server that shares it.)
app.use(cors({ origin: CORS_ORIGINS, credentials: true }));
// Setup replay parses user-uploaded bars and runs the structure and setup
// engines per call, so it is never on the demo tier. It is mounted ahead of the
// global parser so an unauthenticated body is never parsed, with its own body
// cap (inside the router) and its own rate bucket.
app.use('/api/setups', rateLimiter(10, 60_000, 'setups'), requireAuth, setupsRouter);
// TradingView alerts authenticate by a shared secret in the body (TradingView
// cannot send headers), so the POST is not behind a session. It is mounted
// ahead of the global parser with its own 8 KiB cap and rate buckets; its GET
// is requireAuth inside the router. See routes/tradingview.ts.
app.use('/api/webhook/tradingview', tradingviewRouter);
app.use(express.json({ limit: '1mb' }));
app.use(rateLimiter(200, 60_000));

// ─── Routes ───────────────────────────────────────────────────────────────────
//
// Two tiers. `requireAuthOrDemo` additionally admits the read-only demo session
// when the deployment sets DEMO_MODE=1; `requireAuth` never does.
//
// The split is "does this call cost money or return entitled vendor data".
// /api/chain reads paid options chains, and the enrichment endpoints inside the
// sentiment router spend metered Firecrawl credits per call — those stay on
// requireAuth (the enrichment ones re-apply it individually inside the router,
// since their parent is on the demo-capable tier).
const demoRateLimit = rateLimiter(40, 60_000, 'demo');

/** Tighter bucket for unauthenticated demo traffic; authenticated calls skip it. */
function limitDemoTraffic(req: any, res: any, next: any) {
  if (req.headers[DEMO_HEADER] === '1' && isDemoModeEnabled()) {
    return demoRateLimit(req, res, next);
  }
  next();
}

app.use('/api/flow', limitDemoTraffic, requireAuthOrDemo, flowRouter);
app.use('/api/darkpool', limitDemoTraffic, requireAuthOrDemo, darkpoolRouter);
app.use('/api/gex', limitDemoTraffic, requireAuthOrDemo, gexRouter);
app.use('/api/macro', limitDemoTraffic, requireAuthOrDemo, macroRouter);
app.use('/api/sentiment', limitDemoTraffic, requireAuthOrDemo, sentimentRouter);
// Costs nothing per call and returns only aggregates that are already
// sample-gated, so it is safe on the demo tier.
app.use('/api/track-record', limitDemoTraffic, requireAuthOrDemo, trackRecordRouter);
// A backtest is the same sample-gated aggregate as the track record, narrowed
// to a scanner filter — no per-call cost and no entitled vendor data — so it
// sits on the same demo-capable tier.
app.use('/api/backtest', limitDemoTraffic, requireAuthOrDemo, backtestRouter);
// The level ledger publishes sample-gated aggregates only, at no per-call cost.
initLedgerStore();
app.use('/api/ledger', limitDemoTraffic, requireAuthOrDemo, ledgerRouter);
// The raw tape's stored days and batches: a database read per call, so never the
// demo tier. Metadata only; see routes/tape.ts.
app.use('/api/tape', requireAuth, tapeRouterDefault);

// Never demo-accessible: paid chain data.
app.use('/api/chain', requireAuth, chainRouter);

// Unauthenticated by design — render.yaml sets healthCheckPath: /api/health.
app.use('/api/health', healthRouter);
app.get('/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString(), uptime: process.uptime() }));

// ─── 404 fallback ─────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Socket.IO ────────────────────────────────────────────────────────────────
/**
 * The feed is gated at the handshake, on the same terms as `/api/flow`.
 *
 * `/api/flow` serves these signals behind `requireAuthOrDemo`; the socket
 * broadcasts the same ones and used to admit anyone who connected. The
 * decision lives in `middleware/auth.ts` beside the middleware it mirrors, so
 * the two tiers cannot drift apart.
 *
 * A rejected handshake reaches the client as `connect_error`. The reason
 * string is deliberately just "Unauthorized": it crosses to an
 * unauthenticated caller and must not say which condition failed. Which one
 * did goes to this server's log (`middleware/socketRefusals.ts`), rate-limited,
 * with the caller's Origin and never the token.
 */
io.use(socketGate(noteSocketRefusal));

/**
 * A socket event handler that cannot take the process down.
 *
 * Socket.IO invokes listeners through a plain EventEmitter, which does not
 * catch. A throw inside one propagates out to Node as an `uncaughtException`,
 * and nothing here installs a handler for that — so it terminates the process.
 *
 * `unsubscribe_ticker` was `(ticker: string) => socket.leave(ticker.toUpperCase())`
 * with no guard, while `subscribe_ticker` immediately above it checked the type
 * and the length. The asymmetry was the bug: a client emitting
 * `unsubscribe_ticker` with **no argument at all** crashed the backend, and on
 * a deployment with `DEMO_MODE=1` that client does not need an account. Two
 * emits, measured:
 *
 *   UNCAUGHT EXCEPTION: Cannot read properties of undefined (reading 'toUpperCase')
 *   UNCAUGHT EXCEPTION: ticker.toUpperCase is not a function
 *   process still alive after 400ms: false
 *
 * The type guard below fixes that handler. This wrapper fixes the class: an
 * argument arrives from a remote caller and is `unknown` until proven
 * otherwise, and one careless handler should not be able to end the service.
 */
function safeOn(
  socket: { on(event: string, cb: (...args: unknown[]) => void): unknown; id: string },
  event: string,
  handler: (...args: unknown[]) => void,
): void {
  socket.on(event, (...args: unknown[]) => {
    try {
      handler(...args);
    } catch (err) {
      console.error(
        `[Socket] handler for "${event}" threw on ${socket.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  });
}

/**
 * How many symbol rooms one socket may join.
 *
 * Rooms are joinable for future targeted streams and nothing broadcasts to
 * them yet, so a join is inert — but it is not free: socket.io tracks every
 * room per socket, and `subscribe_ticker` had no cap on how many a single
 * connection could accumulate.
 */
const MAX_ROOMS_PER_SOCKET = 50;

/** A symbol a client may name: uppercase letters, digits and dots, bounded. */
function tickerFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ticker = value.trim().toUpperCase();
  if (!/^[A-Z0-9.]{1,10}$/.test(ticker)) return null;
  return ticker;
}

io.on('connection', (socket) => {
  const who = socket.data.identity?.demo ? 'demo' : socket.data.identity?.user?.id ?? 'unknown';
  console.log(`[Socket] connected: ${socket.id} (${who})`);

  safeOn(socket, 'subscribe_ticker', (raw) => {
    const ticker = tickerFrom(raw);
    if (!ticker) return;
    // `socket.rooms` always contains the socket's own id, so the cap is
    // measured against the joined rooms rather than the set size.
    if (socket.rooms.size - 1 >= MAX_ROOMS_PER_SOCKET) return;
    socket.join(ticker);
  });

  safeOn(socket, 'unsubscribe_ticker', (raw) => {
    const ticker = tickerFrom(raw);
    if (!ticker) return;
    socket.leave(ticker);
  });

  socket.on('disconnect', () => console.log(`[Socket] disconnected: ${socket.id}`));
});

// ─── Batch broadcast ──────────────────────────────────────────────────────────
// Batching lives in `ingestion/index.ts` (`emitSignals`), which owns the io
// handle and the engine's output. The former `queueBroadcast` here was never
// called, and emitted both a global `flow_batch` and a per-symbol
// `flow_update` — delivering every event twice to room subscribers.

// ─── Start ────────────────────────────────────────────────────────────────────
const shutdown = makeShutdown({
  // Not awaited to completion: a keep-alive client can hold `close` open
  // indefinitely, and the drain's own deadline is the bound that matters.
  closeServer: async () => { io.close(); httpServer.closeIdleConnections?.(); },
  // Write the tape's buffer first, so its batch is among the writes drained.
  drain: (ms) => { flushTapeAtShutdown(); return drainWrites(ms); },
  exit: (code) => process.exit(code),
});
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

const PORT = Number(process.env.PORT) || 3001;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[Backend] QuantFlow Pro running on port ${PORT}`);
  console.log(`[Backend] Frontend URL: ${FRONTEND_URL}`);

  // requireAuth can only validate tokens when the service-role client exists.
  // Without these it rejects every authenticated route, so say so loudly rather
  // than letting the app look "up" while serving nothing but 401s.
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.error(
      '[Backend] FATAL CONFIG: SUPABASE_URL / SUPABASE_SERVICE_KEY are unset — ' +
      'every authenticated /api route will return 401. Set both in the Render dashboard.'
    );
  }

  // The same condition now closes the socket, and that failure is quieter than
  // the REST one: the frontend falls back to simulated prints when the feed is
  // down, so the terminal keeps rendering and looks fine while receiving
  // nothing real. Said separately, because "the pages still work" is exactly
  // what would stop someone looking.
  if (!socketAuthConfigured()) {
    console.error(
      '[Backend] FATAL CONFIG: the live feed will reject every socket — no ' +
      'Supabase client to verify a token against, and DEMO_MODE is not 1. The ' +
      'frontend will show simulated prints instead and will not look broken. ' +
      'Set SUPABASE_URL / SUPABASE_SERVICE_KEY, or DEMO_MODE=1 for a read-only feed.'
    );
  }

  startIngestion(io);
  // Builds the Firecrawl client if a key is present; it does not fetch anything.
  // Enrichment is demand-driven because its calls cost metered credits.
  startEnrichment();
});

export default app;
