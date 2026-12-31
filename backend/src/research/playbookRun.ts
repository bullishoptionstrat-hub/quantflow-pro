/**
 * PLAYBOOK RUN — imported 1-minute CSVs → the three frozen Phase 3 playbooks
 * (P-001 opening-range breakout, P-002 intraday momentum, P-003 spring / failed
 * auction), per symbol, as JSON.
 *
 * It is a harness, not a fourth detector: each cell is the playbook's own
 * `detect*` and `summarise*` over one symbol's bars, unchanged. It adds three
 * things and nothing else:
 *
 * 1. One config naming what each playbook needs, with no defaults. A cost, an
 *    instrument spec, a bin size or a value-area basis that is not supplied is
 *    refused by name; none is filled in.
 * 2. An optional `manifest` — the `manifest.json` that `research:alpaca-bars`
 *    writes beside its CSVs. When supplied, every file it is asked to read must
 *    be listed there as OK with the same SHA-256, the timestamp convention must
 *    match, and its dataset is classified for DISPLAY in the running business
 *    mode. PROHIBITED and unregistered datasets are refused; UNVERIFIED is run
 *    and its class is printed on the report, the connector gate's rule.
 * 3. A report that says what it is. Results are per symbol and never pooled:
 *    each hypothesis file sets its sample floor per instrument, so two
 *    correlated symbols are not one sample of twice the size. No rate is
 *    published below `MIN_PUBLISHABLE_SAMPLE` — that is each summary's own rule,
 *    and this file passes the summary through untouched.
 *
 * A playbook refused for one symbol (P-001 is registered for SPY and QQQ only)
 * does not refuse the run: that cell reports REFUSED with the detector's own
 * reasons, and the other cells run.
 *
 * Deterministic: no clock, no randomness, no environment. The business mode is
 * an argument, so the caller (route or CLI) reads it and this stays pure.
 */
import { createHash } from 'node:crypto';
import { importBarsCsv, BarDataset, TimestampMarks } from '../market/barImport';
import type { Bar } from '../market/bar';
import { stableStringify } from './setupReplay';
import { classify, BusinessMode } from '../provenance/rights';
import { costModelRefusals, instrumentRefusals, CostModel, CostInstrument } from './costModel';
import { MIN_PUBLISHABLE_SAMPLE } from '../persistence/types';
import {
  detectOpeningRangeBreakout, openingRangeRefusals, summariseOpeningRangeBreakout,
  OPENING_RANGE_RULES_VERSION, P001_HYPOTHESIS, P001_INSTRUMENTS,
} from '../playbooks/openingRangeBreakout';
import {
  detectIntradayMomentum, intradayMomentumRefusals, summariseIntradayMomentum,
  INTRADAY_MOMENTUM_RULES_VERSION, P002_HYPOTHESIS,
} from '../playbooks/intradayMomentum';
import {
  detectSpringFailedAuction, springRefusals, summariseSpringFailedAuction,
  SPRING_RULES_VERSION, P003_HYPOTHESIS, ValueAreaBasis,
} from '../playbooks/springFailedAuction';

export const PLAYBOOK_RUN_VERSION = 'playbook-run/1';
export const PLAYBOOK_IDS = ['P-001', 'P-002', 'P-003'] as const;
export type PlaybookId = (typeof PLAYBOOK_IDS)[number];
/** More symbols per call is more engine time per request; the CLI has no other reason to want more. */
export const MAX_PLAYBOOK_SYMBOLS = 8;
/** The only manifest writer this reads. A different tool's file is refused, not guessed at. */
export const ALPACA_MANIFEST_TOOL = 'alpaca-bars/1';

export interface PlaybookRunConfig {
  symbols: string[];
  timestampMarks: TimestampMarks;
  /** Per symbol; required for every symbol when P-001 or P-003 is requested. */
  instruments?: Record<string, CostInstrument>;
  playbooks: {
    'P-001'?: { costs: CostModel };
    'P-002'?: { costBpRoundTrip: number };
    'P-003'?: { costs: CostModel; basis: ValueAreaBasis; binSize: Record<string, number> };
  };
  manifest?: unknown;
}

export type PlaybookRunResult = { status: 'OK'; report: Record<string, unknown> } | { status: 'REFUSED'; reasons: string[] };

const SYMBOL = /^[A-Z0-9.]{1,10}$/;
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const unknownKeys = (o: Record<string, unknown>, allowed: readonly string[], at: string): string[] =>
  Object.keys(o).filter((k) => !allowed.includes(k)).map((k) => `${at}.${k}: unknown field`);

