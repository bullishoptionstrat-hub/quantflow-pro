'use client'
import { useState } from 'react'
import { apiFetch } from '@/lib/apiFetch'
import { Panel } from '@/components/hud/Panel'
import { missingInputs, type Inputs } from '@/components/setups/SetupReplay'
import { useJournal } from '@/lib/journalStore'
import { importBacktestTrades, tradeRefusal, type PlaybookBacktestReport, type PlaybookSummary } from '@/lib/backtestImport'

/**
 * The event-driven backtester over bars the trader imports.
 *
 * Every input is the trader's and none has a default: the bars, the timestamp
 * convention and cost (as the replay), the fill rule, the three risk limits and
 * the walk-forward split. Missing ones are named and nothing is sent. The route
 * always runs EXPLORATORY; the plan and holdout modes are CLI-only. Refusals
 * are shown as the backend wrote them.
 *
 * Filled trades can be added to the journal as PAPER. Units are required; an
 * empty fee field means "not known", so the entry has no realized figure.
 */

const MONO = "'JetBrains Mono', monospace"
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

const num = (s: string): number | null => (s.trim() === '' || !Number.isFinite(Number(s.trim())) ? null : Number(s.trim()))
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

type State =
  | { kind: 'idle' } | { kind: 'running' }
  | { kind: 'refused'; reasons: string[] } | { kind: 'error'; message: string }
  | { kind: 'ok'; report: PlaybookBacktestReport }

export function BacktestPanel() {
  const [inp, setInp] = useState<BacktestInputs>(EMPTY_BACKTEST)
  const [state, setState] = useState<State>({ kind: 'idle' })
  const missing = missingBacktestInputs(inp)
  const field = { background: 'var(--bg-input, #0b1220)', color: 'inherit', border: '1px solid var(--border, #334155)', padding: '6px 8px', fontFamily: MONO, fontSize: 12 }
  const text = (k: keyof BacktestInputs, label: string) => (
    <label key={k}>{label}<input aria-label={label} style={field} value={inp[k] as string} onChange={(e) => setInp({ ...inp, [k]: e.target.value })} /></label>
  )
  const readFile = (key: 'fileA' | 'fileB') => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    const t = f ? await f.text() : null
    setInp((p) => ({ ...p, [key]: t }))
  }

  async function run() {
    if (missing.length > 0) return
    setState({ kind: 'running' })
    try {
      const res = await apiFetch('/api/setups/backtest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(backtestBody(inp)),
      })
      const body = await res.json().catch(() => null) as any
      if (body?.status === 'REFUSED' && Array.isArray(body.reasons)) return setState({ kind: 'refused', reasons: body.reasons })
      if (!res.ok || body?.status !== 'OK') return setState({ kind: 'error', message: `The backend answered ${res.status}${res.status === 401 ? ' — this session was not accepted' : ''}.` })
      setState({ kind: 'ok', report: body.report })
    } catch {
      setState({ kind: 'error', message: 'The backend did not answer.' })
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 16 }}>
      <Panel title="PLAYBOOK BACKTEST" code="EXPLORATORY">
        <p style={{ fontSize: 12, margin: '0 0 12px' }}>
          Runs the event-driven backtester (paper OMS, risk gates, walk-forward) over 1-minute bars you import.
          <strong> Exploratory only: not evidence of an edge.</strong> Rates are withheld below 30 decided trades. Nothing is stored.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
          {text('symbolA', 'Backtest symbol A')}
          {text('symbolB', 'Backtest symbol B (SMT pair)')}
          <label>CSV for A<input aria-label="Backtest CSV for A" type="file" accept=".csv,text/csv" onChange={readFile('fileA')} /></label>
          <label>CSV for B<input aria-label="Backtest CSV for B" type="file" accept=".csv,text/csv" onChange={readFile('fileB')} /></label>
          <label>Timestamp convention
            <select aria-label="Backtest timestamp convention" style={field} value={inp.marks} onChange={(e) => setInp({ ...inp, marks: e.target.value as Inputs['marks'] })}>
              <option value="">— choose —</option><option value="OPEN">Stamp marks the bar OPEN</option><option value="CLOSE">Stamp marks the bar CLOSE</option>
            </select>
          </label>
          {text('cost', 'Backtest round-trip cost per unit')}
          <label>Fill rule
            <select aria-label="Fill rule" style={field} value={inp.fillRule} onChange={(e) => setInp({ ...inp, fillRule: e.target.value as BacktestInputs['fillRule'] })}>
              <option value="">— choose —</option><option value="LEVEL_TOUCH">LEVEL_TOUCH (fill at the level)</option><option value="NEXT_BAR">NEXT_BAR (next open + slippage)</option>
            </select>
          </label>
          {inp.fillRule === 'NEXT_BAR' && text('slippageTicks', 'Slippage ticks')}
          {inp.fillRule === 'NEXT_BAR' && text('tickSize', 'Tick size')}
          {text('maxOpenPositions', 'Max open positions')}
          {text('maxTradesPerDay', 'Max trades per day')}
          {text('dailyLossLimitR', 'Daily loss limit (R)')}
          {text('wfStart', 'Walk-forward start (YYYY-MM-DD)')}
          {text('wfEnd', 'Walk-forward end (YYYY-MM-DD)')}
          {text('trainDays', 'Train days')}
          {text('testDays', 'Test days')}
          {text('embargoMinutes', 'Embargo minutes')}
          <label>Walk-forward mode
            <select aria-label="Walk-forward mode" style={field} value={inp.wfMode} onChange={(e) => setInp({ ...inp, wfMode: e.target.value as BacktestInputs['wfMode'] })}>
              <option value="">— choose —</option><option value="ANCHORED">ANCHORED</option><option value="ROLLING">ROLLING</option>
            </select>
          </label>
        </div>
        {missing.length > 0 && <p role="status" data-testid="backtest-missing" style={{ fontSize: 12, color: '#fbbf24' }}>Required: {missing.join(' · ')}</p>}
        <button disabled={missing.length > 0 || state.kind === 'running'} onClick={run} style={{ marginTop: 8, fontFamily: MONO }}>
          {state.kind === 'running' ? 'BACKTESTING…' : 'BACKTEST'}
        </button>
      </Panel>
      {state.kind === 'refused' && (
        <Panel title="REFUSED" code="BACKEND">
          <ul role="alert" data-testid="backtest-refused" style={{ fontFamily: MONO, fontSize: 12 }}>{state.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
        </Panel>
      )}
      {state.kind === 'error' && <Panel title="NO ANSWER" code="BACKEND"><p role="alert">{state.message}</p></Panel>}
      {state.kind === 'ok' && <BacktestReportView report={state.report} />}
    </div>
  )
}

