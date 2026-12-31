import { Router } from 'express';
import { boardQuote } from '../market/boardQuote';
import { getMacroData } from '../ingestion/connectors/fred';
import { getCBOEData } from '../ingestion/connectors/cboe';
import { getCryptoQuotes, getCryptoGlobal } from '../ingestion/connectors/coinGecko';
import { getStooqQuotes, type StooqQuote } from '../ingestion/connectors/stooq';
// The MERGED board, not Twelve Data's cache. Importing the connector's own
// getter here is how Finnhub quotes were cached and never displayed: the
// second spot source existed, the merge function existed, and the route that
// serves the tape read past both of them.
import { getSpotQuotes } from '../ingestion/index';
import { getTreasuryDebt, getCotReports, getEiaReadings } from '../ingestion/index';

import { requireAuth, type AuthenticatedRequest } from '../middleware/auth';
import { rateLimiter } from '../middleware/rateLimiter';
import { eligibleDailySymbol, getResearchHistory, historyAccess } from '../market/researchHistory';

const router = Router();

// Metered data requires a real account even on a demo-enabled deployment.
router.get('/daily', requireAuth, rateLimiter(8, 60_000, 'daily'), async (req: AuthenticatedRequest, res) => {
  res.set('Cache-Control', 'private, no-store');
  const symbol = req.query.symbol;
  if (!eligibleDailySymbol(symbol)) {
    return res.status(400).json({ error: 'Use a US equity or ETF symbol.' });
  }
  if (!historyAccess(req.user?.id)) return res.status(403).json({ error: 'Daily history is not enabled for this account.' });
  try {
    const bars = await getResearchHistory(symbol);
    return res.json({ symbol, source: 'twelvedata', bars });
  } catch {
    return res.status(502).json({ error: 'No valid completed daily series received.' });
  }
});

/**
 * The Stooq wire shape.
 *
 * The connector caches a daily OHLC bar — `open/high/low/close/volume/date`,
 * no `price` and no change. The macro page's `StooqQuote` interface declared
 * `{ symbol, price, change, changePct }`, none of which has ever existed on
 * the wire, so `q.price.toFixed(2)` would have thrown the moment real data
 * reached it. It never did, because the page read the data off the wrong
 * endpoint and then type-guarded it away.
 *
 * `sessionChange` is named for what it is: close against the *same* bar's
 * open. It is not the day-over-day change a "+0.21%" normally means, and the
 * connector's cache holds one bar, so calling it `change` would be a guess
 * dressed as a measurement.
 */
interface StooqWire {
  symbol: string;
  price: number;
  sessionChange: number;
  sessionChangePct: number;
  date: string;
  source: 'stooq';
}

function toWire(q: StooqQuote): StooqWire {
  return {
    symbol: q.symbol,
    price: q.close,
    sessionChange: q.close - q.open,
    sessionChangePct: q.open > 0 ? ((q.close - q.open) / q.open) * 100 : 0,
    date: q.date,
    source: 'stooq',
  };
}

// GET /api/macro — all macro data (FRED + CBOE + Stooq)
router.get('/', (_req, res) => {
  const cboe = getCBOEData();
  const macro = getMacroData();
  const stooq = Array.from(getStooqQuotes().values()).map(toWire);

  res.json({
    cboe,
    fred: macro,
    futures: stooq.filter(q => ['GOLD', 'SILVER', 'OIL', 'NATGAS', 'DXY'].includes(q.symbol)),
    indices: stooq.filter(q => ['SPX', 'NDX', 'DJIA', 'VIX'].includes(q.symbol)),
    yields: stooq.filter(q => ['TNX', 'FVX', 'TYX'].includes(q.symbol)),
    updatedAt: new Date().toISOString(),
  });
});

// GET /api/macro/vix — VIX term structure
router.get('/vix', (_req, res) => {
  const cboe = getCBOEData();
  // 503, not a 200 carrying an `error` key. A caller that checks the status
  // code was being told the request succeeded.
  if (!cboe) {
    return res.status(503).json({ error: 'VIX data not yet loaded' });
  }
  res.json({
    vix: cboe.vix,
    vix9d: cboe.vix9d,
    vix3m: cboe.vix3m,
    vix6m: cboe.vix6m,
    vix1y: cboe.vix1y,
    // Published for the first time here: the connector fetches VXN from Cboe,
    // and the macro page has had a `vxn` field rendering a permanent "—"
    // because nothing ever sent it.
    vxn: cboe.vxn,
    // Each tenor is a number or null. A failed tenor used to be published as
    // 0, a VIX of zero stated as a reading; `vixUnavailable` names why.
    ...(cboe.vixUnavailable ? { vixUnavailable: cboe.vixUnavailable } : {}),
    // The put/call ratios the panel displays. Null when Cboe's statistics
    // endpoint refuses, and null is not 0 — see `CBOEData`.
    putCallRatioEquity: cboe.putCallRatioEquity,
    putCallRatioIndex: cboe.putCallRatioIndex,
    ...(cboe.putCallUnavailable ? { putCallUnavailable: cboe.putCallUnavailable } : {}),
    // `termStructure: 'contango'` used to be here as a string constant — a
    // regime label that was never computed from the curve it sat next to, and
    // that nothing consumed. Removed rather than invented: deriving it is a
    // feature, not a bug fix.
    updatedAt: cboe.updatedAt,
  });
});

// GET /api/macro/pcr — put/call ratios
router.get('/pcr', (_req, res) => {
  const cboe = getCBOEData();
  res.json(cboe ?? { error: 'CBOE data not yet loaded' });
});

// GET /api/macro/crypto — crypto market data
router.get('/crypto', (_req, res) => {
  const quotes = Array.from(getCryptoQuotes().values());
  const global = getCryptoGlobal();
  res.json({ quotes, global });
});

// GET /api/macro/quotes — spot prices from TwelveData
//
// The Yahoo half of this merge is gone. That connector is refused by the
// rights gate and never starts, so `getYahooQuotes()` returned an empty Map
// and the merge was a no-op over a source the backend has committed to not
// contacting. Importing it here kept a live reference to data we do not take.
router.get('/quotes', (_req, res) => {
  const quotes = Array.from(getSpotQuotes().values(), boardQuote);
  res.json({ quotes });
});

// GET /api/macro/treasury — Debt to the Penny (U.S. Treasury FiscalData).
// `debt: null` until a readable row arrives; never a zero debt.
router.get('/treasury', (_req, res) => {
  res.json({ debt: getTreasuryDebt(), source: 'U.S. Treasury FiscalData' });
});

// GET /api/macro/eia — EIA crude stocks, WTI, Brent and Henry Hub. A series
// EIA has not answered for is absent from `readings`, never a zero.
router.get('/eia', (_req, res) => {
  res.json({
    readings: getEiaReadings(),
    source: 'U.S. Energy Information Administration',
    note: 'period is the week or day the value is for, the vendor\'s own field.',
  });
});

// GET /api/macro/cot — CFTC Traders in Financial Futures, latest per market.
router.get('/cot', (_req, res) => {
  res.json({
    reports: getCotReports(),
    source: 'CFTC Commitments of Traders',
    note: 'Weekly. reportDate is the Tuesday the positions are as of, not the release day.',
  });
});

export default router;