/** Structural refusals for the config. Symbol-specific refusals come later, per cell. */
export function playbookRunConfigRefusals(c: unknown): string[] {
  if (!isObj(c)) return ['config: not an object'];
  const r = unknownKeys(c, ['symbols', 'timestampMarks', 'instruments', 'playbooks', 'manifest'], 'config');
  const symbols = Array.isArray(c.symbols) ? c.symbols : null;
  if (symbols === null || symbols.length === 0) r.push('config.symbols: a non-empty list of symbols is required');
  else {
    if (symbols.length > MAX_PLAYBOOK_SYMBOLS) r.push(`config.symbols: at most ${MAX_PLAYBOOK_SYMBOLS} per run`);
    for (const s of symbols) if (typeof s !== 'string' || !SYMBOL.test(s)) r.push(`config.symbols: ${JSON.stringify(s)} is not a symbol`);
    if (new Set(symbols).size !== symbols.length) r.push('config.symbols: a symbol is listed twice');
  }
  const syms = (symbols ?? []).filter((s): s is string => typeof s === 'string');
  if (c.timestampMarks !== 'OPEN' && c.timestampMarks !== 'CLOSE') r.push('config.timestampMarks: must be OPEN or CLOSE (no default)');

  const pb = c.playbooks;
  if (!isObj(pb)) { r.push('config.playbooks: an object naming at least one of P-001, P-002, P-003 is required'); return r; }
  r.push(...unknownKeys(pb, PLAYBOOK_IDS, 'config.playbooks'));
  const requested = PLAYBOOK_IDS.filter((id) => pb[id] !== undefined);
  if (requested.length === 0) r.push('config.playbooks: name at least one of P-001, P-002, P-003');

  if (pb['P-001'] !== undefined) {
    const p = pb['P-001'];
    if (!isObj(p)) r.push('config.playbooks.P-001: must be an object');
    else {
      r.push(...unknownKeys(p, ['costs'], 'config.playbooks.P-001'));
      r.push(...costModelRefusals(p.costs).map((x) => `config.playbooks.P-001.costs: ${x}`));
    }
  }
  if (pb['P-002'] !== undefined) {
    const p = pb['P-002'];
    if (!isObj(p)) r.push('config.playbooks.P-002: must be an object');
    else {
      r.push(...unknownKeys(p, ['costBpRoundTrip'], 'config.playbooks.P-002'));
      r.push(...intradayMomentumRefusals([], p as Record<string, number>).map((x) => `config.playbooks.P-002: ${x}`));
    }
  }
  if (pb['P-003'] !== undefined) {
    const p = pb['P-003'];
    if (!isObj(p)) r.push('config.playbooks.P-003: must be an object');
    else {
      r.push(...unknownKeys(p, ['costs', 'basis', 'binSize'], 'config.playbooks.P-003'));
      r.push(...costModelRefusals(p.costs).map((x) => `config.playbooks.P-003.costs: ${x}`));
      if (p.basis !== 'VOLUME' && p.basis !== 'TPO') r.push("config.playbooks.P-003.basis: 'VOLUME' or 'TPO' is required (no default)");
      if (!isObj(p.binSize)) r.push('config.playbooks.P-003.binSize: an object of symbol to bin width is required (no default fits every instrument)');
      else {
        for (const s of syms) {
          const b = p.binSize[s];
          if (typeof b !== 'number' || !Number.isFinite(b) || !(b > 0)) r.push(`config.playbooks.P-003.binSize.${s}: a finite positive bin width is required`);
        }
        for (const k of Object.keys(p.binSize)) if (!syms.includes(k)) r.push(`config.playbooks.P-003.binSize.${k}: not in config.symbols`);
      }
    }
  }

  const needsInstrument = pb['P-001'] !== undefined || pb['P-003'] !== undefined;
  if (c.instruments !== undefined && !isObj(c.instruments)) r.push('config.instruments: must be an object of symbol to tick spec');
  else if (needsInstrument && c.instruments === undefined) r.push('config.instruments: required for P-001 and P-003 (tick size, tick value, point value per symbol; no default)');
  else if (isObj(c.instruments)) {
    if (needsInstrument) for (const s of syms) r.push(...instrumentRefusals(c.instruments[s]).map((x) => `config.instruments.${s}: ${x}`));
    for (const k of Object.keys(c.instruments)) if (!syms.includes(k)) r.push(`config.instruments.${k}: not in config.symbols`);
  }
  return r;
}

export interface ManifestCheck {
  tool: string;
  dataset: string;
  feed: unknown;
  adjustment: unknown;
  requested: unknown;
  rights: { capability: 'DISPLAY'; mode: BusinessMode; rightsClass: string; reason: string };
  files: { symbol: string; sha256: string; matches: true }[];
}

