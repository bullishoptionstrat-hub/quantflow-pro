/**
 * The /setups PLAYBOOKS panel: its inputs, their validation, the request body
 * for `POST /api/setups/playbooks`, and the wire types of its report.
 *
 * Pure: nothing here reaches the network or the Supabase client, so a test can
 * import it directly (the `setupInputs.ts` rule).
 *
 * Nothing has a default. The files are named by their symbol (`SPY.csv`, which
 * is what `research:alpaca-bars` writes); a `manifest.json` among them is sent
 * as `config.manifest` and the backend holds every file to it byte for byte.
 * The instrument spec and the P-003 bin size are typed once and apply to every
 * file — the panel says so — and the backend still receives them per symbol.
 *
 * Rates: a cell shows a rate only when the backend published one AND its own
 * `measured` count reaches the floor the backend states. A rate sent below its
 * floor is not shown, the `lib/ledger.ts` rule.
 */
import { MIN_SAMPLE } from './journal'

export const PLAYBOOK_IDS = ['P-001', 'P-002', 'P-003'] as const
export type PlaybookId = typeof PLAYBOOK_IDS[number]

export const PLAYBOOK_TITLES: Record<PlaybookId, string> = {
  'P-001': 'Opening-range breakout',
  'P-002': 'Intraday momentum (first half hour → last half hour)',
  'P-003': 'Spring / failed auction',
}

export interface PlaybookInputs {
  /** symbol → CSV text, from files named SYMBOL.csv */
  files: Record<string, string>
  fileProblems: string[]
  manifest: unknown | null
  manifestProblem: string | null
  marks: '' | 'OPEN' | 'CLOSE'
  run: Record<PlaybookId, boolean>
  commission: string
  slippageTicks: string
  tickSize: string
  tickValue: string
  pointValue: string
  costBp: string
  basis: '' | 'VOLUME' | 'TPO'
  binSize: string
}

export const EMPTY_PLAYBOOK_INPUTS: PlaybookInputs = {
  files: {}, fileProblems: [], manifest: null, manifestProblem: null, marks: '',
  run: { 'P-001': false, 'P-002': false, 'P-003': false },
  commission: '', slippageTicks: '', tickSize: '', tickValue: '', pointValue: '', costBp: '', basis: '', binSize: '',
}

const SYMBOL_FILE = /^([A-Za-z0-9.]{1,10})\.csv$/i

/** `SPY.csv` → `SPY`. Anything else is not a bar file this panel can place. */
export function symbolFromFileName(name: string): string | null {
  const m = SYMBOL_FILE.exec(name.trim())
  return m ? m[1]!.toUpperCase() : null
}

/**
 * Sort picked files into bar files and a manifest. A name that is not
 * SYMBOL.csv or manifest.json, a symbol picked twice, more than one manifest,
 * or a manifest that is not JSON is a named problem, never a guess.
 */
export function placeFiles(picked: { name: string; text: string }[]): Pick<PlaybookInputs, 'files' | 'fileProblems' | 'manifest' | 'manifestProblem'> {
  const files: Record<string, string> = {}
  const fileProblems: string[] = []
  let manifest: unknown | null = null
  let manifestProblem: string | null = null
  let manifests = 0
  for (const f of picked) {
    if (f.name.trim().toLowerCase() === 'manifest.json') {
      manifests++
      try { manifest = JSON.parse(f.text) } catch { manifestProblem = 'manifest.json is not valid JSON' }
      continue
    }
    const s = symbolFromFileName(f.name)
    if (s === null) { fileProblems.push(`${f.name}: name a bar file SYMBOL.csv`); continue }
    if (files[s] !== undefined) { fileProblems.push(`${s}: picked twice`); continue }
    files[s] = f.text
  }
  if (manifests > 1) { manifest = null; manifestProblem = 'more than one manifest.json was picked' }
  return { files, fileProblems, manifest, manifestProblem }
}

const parsed = (s: string): number | null => {
  const t = s.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}
const nonNeg = (s: string) => { const n = parsed(s); return n !== null && n >= 0 }
const positive = (s: string) => { const n = parsed(s); return n !== null && n > 0 }

/** Which required inputs are missing or unreadable. Empty means ready. */
export function missingPlaybookInputs(i: PlaybookInputs): string[] {
  const m: string[] = []
  if (Object.keys(i.files).length === 0) m.push('At least one bar file named SYMBOL.csv')
  m.push(...i.fileProblems)
  if (i.manifestProblem !== null) m.push(i.manifestProblem)
  if (i.marks === '') m.push('Timestamp convention')
  if (!PLAYBOOK_IDS.some((id) => i.run[id])) m.push('At least one playbook')
  if (i.run['P-001'] || i.run['P-003']) {
    if (!nonNeg(i.commission)) m.push('Commission per unit, round trip (a non-negative number)')
    if (!nonNeg(i.slippageTicks)) m.push('Slippage ticks, round trip (a non-negative number)')
    if (!positive(i.tickSize)) m.push('Tick size (a positive number)')
    if (!positive(i.tickValue)) m.push('Tick value (a positive number)')
    if (!positive(i.pointValue)) m.push('Point value (a positive number)')
  }
  if (i.run['P-002'] && !nonNeg(i.costBp)) m.push('P-002 round-trip cost in basis points (a non-negative number)')
  if (i.run['P-003']) {
    if (i.basis === '') m.push('P-003 value-area basis')
    if (!positive(i.binSize)) m.push('P-003 bin size (a positive number)')
  }
  return m
}

