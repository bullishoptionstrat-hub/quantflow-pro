/**
 * TradingView webhook.
 *
 *   POST /api/webhooks/tradingview         — TradingView posts an alert here.
 *   GET  /api/webhooks/tradingview/alerts  — signed-in readers list what arrived.
 *
 * The POST cannot carry a Supabase session or a header, so it authenticates by
 * a shared secret in the body, `TRADINGVIEW_WEBHOOK_SECRET` (declared in
 * render.yaml, set as a secret; never in fly.toml [env]). The order matters:
 *
 *  1. No secret configured, or one under `TV_MIN_SECRET_LENGTH` characters: 503
 *     naming the variable. The webhook is off rather than open, and a short
 *     secret does not count as configured.
 *  2. The body's `secret` is compared in constant time. Missing or wrong: 401
 *     `Unauthorized`, and nothing about the body is said, so validation errors
 *     never reach a caller who does not hold the secret.
 *  3. Only then is the payload normalized: refused fields come back as 422 with
 *     each reason; a duplicate is 200 `DUPLICATE`; a new alert is 202.
 *
 * The router parses its own body (16 KB, JSON or TradingView's text/plain) and
 * is mounted ahead of the global parser with its own rate bucket. The inbox is
 * one per process, shared by every signed-in reader of this deployment.
 */
import express, { Router, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { requireAuth } from '../middleware/auth';
import { TradingViewInbox, TV_ADAPTER_VERSION } from '../webhooks/tradingview';

export const TV_MIN_SECRET_LENGTH = 24;
export const TV_MAX_BODY_BYTES = 16 * 1024;

export type SecretState = { enabled: true; secret: string } | { enabled: false; reason: string };

export function webhookSecretState(value: string | undefined = process.env.TRADINGVIEW_WEBHOOK_SECRET): SecretState {
  const s = (value ?? '').trim();
  if (s === '') return { enabled: false, reason: 'TRADINGVIEW_WEBHOOK_SECRET is not set, so the TradingView webhook is off.' };
  if (s.length < TV_MIN_SECRET_LENGTH) {
    return { enabled: false, reason: `TRADINGVIEW_WEBHOOK_SECRET is shorter than ${TV_MIN_SECRET_LENGTH} characters, so the TradingView webhook is off.` };
  }
  return { enabled: true, secret: s };
}

/** Constant-time: both sides are hashed to the same length first. */
export function secretMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}

export function createTradingViewRouter(inbox: TradingViewInbox = new TradingViewInbox(), now: () => number = Date.now): Router {
  const router = Router();

  router.post('/', express.json({ limit: TV_MAX_BODY_BYTES, type: ['application/json', 'text/plain'] }), (req: Request, res: Response) => {
    const state = webhookSecretState();
    if (!state.enabled) return res.status(503).json({ error: state.reason });
    const body = req.body as Record<string, unknown> | undefined;
    const given = body && typeof body === 'object' && !Array.isArray(body) ? body.secret : undefined;
    if (!secretMatches(state.secret, given)) return res.status(401).json({ error: 'Unauthorized' });
    const r = inbox.receive(body, now());
    if (r.status === 'REFUSED') return res.status(422).json({ status: 'REFUSED', adapterVersion: TV_ADAPTER_VERSION, refusals: r.refusals });
    if (r.status === 'DUPLICATE') return res.status(200).json({ status: 'DUPLICATE', id: r.id });
    return res.status(202).json({ status: 'ACCEPTED', id: r.alert.id });
  });

  router.get('/alerts', requireAuth, (_req: Request, res: Response) => {
    const state = webhookSecretState();
    res.json({
      adapterVersion: TV_ADAPTER_VERSION,
      enabled: state.enabled,
      reason: state.enabled ? null : state.reason,
      counts: { ...inbox.counts },
      note: 'Alerts are kept in this process only and are lost on restart. An alert fills empty ticket fields; it answers no gate and places no order.',
      alerts: inbox.list(),
    });
  });

  // A body that is not JSON (or is over the cap) is answered as JSON, with no
  // stack and nothing about the deployment.
  router.use((err: { type?: string; status?: number }, _req: Request, res: Response, next: (e?: unknown) => void) => {
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'The body is not a JSON object.' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: `The body is over ${TV_MAX_BODY_BYTES} bytes.` });
    return next(err);
  });

  return router;
}

export default createTradingViewRouter();