const fmt = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z'

function SummaryLine({ s, label }: { s: PlaybookSummary; label: string }) {
  const states = Object.entries(s.byState).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no trades'
  return (
    <li>
      {label}: {states} · {s.decided} decided ·{' '}
      {s.hitRate === null || s.meanR === null
        ? <span data-testid="summary-suppressed">no rate: {s.suppressed ?? `fewer than ${s.minSample} decided`}</span>
        : <span data-testid="summary-rate">target first {(s.hitRate * 100).toFixed(1)}% · mean {s.meanR.toFixed(2)}R</span>}
    </li>
  )
}

export function BacktestReportView({ report }: { report: PlaybookBacktestReport }) {
  return (
    <>
      <Panel title={`BACKTEST REPORT · ${report.mode}`} code="USER IMPORT">
        <p style={{ fontSize: 12 }}>{report.scope}</p>
        <div style={{ fontFamily: MONO, fontSize: 11, wordBreak: 'break-all' }}>
          <div>{report.version} · fill {report.fillRule} · setup method {report.setupMethodVersion}</div>
          <div>config {report.configHash}</div>
          <div>risk: {report.risk.maxOpenPositions} open · {report.risk.maxTradesPerDay}/day · stop at −{report.risk.dailyLossLimitR}R</div>
          {report.datasets.map((d) => <div key={d.symbol}>{d.symbol} · {d.provenance} · dataset {d.contentId} · {d.rejected.length} rows refused · {d.gaps.length} gaps</div>)}
        </div>
        <ul style={{ fontFamily: MONO, fontSize: 12 }}>
          <SummaryLine s={report.summary} label="all" />
          {report.walkForward.folds.map((f) => <SummaryLine key={f.fold.index} s={f.test} label={`fold ${f.fold.index} test ${fmt(f.fold.testStartMs)}`} />)}
        </ul>
        <p style={{ fontSize: 11 }} data-testid="overfitting">Overfitting checks: {report.overfitting.suppressed ?? 'see the report JSON'}.</p>
        <h4>Entries the risk gates refused ({report.refusedEntries.length})</h4>
        {report.refusedEntries.length === 0
          ? <p style={{ fontSize: 12 }}>None.</p>
          : <ul data-testid="refused-entries" style={{ fontFamily: MONO, fontSize: 11 }}>{report.refusedEntries.map((r) => <li key={`${r.ideaId}-${r.at}`}>{r.symbol} {fmt(r.at)} · {r.reasons.join('; ')}</li>)}</ul>}
      </Panel>
      <Panel title={`TRADES (${report.trades.length})`} code="PAPER">
        <table data-testid="backtest-trades" style={{ fontFamily: MONO, fontSize: 11, borderCollapse: 'collapse' }}>
          <thead><tr>{['SYMBOL', 'SIDE', 'ENTRY AT', 'STATE', 'R', 'ENTRY FILL', 'EXIT FILL', 'JOURNAL'].map((h) => <th key={h} scope="col" style={{ textAlign: 'left', paddingRight: 8 }}>{h}</th>)}</tr></thead>
          <tbody>{report.trades.map((t) => (
            <tr key={t.ideaId} data-testid="trade-row">
              <td style={{ paddingRight: 8 }}>{t.symbol}</td><td style={{ paddingRight: 8 }}>{t.side}</td>
              <td style={{ paddingRight: 8 }}>{fmt(t.entryAt)}</td><td style={{ paddingRight: 8 }}>{t.state}</td>
              <td style={{ paddingRight: 8 }}>{t.r === null ? '—' : t.r.toFixed(2)}</td>
              <td style={{ paddingRight: 8 }}>{t.entryFill ? `${t.entryFill.price}${t.entryFill.gapped ? ' gap' : ''}` : '—'}</td>
              <td style={{ paddingRight: 8 }}>{t.exitFill ? `${t.exitFill.price}${t.exitFill.gapped ? ' gap' : ''}` : '—'}</td>
              <td>{tradeRefusal(t) ?? 'importable'}</td>
            </tr>
          ))}</tbody>
        </table>
        <JournalImport report={report} />
      </Panel>
    </>
  )
}

