import 'dotenv/config';
/**
 * npm run research:playbooks -- --config <config.json> (--dir <alpaca-out-dir> | --csv SYM=<file> ...) [--out <report.json>]
 *
 * Runs P-001, P-002 and P-003 (whichever `config.playbooks` names) over imported
 * 1-minute bars, per symbol. `--dir` reads `research:alpaca-bars` output: its
 * `manifest.json` becomes `config.manifest`, and `<dir>/<SYMBOL>.csv` is read
 * for each of `config.symbols`; every file must match the manifest's SHA-256.
 * The business mode comes from BUSINESS_MODE, as the server's does.
 *
 * Writes the report (or the refusal) as stable JSON; exits 1 on refusal, 2 on usage.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runPlaybooks } from '../../src/research/playbookRun';
import { stableStringify } from '../../src/research/setupReplay';
import { resolveBusinessMode } from '../../src/provenance/rights';

const args = process.argv.slice(2);
let configPath: string | null = null, out: string | null = null, dir: string | null = null;
const csv: Record<string, string> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]!, v = args[i + 1];
  if (a === '--config' && v !== undefined) { configPath = v; i++; }
  else if (a === '--out' && v !== undefined) { out = v; i++; }
  else if (a === '--dir' && v !== undefined) { dir = v; i++; }
  else if (a === '--csv' && v !== undefined && v.includes('=')) {
    csv[v.slice(0, v.indexOf('='))] = readFileSync(v.slice(v.indexOf('=') + 1), 'utf8'); i++;
  } else { console.error(`unrecognised argument: ${a}`); process.exit(2); }
}
if (configPath === null) { console.error('--config is required'); process.exit(2); }
if (dir !== null && Object.keys(csv).length > 0) { console.error('use --dir or --csv, not both'); process.exit(2); }
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (dir !== null) {
  if (config.manifest !== undefined) { console.error('--dir supplies the manifest; remove config.manifest'); process.exit(2); }
  const m = join(dir, 'manifest.json');
  if (!existsSync(m)) { console.error(`${m} not found; --dir expects research:alpaca-bars output`); process.exit(2); }
  config.manifest = JSON.parse(readFileSync(m, 'utf8'));
  for (const s of Array.isArray(config.symbols) ? config.symbols : []) {
    const f = join(dir, `${s}.csv`);
    if (existsSync(f)) csv[s] = readFileSync(f, 'utf8');
  }
}
const result = runPlaybooks({ config, csv }, resolveBusinessMode());
const text = stableStringify(result);
if (out !== null) writeFileSync(out, text); else process.stdout.write(text);
process.exitCode = result.status === 'OK' ? 0 : 1;
