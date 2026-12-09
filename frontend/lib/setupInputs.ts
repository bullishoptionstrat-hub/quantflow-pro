/**
 * The /setups forms' inputs and their validation, kept apart from the
 * components. Pure: nothing here reaches the network or the Supabase client,
 * so a test can import it without loading `lib/apiFetch` (whose client starts
 * timers at module load and outlives a test file in the single-fork suite).
 */

export interface Inputs {
  symbolA: string; symbolB: string
  fileA: string | null; fileB: string | null
  marks: '' | 'OPEN' | 'CLOSE'
  cost: string
}

/** Which required inputs are missing or unreadable. Empty means ready. */
export function missingInputs(i: Inputs): string[] {
  const m: string[] = []
  const a = i.symbolA.trim().toUpperCase(), b = i.symbolB.trim().toUpperCase()
  if (a === '') m.push('Symbol A')
  if (b === '') m.push('Symbol B (SMT pair)')
  if (a !== '' && a === b) m.push('Two different symbols')
  if (i.fileA === null) m.push('CSV for symbol A')
  if (i.fileB === null) m.push('CSV for symbol B')
  if (i.marks === '') m.push('Timestamp convention')
  const c = i.cost.trim()
  if (c === '') m.push('Round-trip cost per unit')
  else if (!Number.isFinite(Number(c)) || Number(c) < 0) m.push('Round-trip cost per unit (a non-negative number)')
  return m
}

const DAY = 86_400_000

export interface BacktestInputs extends Inputs {
  fillRule: '' | 'LEVEL_TOUCH' | 'NEXT_BAR'
  slippageTicks: string
  tickSize: string
  maxOpenPositions: string
  maxTradesPerDay: string
  dailyLossLimitR: string
  wfStart: string
  wfEnd: string
  trainDays: string
  testDays: string
  embargoMinutes: string
  wfMode: '' | 'ANCHORED' | 'ROLLING'
}

export const EMPTY_BACKTEST: BacktestInputs = {
  symbolA: '', symbolB: '', fileA: null, fileB: null, marks: '', cost: '',
  fillRule: '', slippageTicks: '', tickSize: '',
  maxOpenPositions: '', maxTradesPerDay: '', dailyLossLimitR: '',
  wfStart: '', wfEnd: '', trainDays: '', testDays: '', embargoMinutes: '', wfMode: '',
}

/** A trimmed, finite number, or null for an empty or unreadable field. */
export const num = (s: string): number | null => (s.trim() === '' || !Number.isFinite(Number(s.trim())) ? null : Number(s.trim()))
const dateMs = (s: string): number | null => (/^\d{4}-\d{2}-\d{2}$/.test(s.trim()) ? Date.parse(`${s.trim()}T00:00:00Z`) : null)

/** Which required inputs are missing or unreadable, by label. Empty means ready. */
export function missingBacktestInputs(i: BacktestInputs): string[] {
  const m = missingInputs(i)
  if (i.fillRule === '') m.push('Fill rule')
  if (i.fillRule === 'NEXT_BAR') {
    if (num(i.slippageTicks) === null) m.push('Slippage ticks')
    if (num(i.tickSize) === null) m.push('Tick size')
  }
  const named: [keyof BacktestInputs, string][] = [
    ['maxOpenPositions', 'Max open positions'], ['maxTradesPerDay', 'Max trades per day'], ['dailyLossLimitR', 'Daily loss limit (R)'],
    ['trainDays', 'Train days'], ['testDays', 'Test days'], ['embargoMinutes', 'Embargo minutes'],
  ]
  for (const [k, label] of named) if (num(i[k] as string) === null) m.push(label)
  if (dateMs(i.wfStart) === null) m.push('Walk-forward start (YYYY-MM-DD)')
  if (dateMs(i.wfEnd) === null) m.push('Walk-forward end (YYYY-MM-DD)')
  if (i.wfMode === '') m.push('Walk-forward mode')
  return m
}

/** The request body. Only called once `missingBacktestInputs` is empty. */
export function backtestBody(i: BacktestInputs) {
  const a = i.symbolA.trim().toUpperCase(), b = i.symbolB.trim().toUpperCase()
  const fill = i.fillRule === 'NEXT_BAR'
    ? { rule: 'NEXT_BAR', slippageTicks: num(i.slippageTicks), tickSize: num(i.tickSize) }
    : { rule: i.fillRule }
  return {
    config: {
      symbols: [a, b], timestampMarks: i.marks, costs: { roundTripPerUnit: num(i.cost) },
      fill,
      risk: { maxOpenPositions: num(i.maxOpenPositions), maxTradesPerDay: num(i.maxTradesPerDay), dailyLossLimitR: num(i.dailyLossLimitR) },
      walkForward: {
        startMs: dateMs(i.wfStart), endMs: dateMs(i.wfEnd),
        trainMs: num(i.trainDays)! * DAY, testMs: num(i.testDays)! * DAY, embargoMs: num(i.embargoMinutes)! * 60_000,
        mode: i.wfMode,
      },
    },
    csv: { [a]: i.fileA, [b]: i.fileB },
  }
}
