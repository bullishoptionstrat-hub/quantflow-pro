/**
 * One trade date of the recorded tape → the NDJSON `tapeSource.ts` reads.
 * Pure over a `TapeStore`, so the export CLI and the tests run the same code.
 */
import { decodeBatch, TapeRow, TapeStore } from '../persistence/tape';
import { tapeRowToLines } from './tapeSource';

export type TapeExport =
  | { status: 'OK'; text: string; batches: number; prints: number; duplicates: number; quotes: number }
  | { status: 'FAILED'; reason: string };

export async function exportTapeDay(store: TapeStore, tradeDate: string): Promise<TapeExport> {
  const batches = await store.batchesFor(tradeDate);
  const byId = new Map<string, TapeRow>();
  let total = 0;
  for (const b of batches) {
    let rows: TapeRow[];
    try { rows = decodeBatch(b); } catch (err) {
      return { status: 'FAILED', reason: `${tradeDate}: batch starting ${b.first_trade_at} failed its check — ${(err as Error).message}` };
    }
    total += rows.length;
    for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r);
  }
  const rows = [...byId.values()].sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lines = rows.flatMap(tapeRowToLines);
  return {
    status: 'OK',
    text: lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''),
    batches: batches.length,
    prints: rows.length,
    duplicates: total - rows.length,
    quotes: lines.filter((l) => l.type === 'quote').length,
  };
}
