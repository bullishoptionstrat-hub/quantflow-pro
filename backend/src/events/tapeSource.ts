/**
 * The recorded Tradier tape as a `HistoricalOptionsSource`.
 *
 * `tools/tape/export.ts` writes a day of `tradier_tape_batches` as NDJSON, one
 * line per record, each `{ "type": "trade" | "quote", "record": … }` where the
 * record is exactly the `RawTradeRecord` / `RawQuoteRecord` that `build.ts`
 * accepts. `recordedTapeSource` reads those lines back and yields Market Event
 * V2 through `build.ts`, so `importHistorical` and the §17 gate run on our own
 * tape the way they would on a vendor's.
 *
 * Capabilities are declared from what the recorder actually keeps, and they
 * are not flattering, on purpose:
 * - Tradier timesales carry no sale-condition codes, so `rawMessageType` is
 *   null on every trade. In `build.ts` a null code reads as a regular report;
 *   here it means "not delivered", which is why `saleConditions` is MISSING and
 *   the gate's code-semantics check cannot pass on this source.
 * - Cancels and corrections are refused upstream (`timesaleToPrint`), so
 *   `cancels` is MISSING: a cancelled trade stays in the tape as a report.
 * - The quote rides in the same timesale message, stamped with the trade's
 *   own time. Whether it is the book before or after the print is not stated
 *   by Tradier, so the pairing is `UNKNOWN`, never STRICTLY_BEFORE.
 */
import { buildQuoteEvent, buildTradeEvent, MalformedRecordError, RawQuoteRecord, RawTradeRecord } from './build';
import type { HistoricalOptionsSource, HistoricalRequest, SourceCapabilities, SourceItem, TradeQuoteEvidence } from './historical';
import type { QuoteEvent, TradeCancelEvent, TradeReportEvent } from './types';
import type { TapeRow } from '../persistence/tape';
import { marketDateOf } from '../market/civil';

export const TAPE_PROVIDER = 'tradier';
export const TAPE_DATASET_ID = 'TRADIER_STREAM';

export type TapeLine =
  | { type: 'trade'; record: RawTradeRecord }
  | { type: 'quote'; record: RawQuoteRecord };

/** One tape row as the records `build.ts` accepts: always a trade, a quote only if both sides came. */
export function tapeRowToLines(r: TapeRow): TapeLine[] {
  const common = {
    provider: TAPE_PROVIDER,
    datasetId: TAPE_DATASET_ID,
    providerEventId: r.id,
    eventTime: r.t,
    ...(r.rt !== null ? { quantflowReceiveTime: r.rt } : {}),
    // The series root is the identity (lifecycle, ids); the asset rides beside
    // it so a request for SPX finds SPXW.
    instrument: { underlying: r.r, underlyingAsset: r.u, expiry: r.e, strike: r.k, right: r.c },
    ...(r.x !== null ? { venue: r.x } : {}),
    rawSessionIdentifier: null,
    rawRecordRef: r.id,
    synthetic: false,
    replay: true,
  };
  const out: TapeLine[] = [{ type: 'trade', record: { ...common, price: r.p, size: r.s, rawMessageType: null, rawConditions: [] } }];
  if (r.b !== null && r.a !== null && r.qt !== null) {
    out.push({
      type: 'quote',
      record: { ...common, providerEventId: `${r.id}:q`, rawRecordRef: `${r.id}:q`, eventTime: r.qt,
        bid: r.b, ask: r.a, bidSize: null, askSize: null },
    });
  }
  return out;
}

const claim = (status: SourceCapabilities['trades']['status'], note: string): SourceCapabilities['trades'] =>
  ({ status, evidence: 'NOT_ESTABLISHED', note });

