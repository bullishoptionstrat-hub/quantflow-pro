/**
 * POST /api/webhook/tradingview          — a TradingView alert arrives
 * GET  /api/webhook/tradingview/recent   — received ideas, for the trade ticket
 *
 * **What an alert can do: be listed.** A received idea is normalized
 * (`tradingview/adapter.ts`), deduplicated and kept in memory
 * (`tradingview/inbox.ts`). It places no order, answers no gate and reaches no
 * recorder, OMS or engine. The trade ticket can use one to fill fields that are
 * still empty, and nothing else (`frontend/lib/tradingviewIdea.ts`).
 *
 * **Authentication.** TradingView cannot set request headers, so the shared
 * secret travels in the body as `secret`. It is compared in constant time
 * against `TRADINGVIEW_WEBHOOK_SECRET` (both sides hashed first, so lengths
 * leak nothing either), and it is never stored or echoed. With the variable
 * unset the route answers 503 naming it, rather than accepting alerts no one
 * can authenticate. Anything that does not authenticate — a wrong secret, no
 * secret, a body that is not JSON — gets the same bare 401: the refusal must
 * not say which check failed. Validation reasons are given only after the
 * secret matched.
 *
 * Mounted ahead of the global JSON parser, with its own body cap and rate
 * buckets: the POST is unauthenticated by session (TradingView has none), so
 * it is the one door here a stranger can knock on, and the cap and bucket are
 * what bound that.
 */
import express, { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { normalizeTradingViewAlert, TRADINGVIEW_ADAPTER } from '../tradingview/adapter';
import { TradingViewInbox } from '../tradingview/inbox';
import { rateLimiter } from '../middleware/rateLimiter';
import { requireAuth } from '../middleware/auth';

export const TRADINGVIEW_MAX_BYTES = 8 * 1024;
/** A secret shorter than this is refused as a configuration error. */
export const TRADINGVIEW_MIN_SECRET_CHARS = 16;
export const SECRET_ENV = 'TRADINGVIEW_WEBHOOK_SECRET';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time equality of two strings of any length. */
export function secretMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected));
}

export interface TradingViewRouterOptions {
  inbox?: TradingViewInbox;
  now?: () => number;
  /** The session check for GET /recent. Injectable for tests only. */
  auth?: RequestHandler;
}

export const defaultInbox = new TradingViewInbox();

export function createTradingViewRouter(opts: TradingViewRouterOptions = {}): Router {
  const inbox = opts.inbox ?? defaultInbox;
  const now = opts.now ?? Date.now;
  const auth = opts.auth ?? (requireAuth as unknown as RequestHandler);
  const router = Router();

  router.post('/',
    rateLimiter(60, 60_000, 'tradingview'),
    // TradingView sends `application/json` when the message is valid JSON and
    // `text/plain` otherwise; read the bytes either way and parse here.
    express.text({ type: () => true, limit: TRADINGVIEW_MAX_BYTES }),
    (req: Request, res: Response) => {
      const expected = process.env.TRADINGVIEW_WEBHOOK_SECRET ?? '';
      if (expected.trim() === '') {
        return res.status(503).json({ error: `${SECRET_ENV} is not set; this deployment accepts no TradingView alerts.` });
      }
      if (expected.trim().length < TRADINGVIEW_MIN_SECRET_CHARS) {
        return res.status(503).json({ error: `${SECRET_ENV} is shorter than ${TRADINGVIEW_MIN_SECRET_CHARS} characters; this deployment accepts no TradingView alerts until it is replaced.` });
      }
      let body: unknown;
      try { body = JSON.parse(typeof req.body === 'string' ? req.body : ''); } catch { body = undefined; }
      const provided = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).secret : undefined;
      if (typeof provided !== 'string' || !secretMatches(provided, expected.trim())) {
        inbox.counts.unauthorized++;
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const n = normalizeTradingViewAlert(body);
      if (!n.ok) {
        inbox.counts.refused++;
        return res.status(400).json({ status: 'REFUSED', adapter: TRADINGVIEW_ADAPTER, reasons: n.reasons });
      }
      const r = inbox.receive(n.idea, now());
      if (r.status === 'CONFLICT') {
        return res.status(409).json({
          status: 'CONFLICT', duplicate: false, adapter: TRADINGVIEW_ADAPTER,
          reasons: [`alertId: "${r.alertId}" was already received with different content; a repeated alertId must carry the same alert`],
        });
      }
      return res.status(200).json({
        status: r.status, duplicate: r.status === 'DUPLICATE', adapter: TRADINGVIEW_ADAPTER, contentHash: r.idea.contentHash,
      });
    });

  router.get('/recent', rateLimiter(60, 60_000, 'tradingview-read'), auth, (_req: Request, res: Response) => {
    res.json({
      adapter: TRADINGVIEW_ADAPTER,
      note: 'Alerts received from TradingView. An alert is not an order and answers no gate; the ticket may use one only to fill empty fields.',
      storage: 'MEMORY — emptied by a restart',
      capacity: inbox.maxRecent,
      dedupTtlMs: inbox.ttlMs,
      counts: { ...inbox.counts },
      ideas: inbox.recent(),
    });
  });

  // A body over the cap, or one that cannot be read as text.
  router.use((err: { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (!err) return next();
    if (err.status === 413 || err.type === 'entity.too.large') return res.status(413).json({ error: `Body over ${TRADINGVIEW_MAX_BYTES} bytes` });
    return res.status(400).json({ error: 'Unreadable body' });
  });

  return router;
}

export default createTradingViewRouter();
