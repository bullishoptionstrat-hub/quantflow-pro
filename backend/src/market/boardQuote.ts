import type { SpotQuote } from '../ingestion/connectors/twelveData';

// Display boundary only. Leave the raw vendor observation available to the existing
// ingestion pipeline. Never borrow the close, changes or clock from another feed.
export function boardQuote(q: SpotQuote): SpotQuote & { changeBasis: 'close' | 'vendor' | 'conflict' } {
  const prior = q.previousClose;
  if (typeof prior === 'number' && Number.isFinite(prior) && prior > 0) {
    const change = q.price - prior;
    return { ...q, change, changePct: (100 * change) / prior, changeBasis: 'close' };
  }
  if (q.change !== null && q.changePct !== null) {
    const implied = q.price - q.change;
    // Allow half a cent and half a percentage display digit of rounding error.
    if (implied <= 0 || Math.abs((100 * q.change) / implied - q.changePct) > 0.0051 + 0.51 / implied) {
      return { ...q, change: null, changePct: null, changeBasis: 'conflict' };
    }
  }
  return { ...q, changeBasis: 'vendor' };
}