/**
 * The manifest must vouch for every file this run reads, byte for byte. A file
 * edited after the fetch, a symbol the fetch failed on, or a different
 * timestamp convention is refused: the manifest's preflight and provenance
 * describe the file it hashed, and a run over a different file would carry a
 * description that is not its own.
 */
export function manifestRefusals(
  m: unknown, cfg: Pick<PlaybookRunConfig, 'symbols' | 'timestampMarks'>, csv: Record<string, string>, mode: BusinessMode,
): { reasons: string[]; check: ManifestCheck | null } {
  if (!isObj(m)) return { reasons: ['config.manifest: must be the manifest.json object written by research:alpaca-bars'], check: null };
  const r: string[] = [];
  if (m.tool !== ALPACA_MANIFEST_TOOL) r.push(`config.manifest.tool: ${JSON.stringify(m.tool)} is not ${ALPACA_MANIFEST_TOOL}, the only manifest this reads`);
  if (m.timeframe !== '1Min') r.push(`config.manifest.timeframe: ${JSON.stringify(m.timeframe)}; the playbooks read 1-minute bars only`);
  if (m.timestampMarks !== cfg.timestampMarks) r.push(`config.manifest.timestampMarks: the manifest says ${JSON.stringify(m.timestampMarks)}, the config says ${cfg.timestampMarks}`);
  const dataset = typeof m.dataset === 'string' ? m.dataset : null;
  let rights: ManifestCheck['rights'] | null = null;
  if (dataset === null) r.push('config.manifest.dataset: missing');
  else {
    const d = classify(dataset, 'DISPLAY', mode);
    rights = { capability: 'DISPLAY', mode, rightsClass: d.rightsClass, reason: d.reason };
    // The connector gate's rule: PROHIBITED (and an unregistered dataset) refuse;
    // UNVERIFIED runs and says so on the report.
    if (d.rightsClass === 'PROHIBITED' || d.rightsClass === 'UNKNOWN_DATASET') r.push(`config.manifest.dataset: ${d.reason}`);
  }
  const files = Array.isArray(m.files) ? m.files.filter(isObj) : null;
  const matched: ManifestCheck['files'] = [];
  if (files === null) r.push('config.manifest.files: missing');
  else for (const s of cfg.symbols) {
    const entries = files.filter((f) => f.symbol === s);
    if (entries.length !== 1) { r.push(`config.manifest.files: ${s} is listed ${entries.length} times; exactly once is required`); continue; }
    const f = entries[0]!;
    if (f.status !== 'OK') { r.push(`config.manifest.files: ${s} is ${JSON.stringify(f.status)} in the manifest, so it has no vouched file`); continue; }
    const text = csv[s];
    if (text === undefined) continue; // named by the csv check
    const got = sha(text);
    if (f.sha256 !== got) { r.push(`config.manifest.files: ${s} does not match the manifest (manifest ${String(f.sha256)}, file ${got}); the file changed after it was fetched`); continue; }
    matched.push({ symbol: s, sha256: got, matches: true });
  }
  if (r.length > 0 || dataset === null || rights === null) return { reasons: r, check: null };
  return {
    reasons: [],
    check: { tool: String(m.tool), dataset, feed: m.feed ?? null, adjustment: m.adjustment ?? null, requested: m.requested ?? null, rights, files: matched },
  };
}

function datasetSummary(d: BarDataset) {
  return {
    provenance: d.provenance, contentId: d.contentId, symbol: d.symbol, tf: d.tf,
    timestampMarks: d.timestampMarks, coverage: d.coverage, gaps: d.gaps, rejected: d.rejected,
  };
}

type Cell =
  | { symbol: string; status: 'OK'; counts: Record<string, number>; summary: unknown; events: unknown[] }
  | { symbol: string; status: 'REFUSED'; reasons: string[] };

function countKinds(events: readonly { kind: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events) out[e.kind] = (out[e.kind] ?? 0) + 1;
  return out;
}

/**
 * One (playbook, symbol) cell. A detector throws only on refusals (checked
 * first) and on states it calls unreachable; either becomes a REFUSED cell
 * carrying the message, never a 500 and never a silently empty cell.
 */
