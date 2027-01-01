import 'dotenv/config';
/**
 * npm run tape:export -- --date 2026-12-28 --out tape-2026-12-28.ndjson
 *
 * Reads one ET trade date of `tradier_tape_batches`, checks every batch's
 * SHA-256 and print count, drops retransmissions (an identical vendor payload;
 * a reconnect can deliver a print twice) while keeping apart different prints
 * that share an id, orders by trade time, and writes the NDJSON that
 * `src/events/tapeSource.ts` reads back as a HistoricalOptionsSource. Prints a
 * one-line summary; exits 1 if any batch fails its check (nothing is written).
 */
import { writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { SupabaseTapeStore } from '../../src/persistence/tape';
import { exportTapeDay } from '../../src/events/tapeExport';

const args = process.argv.slice(2);
const opt: Record<string, string> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]!, v = args[i + 1];
  if ((a === '--date' || a === '--out') && v !== undefined) { opt[a.slice(2)] = v; i++; }
  else { console.error(`unrecognised argument: ${a}`); process.exit(2); }
}
if (!opt.date || !/^\d{4}-\d{2}-\d{2}$/.test(opt.date) || !opt.out) { console.error('required: --date YYYY-MM-DD --out <file>'); process.exit(2); }
const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
if (!url || !key) { console.error('set SUPABASE_URL and SUPABASE_SERVICE_KEY'); process.exit(2); }

(async () => {
  const store = new SupabaseTapeStore(createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }));
  const res = await exportTapeDay(store, opt.date!);
  if (res.status !== 'OK') { console.error(res.reason); process.exitCode = 1; return; }
  writeFileSync(opt.out!, res.text);
  console.log(`${opt.date}: ${res.batches} batch(es), ${res.prints} print(s), ${res.duplicates} retransmission(s) dropped, ${res.ambiguous} ambiguous id(s) kept apart, ${res.quotes} quote(s)`);
})();
