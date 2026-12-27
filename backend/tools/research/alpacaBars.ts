import 'dotenv/config';
/**
 * npm run research:alpaca-bars -- --symbols SPY,QQQ --start <ISO> --end <ISO> --feed iex|sip --out <dir>
 *
 * Fetches Alpaca 1-minute bars and writes, per symbol, `<dir>/<SYMBOL>.csv` in
 * the format `/setups` and `research:setup-replay` accept, plus one
 * `<dir>/manifest.json` naming the feed, the timestamp convention (`OPEN`),
 * each file's SHA-256 and the importer's own preflight of it (gaps, rejected
 * rows, sessions). Nothing is written to the database. The keys travel in
 * request headers and are never printed.
 *
 * Exits 0 when every symbol arrived whole, 1 when any failed (a failed
 * symbol's partial bars are NOT written), 2 on a usage or rights refusal.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALPACA_FEEDS, ALPACA_SOURCE, AlpacaFeed, alpacaBarsToCsv, alpacaCredentials, alpacaRequestRefusals,
  fetchAlpacaBars,
} from '../../src/market/alpacaBars';
import { preflightBars } from '../../src/market/barPreflight';
import { mayOperateConnector, resolveBusinessMode } from '../../src/provenance/rights';

const args = process.argv.slice(2);
const opt: Record<string, string> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]!, v = args[i + 1];
  if (['--symbols', '--start', '--end', '--feed', '--out'].includes(a) && v !== undefined) { opt[a.slice(2)] = v; i++; }
  else { console.error(`unrecognised argument: ${a}`); process.exit(2); }
}
const missing = ['symbols', 'start', 'end', 'feed', 'out'].filter((k) => opt[k] === undefined);
if (missing.length > 0) { console.error(`required: ${missing.map((k) => `--${k}`).join(' ')}`); process.exit(2); }

const gate = mayOperateConnector(ALPACA_SOURCE, resolveBusinessMode());
if (!gate.allowed) { console.error(gate.reason); process.exit(2); }

const creds = alpacaCredentials(process.env);
if ('missing' in creds) { console.error(`set ${creds.missing.join(' and ')} (backend/.env); the keys are sent as headers only`); process.exit(2); }

const feed = opt.feed as AlpacaFeed;
const symbols = opt.symbols!.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const refusals = symbols.flatMap((symbol) => alpacaRequestRefusals({ symbol, start: opt.start, end: opt.end, feed })
  .map((r) => `${symbol}: ${r}`));
if (!ALPACA_FEEDS.includes(feed) || refusals.length > 0) { console.error(refusals.join('\n')); process.exit(2); }

(async () => {
  mkdirSync(opt.out!, { recursive: true });
  const files: unknown[] = [];
  let failed = 0;
  for (const symbol of symbols) {
    const res = await fetchAlpacaBars({ symbol, start: opt.start!, end: opt.end!, feed }, creds, (url, init) => fetch(url, init));
    if (res.status !== 'OK') {
      failed++;
      files.push({ symbol, status: 'FAILED', failure: res.failure, pagesReceived: res.pages, written: false });
      console.error(`${symbol}: FAILED after ${res.pages} page(s) — ${res.failure}`);
      continue;
    }
    const csv = alpacaBarsToCsv(res.bars);
    const file = `${symbol}.csv`;
    writeFileSync(join(opt.out!, file), csv);
    const pf = preflightBars(symbol, csv, 'OPEN');
    files.push({
      symbol, status: 'OK', file, sha256: createHash('sha256').update(csv).digest('hex'),
      bars: res.bars.length, pages: res.pages, vendorRowsRejected: res.rejected,
      preflight: { status: pf.status, keptBars: pf.keptBars, rejectedRows: pf.rejectedRows, gaps: pf.gaps, warnings: pf.warnings,
        days: pf.days.map((d) => ({ date: d.date, session: d.session, rthBars: d.rthBars, rthMinutes: d.rthMinutes })) },
    });
    console.log(`${symbol}: ${res.bars.length} bars, ${pf.gaps.count} gap(s), ${pf.gaps.insideRthMinutes ?? 'unknown'} RTH minute(s) missing, ${res.rejected.length} vendor row(s) rejected`);
  }
  const manifest = {
    tool: 'alpaca-bars/1',
    dataset: 'ALPACA_BARS',
    rights: { display: gate.rightsClass, mode: gate.mode, note: gate.reason },
    feed,
    adjustment: 'raw',
    timeframe: '1Min',
    timestampMarks: 'OPEN',
    timestampBasis: 'Alpaca documents t as the bar start (daily bars stamped 04:00Z = 00:00 ET); read from docs, not measured',
    requested: { start: opt.start, end: opt.end },
    fetchedAt: new Date().toISOString(),
    filled: 'never — a minute the vendor did not send is absent; see preflight.gaps',
    files,
  };
  writeFileSync(join(opt.out!, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  process.exitCode = failed > 0 ? 1 : 0;
})();