/** The request body. Call only when `missingPlaybookInputs` is empty. */
export function playbookBody(i: PlaybookInputs): { config: Record<string, unknown>; csv: Record<string, string> } {
  const symbols = Object.keys(i.files).sort()
  const perSymbol = <T>(v: T) => Object.fromEntries(symbols.map((s) => [s, v]))
  const costs = { commissionPerUnit: parsed(i.commission), slippageTicks: parsed(i.slippageTicks) }
  const playbooks: Record<string, unknown> = {}
  if (i.run['P-001']) playbooks['P-001'] = { costs }
  if (i.run['P-002']) playbooks['P-002'] = { costBpRoundTrip: parsed(i.costBp) }
  if (i.run['P-003']) playbooks['P-003'] = { costs, basis: i.basis, binSize: perSymbol(parsed(i.binSize)) }
  const config: Record<string, unknown> = { symbols, timestampMarks: i.marks, playbooks }
  if (i.run['P-001'] || i.run['P-003']) {
    config.instruments = perSymbol({ tickSize: parsed(i.tickSize), tickValue: parsed(i.tickValue), pointValue: parsed(i.pointValue) })
  }
  if (i.manifest !== null) config.manifest = i.manifest
  return { config, csv: { ...i.files } }
}

// ─── Wire types (backend/src/research/playbookRun.ts) ─────────────────────

export interface PlaybookSummaryWire {
  rulesVersion: string
  hypothesis: string
  measured: number
  minSample: number
  suppressedReason: string | null
  // P-001 / P-003
  netWinRate?: number | null
  netWinRateInterval?: [number, number] | null
  meanGrossR?: number | null
  meanNetR?: number | null
  // P-002
  hitRate?: number | null
  hitRateInterval?: [number, number] | null
  meanNetBp?: number | null
  [k: string]: unknown
}

export interface PlaybookEventWire {
  kind: string
  knownAt: number
  date: string
  side?: string
  entry?: number
  exit?: number
  stop?: number
  target?: number
  netR?: number
  netBp?: number
  exitReason?: string
  reason?: string
  [k: string]: unknown
}

export type PlaybookCellWire =
  | { symbol: string; status: 'OK'; counts: Record<string, number>; summary: PlaybookSummaryWire; events: PlaybookEventWire[] }
  | { symbol: string; status: 'REFUSED'; reasons: string[] }

export interface PlaybookWire {
  id: PlaybookId
  hypothesis: string
  rulesVersion: string
  registeredFor: string[] | null
  requested: boolean
  params: unknown
  cells: PlaybookCellWire[]
}

export interface PlaybookRunReport {
  kind: 'PLAYBOOK_RUN'
  version: string
  scope: string
  notPooled: string
  minSample: number
  configHash: string
  timestampMarks: 'OPEN' | 'CLOSE'
  manifest: null | {
    tool: string; dataset: string; feed: unknown; adjustment: unknown; requested: unknown
    rights: { capability: 'DISPLAY'; mode: string; rightsClass: string; reason: string }
    files: { symbol: string; sha256: string; matches: true }[]
  }
  datasets: { symbol: string; provenance: string; contentId: string; gaps: unknown[]; rejected: unknown[] }[]
  playbooks: PlaybookWire[]
}

export type CellRate =
  | { kind: 'rate'; text: string }
  | { kind: 'suppressed'; text: string }

const pct = (x: number) => `${(x * 100).toFixed(1)}%`

/**
 * What a cell may say about a rate. Published only when the backend sent the
 * rate, its interval and its mean, and `measured` reaches the larger of the
 * backend's stated floor and this page's own.
 */
export function cellRate(id: PlaybookId, s: PlaybookSummaryWire, reportFloor: number): CellRate {
  const floor = Math.max(reportFloor, s.minSample, MIN_SAMPLE)
  const suppressed: CellRate = { kind: 'suppressed', text: s.suppressedReason ?? `n=${s.measured} of ${floor} — no rate yet` }
  if (s.measured < floor) return suppressed
  if (id === 'P-002') {
    if (s.hitRate == null || s.hitRateInterval == null || s.meanNetBp == null) return suppressed
    return { kind: 'rate', text: `hit ${pct(s.hitRate)} (95% CI ${pct(s.hitRateInterval[0])}–${pct(s.hitRateInterval[1])}) · mean net ${s.meanNetBp.toFixed(1)} bp · n=${s.measured}` }
  }
  if (s.netWinRate == null || s.netWinRateInterval == null || s.meanNetR == null) return suppressed
  return { kind: 'rate', text: `net R > 0 in ${pct(s.netWinRate)} (95% CI ${pct(s.netWinRateInterval[0])}–${pct(s.netWinRateInterval[1])}) · mean net ${s.meanNetR.toFixed(2)}R · n=${s.measured}` }
}

/** One event's result cell: net R or net bp as published, `—` when the event carries none. */
export function eventResult(e: PlaybookEventWire): string {
  if (typeof e.netR === 'number') return `${e.netR.toFixed(2)}R`
  if (typeof e.netBp === 'number') return `${e.netBp.toFixed(1)} bp`
  return '—'
}
