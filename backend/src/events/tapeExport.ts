/**
 * One trade date of the recorded tape → the NDJSON `tapeSource.ts` reads.
 * Pure over a `TapeStore`, so the export CLI and the tests run the same code.
 *
 * **What counts as a duplicate.** Only a proven retransmission: a row whose
 * vendor payload — every field but this process's receipt time — is identical
 * to one already kept. A reconnect can re-deliver a print, and two batches can
 * hold the same row; both collapse to one, keeping the earliest receipt.
 *
 * Sharing an id is NOT proof. Tradier sends no `seq` on some timesales, and
 * the id is then `tradier-<symbol>-<ms>-`, so two different prints of one
 * contract in one millisecond share it. Keeping the first row per id deleted
 * the second trade and called it a duplicate (external audit, 2026-12-31).
 * Rows that share an id with different payloads are all kept, each under the
 * id plus a short hash of its own payload, and the id is counted `ambiguous`.
 */
import { createHash } from 'node:crypto';
import { decodeBatch, TapeRow, TapeStore } from '../persistence/tape';
import { tapeRowToLines } from './tapeSource';

export type TapeExport =
  | {
    status: 'OK'; text: string; batches: number; prints: number;
    /** Rows dropped as retransmissions: identical vendor payload to a kept row. */
    duplicates: number;
    /** Ids carried by more than one distinct payload; every payload is kept, under a suffixed id. */
    ambiguous: number;
    quotes: number;
  }
  | { status: 'FAILED'; reason: string };

/** The row as the vendor sent it: everything except when this process received it. */
function payloadKey(r: TapeRow): string {
  const { rt: _receipt, ...vendor } = r;
  return JSON.stringify(vendor, Object.keys(vendor).sort());
}

export async function exportTapeDay(store: TapeStore, tradeDate: string): Promise<TapeExport> {
  const batches = await store.batchesFor(tradeDate);
  // id → payload → the kept row (earliest receipt)
  const byId = new Map<string, Map<string, TapeRow>>();
  let total = 0;
  for (const b of batches) {
    let rows: TapeRow[];
    try { rows = decodeBatch(b); } catch (err) {
      return { status: 'FAILED', reason: `${tradeDate}: batch starting ${b.first_trade_at} failed its check — ${(err as Error).message}` };
    }
    total += rows.length;
    for (const r of rows) {
      const variants = byId.get(r.id) ?? new Map<string, TapeRow>();
      const key = payloadKey(r);
      const kept = variants.get(key);
      if (!kept || (r.rt ?? Infinity) < (kept.rt ?? Infinity)) variants.set(key, r);
      byId.set(r.id, variants);
    }
  }
  const kept: TapeRow[] = [];
  let ambiguous = 0;
  for (const [id, variants] of byId) {
    if (variants.size === 1) { kept.push([...variants.values()][0]!); continue; }
    ambiguous++;
    for (const [key, r] of variants) {
      kept.push({ ...r, id: `${id}~${createHash('sha256').update(key).digest('hex').slice(0, 12)}` });
    }
  }
  const rows = kept.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lines = rows.flatMap(tapeRowToLines);
  return {
    status: 'OK',
    text: lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''),
    batches: batches.length,
    prints: rows.length,
    duplicates: total - rows.length,
    ambiguous,
    quotes: lines.filter((l) => l.type === 'quote').length,
  };
}
