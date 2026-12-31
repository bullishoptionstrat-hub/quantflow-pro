/**
 * GET /api/tape/days and GET /api/tape/days/:date/batches — what the raw
 * Tradier tape holds, read from the store the recorder writes to.
 *
 * Metadata only: per-date sums from the `tradier_tape_days` view, and one
 * date's batches without their payloads. Nothing here decodes a batch or
 * returns a print. The recorder's own state (recording, held, refused, the cap)
 * is `/api/health`'s `tape` block, and the page reads it from there; this
 * route answers only what is stored.
 *
 * `requireAuth`, never the demo tier: every call is a database read. A store
 * that does not answer is a 502 naming the failure (scrubbed), never an empty
 * list, because "no tape" and "could not read the tape" are different answers.
 */
import { Router, Request, Response } from 'express';
import { getTapeStore } from '../ingestion/index';
import { redactSecrets } from '../ingestion/httpError';
import type { TapeStore } from '../persistence/tape';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date, not merely date-shaped: `2026-02-30` is refused, never rolled into March. */
export function isTradeDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export function tapeRouter(store: () => TapeStore | null = getTapeStore): Router {
  const router = Router();
  const unavailable = (res: Response) => res.status(503).json({
    status: 'UNAVAILABLE', reason: 'No tape store: the recorder has not started, or no Supabase store is configured (see the tape block on /api/health).',
  });
  const failed = (res: Response, err: unknown) => res.status(502).json({
    status: 'UNAVAILABLE', reason: `The tape store did not answer: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
  });

  router.get('/days', async (_req: Request, res: Response) => {
    const s = store();
    if (!s) return unavailable(res);
    try {
      const days = await s.days();
      return res.json({ status: 'OK', store: s.kind, days });
    } catch (err) { return failed(res, err); }
  });

  router.get('/days/:date/batches', async (req: Request, res: Response) => {
    const date = req.params.date;
    if (!isTradeDate(date)) return res.status(400).json({ status: 'REFUSED', reasons: [`date: ${JSON.stringify(date)} is not a calendar date (YYYY-MM-DD)`] });
    const s = store();
    if (!s) return unavailable(res);
    try {
      const batches = await s.batchMetaFor(date);
      return res.json({ status: 'OK', store: s.kind, tradeDate: date, batches });
    } catch (err) { return failed(res, err); }
  });

  return router;
}

export default tapeRouter();
