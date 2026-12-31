/**
 * Backtest trades into the journal, as PAPER.
 *
 * `POST /api/setups/backtest` runs the event-driven backtester over bars the
 * trader uploads (always EXPLORATORY). This turns its fills into journal
 * entries through `paperEntry`, so their process can be reviewed beside a
 * frozen ticket, and the `PAPER` tag keeps them out of every LIVE figure.
 *
 * The ticket each entry carries is built the way a replay idea's link fills
 * one: instrument, direction, setup ID (the idea's content hash), entry, stop
 * and the target price. No gate is answered, no model is picked, no budget or
 * cost is supplied, so the record shows that nothing was approved. Where the
 * fill came from is kept on the ticket's `origin`: the config hash, the fill
 * rule and the engine version.
 *
 * Re-importing is safe. An idea already journalled as PAPER is skipped and
 * counted, never replaced: the existing entry may hold the trader's review,
 * and replacing it would delete that. The key is the idea alone, not the run,
 * so the same idea from a LEVEL_TOUCH run and a NEXT_BAR run is one paper
 * trade, not two that would inflate the paper sample toward its floor.
 */
import { accountOf, setupKey, type JournalEntry } from './journal'
import { paperEntry } from './paperJournal'
import { SPEC_SOURCE, specFor } from './contractSpecs'
import { evaluateTicket, ticketRecord, STRICT_MIN_R, type TicketInput } from './tradeTicket'

/** The wire shape of one trade in a playbook backtest report (`backend/src/backtest/engine.ts` `Trade`). */
export interface PlaybookTrade {
  symbol: string
  ideaId: string
  side: 'LONG' | 'SHORT'
  entryAt: number
  entry: number
  stop: number
  target: { name: string; price: number }
  netR: number
  costR: number
  state: 'TARGET_FIRST' | 'STOP_FIRST' | 'AMBIGUOUS_SAME_BAR' | 'OPEN' | 'NOT_ENTERED'
  r: number | null
  decidedAt: number | null
  barsRead: number
  gapMinutes: number
  entryFill: { price: number; at: number; seenAt: number; gapped: boolean } | null
  exitFill: { price: number; at: number; seenAt: number; gapped: boolean } | null
}

export interface PlaybookSummary {
  byState: Record<string, number>
  decided: number
  minSample: number
  hitRate: number | null
  meanR: number | null
  netR: number | null
  wilson95: { low: number; high: number } | null
  suppressed: string | null
}

/**
 * The report the backtest route returns. Named apart from the scanner-filter
 * backtest in `lib/types.ts`, which is a different endpoint and engine.
 */
export interface PlaybookBacktestReport {
  kind: 'BACKTEST'
  mode: 'EXPLORATORY' | 'PLAN_ANALYSIS' | 'HOLDOUT'
  version: string
  scope: string
  configHash: string
  setupMethodVersion: string
  structureMethodVersion: string | null
  fillRule: string
  fill: { rule: string; slippageTicks?: number; tickSize?: number }
  costs: { roundTripPerUnit: number; note: string }
  risk: { maxOpenPositions: number; maxTradesPerDay: number; dailyLossLimitR: number }
  datasets: { symbol: string; contentId: string; provenance: string; rejected: unknown[]; gaps: unknown[] }[]
  summary: PlaybookSummary
  refusedEntries: { symbol: string; ideaId: string; at: number; reasons: string[] }[]
  walkForward: {
    // Older reports have no pooled point-in-time result.
    outOfSample?: PlaybookSummary
    outsideEveryTestWindow: number
    folds: {
      fold: { index: number; trainStartMs: number; trainEndMs: number; testStartMs: number; testEndMs: number }
      train: PlaybookSummary
      test: PlaybookSummary
      decidedAfterTrainEnd?: number
      decidedAfterTestEnd: number
    }[]
  }
  overfitting: { suppressed: string | null } & Record<string, unknown>
  trades: PlaybookTrade[]
}

export interface ImportOptions {
  /** Units per trade. Required: the backtester trades R, not size. */
  units: number
  /** Fees per trade in dollars, or null when not known (then no realized figure). */
  feesPerTrade: number | null
  savedAt: string
}

export interface ImportResult {
  entries: JournalEntry[]
  added: number
  /** Ideas already journalled as PAPER, left as they were. */
  skipped: string[]
  /** Trades that could not become an entry, each with its reason. */
  refused: { ideaId: string; symbol: string; reason: string }[]
}

