import { Router } from 'express';
import { getIngestionStatus, getSignalHistoryStatus, getTapeStatus } from '../ingestion/index';
import { getEnrichmentStatus } from '../enrichment/index';
import { marketSessionAt } from '../market/session';
import { buildInfo } from '../buildInfo';

const router = Router();

router.get('/', (_req, res) => {
  const status = getIngestionStatus();
  res.json({
    status: 'ok',
    // The commit Render built this process from, or `unknown` with the reason.
    // Replaces a hardcoded `version: '1.0.0'` that no deploy ever changed.
    build: buildInfo(),
    timestamp: new Date().toISOString(),
    ingestion: status,
    // Reported separately from `ingestion.sources`: enrichment is not a tape
    // source and never contributes a print — it answers requests on demand.
    enrichment: getEnrichmentStatus(),
    // Whether anything is actually being kept. A deployment can look entirely
    // healthy while discarding every signal it classifies, and that failure is
    // invisible until someone asks for a track record months later.
    history: getSignalHistoryStatus(),
    // The raw Tradier tape: whether prints are being kept, how many, the last
    // write and the stored size against its cap. A refusal is a state here.
    tape: getTapeStatus(),
    /**
     * Whether the market is open, from the published calendar rather than from
     * a weekday-and-clock guess. Served here because `/api/health` is the one
     * unauthenticated payload the browser can read on every page — including
     * `/login`, where the sidebar also mounts.
     */
    session: marketSessionAt(Date.now()),
    uptime: Math.floor(process.uptime()),
    memory: {
      heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1_048_576),
      heapTotalMB: Math.round(process.memoryUsage().heapTotal / 1_048_576),
    },
  });
});

export default router;