/** Add the report's filled trades to the journal as PAPER. Re-importing skips what is already there. */
function JournalImport({ report }: { report: PlaybookBacktestReport }) {
  const { ready, error, update } = useJournal()
  const [units, setUnits] = useState('')
  const [fees, setFees] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const u = num(units)
  const f = fees.trim() === '' ? null : num(fees)
  const problems: string[] = []
  if (u === null || !Number.isInteger(u) || u < 1) problems.push('Units per trade (a whole number of at least 1)')
  if (fees.trim() !== '' && (f === null || f < 0)) problems.push('Fees per trade (a non-negative number, or empty if not known)')

  function doImport() {
    if (problems.length > 0) return
    let summary = ''
    const err = update((cur) => {
      const r = importBacktestTrades(cur, report, { units: u!, feesPerTrade: f, savedAt: new Date().toISOString() })
      summary = `${r.added} added as PAPER · ${r.skipped.length} already in the journal, left as they were · ${r.refused.length} not importable`
      return r.entries
    })
    setMsg(err ?? summary)
  }

  return (
    <div style={{ marginTop: 12 }}>
      <h4>Add to journal as PAPER</h4>
      <p style={{ fontSize: 11 }}>PAPER entries never enter LIVE statistics, attempt counts or the stop-out lock. Each carries a ticket with no gate answered.</p>
      <label>Units per trade<input aria-label="Units per trade" inputMode="numeric" value={units} onChange={(e) => setUnits(e.target.value)} /></label>{' '}
      <label>Fees per trade ($, empty if not known)<input aria-label="Fees per trade" inputMode="decimal" value={fees} onChange={(e) => setFees(e.target.value)} /></label>
      {problems.length > 0 && <p role="status" data-testid="import-missing" style={{ fontSize: 12, color: '#fbbf24' }}>Required: {problems.join(' · ')}</p>}
      {error && <p role="alert" style={{ fontSize: 12 }}>{error}</p>}
      <button disabled={!ready || problems.length > 0 || error !== null} onClick={doImport} style={{ fontFamily: MONO }}>ADD TO JOURNAL</button>
      {msg && <p role="status" data-testid="import-result" style={{ fontSize: 12 }}>{msg}</p>}
    </div>
  )
}