const EMPTY_NARRATIVE = { htfContext: '', poi: '', liquidityEvent: '', invalidation: '', cancelCondition: '', managementPlan: '', screenshot: '' }

/** The journal id of a backtest idea's paper entry. One per idea, whatever run it came from. */
export function paperEntryId(ideaId: string): string {
  return `paper:${ideaId}`
}

/** Why a trade cannot be journalled before `paperEntry` is asked, or null. */
export function tradeRefusal(t: PlaybookTrade): string | null {
  if (t.state === 'NOT_ENTERED') return 'The entry was never filled; there is nothing to journal.'
  if (t.state === 'AMBIGUOUS_SAME_BAR') return 'Both levels filled in one bar, so the order of the exits is unknown; there is no exit to journal.'
  if (!specFor(t.symbol)) return `${t.symbol} is not a contract-spec preset, so its tick size and value are unknown.`
  return null
}

/** The run's slippage in the preset's ticks (the run may state its own tick size). */
function slippageInPresetTicks(report: PlaybookBacktestReport, presetTick: number): number | null {
  if (report.fill.rule === 'LEVEL_TOUCH') return 0
  const { slippageTicks, tickSize } = report.fill
  if (typeof slippageTicks !== 'number' || typeof tickSize !== 'number') return null
  return +((slippageTicks * tickSize) / presetTick).toFixed(6)
}

function ticketFor(t: PlaybookTrade, report: PlaybookBacktestReport) {
  const preset = specFor(t.symbol)!
  const input: TicketInput = {
    symbol: preset.symbol,
    spec: { tickSize: preset.tickSize, tickValue: preset.tickValue, unit: preset.unit, micro: preset.micro },
    contract: '', side: t.side, setupId: t.ideaId,
    model: null, sessionProfile: null, alsoRequire: { candle23: false, cisd: false },
    answers: {}, narrative: EMPTY_NARRATIVE,
    entry: t.entry, stop: t.stop,
    // Kind stays null: internal or external liquidity is the trader's call.
    targets: [{ price: t.target.price, kind: null }],
    // The run's own cost and slippage, so the journal measures R the way the
    // engine did. LEVEL_TOUCH fills at the level by definition: zero ticks.
    // No budget: the trader's units are an import input, not a sizing.
    riskBudget: null, costPerUnit: report.costs.roundTripPerUnit, slippageTicks: slippageInPresetTicks(report, preset.tickSize), minR: STRICT_MIN_R,
    clock: null,
  }
  const createdAt = new Date(t.entryAt).toISOString()
  return ticketRecord(input, evaluateTicket(input), createdAt, SPEC_SOURCE.status, {
    kind: 'BACKTEST', ideaId: t.ideaId, setupMethodVersion: report.setupMethodVersion, actionableAt: t.entryAt,
    configHash: report.configHash, fillRule: report.fillRule, engineVersion: report.version,
  })
}

/** Add a report's filled trades to the journal as PAPER entries. Pure: the caller saves. */
export function importBacktestTrades(current: readonly JournalEntry[], report: PlaybookBacktestReport, o: ImportOptions): ImportResult {
  const paperIdeas = new Set(current.filter((e) => accountOf(e) === 'PAPER').map((e) => setupKey(e.ticket.setupId)))
  const ids = new Set(current.map((e) => e.id))
  const added: JournalEntry[] = []
  const skipped: string[] = []
  const refused: ImportResult['refused'] = []
  for (const t of report.trades) {
    const pre = tradeRefusal(t)
    if (pre) { refused.push({ ideaId: t.ideaId, symbol: t.symbol, reason: pre }); continue }
    const id = paperEntryId(t.ideaId)
    if (paperIdeas.has(setupKey(t.ideaId)) || ids.has(id)) { skipped.push(t.ideaId); continue }
    const preset = specFor(t.symbol)!
    const made = paperEntry({
      ticket: ticketFor(t, report),
      spec: { tickSize: preset.tickSize, tickValue: preset.tickValue, unit: preset.unit },
      trade: t, units: o.units, fees: o.feesPerTrade, savedAt: o.savedAt, id,
    })
    if ('error' in made) { refused.push({ ideaId: t.ideaId, symbol: t.symbol, reason: made.error }); continue }
    added.push(made.entry)
    paperIdeas.add(setupKey(t.ideaId))
    ids.add(id)
  }
  return { entries: [...current, ...added], added: added.length, skipped, refused }
}