function cell(symbol: string, refusals: string[], run: () => { events: { kind: string }[]; summary: unknown }): Cell {
  if (refusals.length > 0) return { symbol, status: 'REFUSED', reasons: refusals };
  try {
    const { events, summary } = run();
    return { symbol, status: 'OK', counts: countKinds(events), summary, events };
  } catch (e) {
    return { symbol, status: 'REFUSED', reasons: [`detector refused: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

export function runPlaybooks(input: { config: unknown; csv: Record<string, string> }, mode: BusinessMode): PlaybookRunResult {
  const refusals = playbookRunConfigRefusals(input.config);
  if (refusals.length > 0) return { status: 'REFUSED', reasons: refusals };
  const cfg = input.config as PlaybookRunConfig;

  const datasets: Record<string, BarDataset> = {};
  const reasons: string[] = [];
  for (const s of cfg.symbols) {
    const text = input.csv[s];
    if (text === undefined) { reasons.push(`csv: no file supplied for ${s}`); continue; }
    const d = importBarsCsv(text, { symbol: s, timestampMarks: cfg.timestampMarks, source: 'USER_IMPORT' });
    if (d.status !== 'OK') { reasons.push(...d.reasons.map((x) => `${s}: ${x}`)); continue; }
    datasets[s] = d;
  }
  for (const k of Object.keys(input.csv)) if (!cfg.symbols.includes(k)) reasons.push(`csv.${k}: not named in config.symbols`);
  let manifest: ManifestCheck | null = null;
  if (cfg.manifest !== undefined) {
    const m = manifestRefusals(cfg.manifest, cfg, input.csv, mode);
    reasons.push(...m.reasons);
    manifest = m.check;
  }
  if (reasons.length > 0) return { status: 'REFUSED', reasons };

  const bars = (s: string): Bar[] => datasets[s]!.bars;
  const inst = (s: string): CostInstrument => cfg.instruments![s]!;
  const pb = cfg.playbooks;

  const playbooks = PLAYBOOK_IDS.map((id) => {
    const head = id === 'P-001'
      ? { id, hypothesis: P001_HYPOTHESIS, rulesVersion: OPENING_RANGE_RULES_VERSION, registeredFor: [...P001_INSTRUMENTS] }
      : id === 'P-002'
        ? { id, hypothesis: P002_HYPOTHESIS, rulesVersion: INTRADAY_MOMENTUM_RULES_VERSION, registeredFor: null }
        : { id, hypothesis: P003_HYPOTHESIS, rulesVersion: SPRING_RULES_VERSION, registeredFor: null };
    if (pb[id] === undefined) return { ...head, requested: false, params: null, cells: [] as Cell[] };
    let params: unknown;
    let cells: Cell[];
    if (id === 'P-001') {
      const costs = pb['P-001']!.costs;
      params = { costs };
      cells = cfg.symbols.map((s) => {
        const p = { costs, instrument: inst(s) };
        return cell(s, openingRangeRefusals(bars(s), p), () => {
          const events = detectOpeningRangeBreakout(bars(s), p);
          return { events, summary: summariseOpeningRangeBreakout(events, s) };
        });
      });
    } else if (id === 'P-002') {
      const p = { costBpRoundTrip: pb['P-002']!.costBpRoundTrip };
      params = p;
      cells = cfg.symbols.map((s) => cell(s, intradayMomentumRefusals(bars(s), p), () => {
        const events = detectIntradayMomentum(bars(s), p);
        return { events, summary: summariseIntradayMomentum(events) };
      }));
    } else {
      const c = pb['P-003']!;
      params = { costs: c.costs, basis: c.basis, binSize: c.binSize };
      cells = cfg.symbols.map((s) => {
        const p = { costs: c.costs, basis: c.basis, binSize: c.binSize[s]!, instrument: inst(s) };
        return cell(s, springRefusals(bars(s), p), () => {
          const events = detectSpringFailedAuction(bars(s), p);
          return { events, summary: summariseSpringFailedAuction(events) };
        });
      });
    }
    return { ...head, requested: true, params, cells };
  });

  return {
    status: 'OK',
    report: {
      kind: 'PLAYBOOK_RUN',
      version: PLAYBOOK_RUN_VERSION,
      scope: 'The three frozen Phase 3 playbooks (P-001, P-002, P-003) run over the imported bars, per symbol. Each is a pre-registered hypothesis, not a trading rule; the detectors are the playbooks\' own and run at their frozen definitions. Results are never pooled across symbols, and no rate, mean or interval is published below the per-instrument floor. Nothing here is evidence of an edge.',
      notPooled: 'Each hypothesis file sets its sample floor per instrument, so results are reported per symbol and never combined.',
      minSample: MIN_PUBLISHABLE_SAMPLE,
      configHash: sha(stableStringify(input.config)),
      timestampMarks: cfg.timestampMarks,
      manifest,
      datasets: cfg.symbols.map((s) => datasetSummary(datasets[s]!)),
      playbooks,
    },
  };
}
