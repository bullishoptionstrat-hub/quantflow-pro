/**
 * GET /api/ledger — the Level Ledger's aggregates (L-001).
 *
 * Grouped by level type × symbol × window × killzone × method version. n is
 * HELD + BROKE; UNTESTED, GAP and pending are counted and excluded from the
 * rate. No hold rate and no Wilson interval below n = 30: the row says how far
 * it is from one instead. Recent misses are listed. Costs nothing per call and
 * returns only sample-gated aggregates, so it sits on the demo-capable tier.
 */
import { Router, Request, Response } from 'express';
import { describeLedgerStore, getLedgerStore, LEDGER_METHOD_VERSION, LEDGER_PARAMS, LEDGER_RULES_VERSION, LIVE_BAR_SOURCE, NO_BAR_SOURCE_REASON } from '../ledger';
import { ledgerReport } from '../ledger/report';

const router = Router();

router.get('/', async (_req: Request, res: Response) => {
  const store = getLedgerStore();
  if (!store) return res.status(503).json({ error: 'The level ledger is not initialised.' });
  try {
    const [events, outcomes] = await Promise.all([store.listEvents(), store.listOutcomes()]);
    res.json({
      ...ledgerReport(events, outcomes),
      method: {
        hypothesis: 'research/hypotheses/L-001-level-ledger.md',
        rulesVersion: LEDGER_RULES_VERSION,
        methodVersion: LEDGER_METHOD_VERSION,
        params: LEDGER_PARAMS,
      },
      grading: { barSource: LIVE_BAR_SOURCE, reason: LIVE_BAR_SOURCE === null ? NO_BAR_SOURCE_REASON : null },
      store: describeLedgerStore(),
      disclaimer:
        'Descriptive measurement of the levels this deployment published, over the windows it could grade. ' +
        'Not a forecast and not a trade signal; the level definitions are untuned hypotheses.',
    });
  } catch (err) {
    res.status(500).json({ error: 'Ledger query failed.', detail: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