export function tapeCapabilities(): SourceCapabilities {
  return {
    provider: TAPE_PROVIDER,
    datasetId: TAPE_DATASET_ID,
    trades: claim('AVAILABLE', 'Every Tradier timesale that passed the adapter seam while the validator read VALIDATED.'),
    quotes: claim('AVAILABLE', 'The bid/ask carried on the same timesale; absent when either side was missing.'),
    tradeQuotes: claim('AMBIGUOUS', 'Quote and trade arrive in one message; Tradier does not say which came first.'),
    quoteStrictlyBeforeTrade: claim('MISSING', 'The quote carries the trade\'s own timestamp.'),
    instrumentDefinitions: claim('DERIVED', 'From the subscribed universe: root, expiry, strike, right.'),
    eventTime: claim('AVAILABLE', 'Timesale `date`, epoch ms.'),
    providerReceiveTime: claim('MISSING', 'Tradier sends no receive time.'),
    sequence: claim('MISSING', 'No sequence is recorded.'),
    saleConditions: claim('MISSING', 'Timesales carry no condition codes; null means not delivered, not regular.'),
    sessionIdentifier: claim('MISSING', 'No session field is delivered.'),
    cancels: claim('MISSING', 'Cancels and corrections are refused upstream and never recorded.'),
    venue: claim('AVAILABLE', 'Timesale `exch`.'),
  };
}

/**
 * Whether a line answers the request: its series OR its asset is the one
 * asked for, and its own event time falls on a market date inside
 * `[from, to]`, both ends inclusive. The source filters the dates because
 * `importHistorical` does not — a multi-day file used to import every day
 * under any request (external audit, 2026-12-31).
 */
function inRequest(line: TapeLine, req: HistoricalRequest): boolean {
  const i = line.record.instrument;
  if (i.underlying !== req.underlying && i.underlyingAsset !== req.underlying) return false;
  const d = marketDateOf(line.record.eventTime);
  if (d === null || d < req.from || d > req.to) return false;
  if (req.contracts && !req.contracts.some((c) => c.expiry === i.expiry && c.strike === i.strike && c.right === i.right)) return false;
  return true;
}

function built<E>(fn: () => E, ref: string | undefined): SourceItem<E> {
  try { return { ok: true, event: fn() }; } catch (err) {
    if (err instanceof MalformedRecordError) return { ok: false, reason: err.reason, ...(ref !== undefined ? { rawRecordRef: ref } : {}) };
    throw err;
  }
}

/** Read exported lines back as a source. A line that is not a tape record is rejected, counted, never dropped. */
export function recordedTapeSource(lines: readonly TapeLine[]): HistoricalOptionsSource {
  return {
    capabilities: tapeCapabilities,
    async *trades(req): AsyncIterable<SourceItem<TradeReportEvent | TradeCancelEvent>> {
      for (const l of lines) {
        if (l.type !== 'trade' || !inRequest(l, req)) continue;
        yield built(() => buildTradeEvent(l.record), l.record.rawRecordRef);
      }
    },
    async *quotes(req): AsyncIterable<SourceItem<QuoteEvent>> {
      for (const l of lines) {
        if (l.type !== 'quote' || !inRequest(l, req)) continue;
        yield built(() => buildQuoteEvent(l.record), l.record.rawRecordRef);
      }
    },
    async *tradeQuotes(req): AsyncIterable<SourceItem<TradeQuoteEvidence>> {
      const quotes = new Map<string, RawQuoteRecord>();
      for (const l of lines) if (l.type === 'quote') quotes.set(l.record.providerEventId!.replace(/:q$/, ''), l.record);
      for (const l of lines) {
        if (l.type !== 'trade' || !inRequest(l, req)) continue;
        const q = quotes.get(l.record.providerEventId!);
        yield built(() => ({
          trade: buildTradeEvent(l.record),
          quote: q ? buildQuoteEvent(q) : null,
          quoteRelation: 'UNKNOWN' as const,
        }), l.record.rawRecordRef);
      }
    },
    async providerReportedCount() { return null; },
  };
}

/** Parse an export file. Throws on a line that is not JSON or not a tape line, naming it. */
export function parseTapeLines(text: string): TapeLine[] {
  return text.split('\n').filter((l) => l.trim() !== '').map((l, i) => {
    const v = JSON.parse(l) as TapeLine;
    if ((v.type !== 'trade' && v.type !== 'quote') || typeof v.record !== 'object' || v.record === null) {
      throw new Error(`line ${i + 1} is not a tape record`);
    }
    return v;
  });
}
