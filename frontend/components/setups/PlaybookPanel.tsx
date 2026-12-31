'use client'
import { useState } from 'react'
import { apiFetch } from '@/lib/apiFetch'
import { Panel } from '@/components/hud/Panel'
import {
  EMPTY_PLAYBOOK_INPUTS, PLAYBOOK_IDS, PLAYBOOK_TITLES, cellRate, eventResult, missingPlaybookInputs, placeFiles, playbookBody,
  type PlaybookInputs, type PlaybookRunReport, type PlaybookWire,
} from '@/lib/playbookRun'

/**
 * P-001, P-002 and P-003 over 1-minute bars the trader imports — for example
 * the output of `npm run research:alpaca-bars` with its manifest.json.
 *
 * The backend runs each frozen playbook's own detector per symbol and never
 * pools symbols. This panel draws what it answers: counts by event kind, a rate
 * only where the backend published one at or above its floor, the outcome rows,
 * and every refusal verbatim. Every input is the trader's; none has a default.
 */

const MONO = "'JetBrains Mono', monospace"
type State =
  | { kind: 'idle' } | { kind: 'running' }
  | { kind: 'refused'; reasons: string[] } | { kind: 'error'; message: string }
  | { kind: 'ok'; report: PlaybookRunReport }

export function PlaybookPanel() {
  const [inp, setInp] = useState<PlaybookInputs>(EMPTY_PLAYBOOK_INPUTS)
  const [state, setState] = useState<State>({ kind: 'idle' })
  const missing = missingPlaybookInputs(inp)
  const field = { background: 'var(--bg-input, #0b1220)', color: 'inherit', border: '1px solid var(--border, #334155)', padding: '6px 8px', fontFamily: MONO, fontSize: 12 }
  const text = (k: 'commission' | 'slippageTicks' | 'tickSize' | 'tickValue' | 'pointValue' | 'costBp' | 'binSize', label: string) => (
    <label key={k}>{label}<input aria-label={label} inputMode="decimal" style={field} value={inp[k]} onChange={(e) => setInp({ ...inp, [k]: e.target.value })} /></label>
  )
  const needsSpec = inp.run['P-001'] || inp.run['P-003']

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const list = Array.from(e.target.files ?? [])
    const picked = await Promise.all(list.map(async (f) => ({ name: f.name, text: await f.text() })))
    setInp((p) => ({ ...p, ...placeFiles(picked) }))
  }

  async function run() {
    if (missing.length > 0) return
    setState({ kind: 'running' })
    try {
      const res = await apiFetch('/api/setups/playbooks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(playbookBody(inp)),
      })
      const body = await res.json().catch(() => null) as any
      if (body?.status === 'REFUSED' && Array.isArray(body.reasons)) return setState({ kind: 'refused', reasons: body.reasons })
      if (!res.ok || body?.status !== 'OK') return setState({ kind: 'error', message: `The backend answered ${res.status}${res.status === 401 ? ' — this session was not accepted' : ''}.` })
      setState({ kind: 'ok', report: body.report })
    } catch {
      setState({ kind: 'error', message: 'The backend did not answer.' })
    }
  }

  const manifestMarks = inp.manifest !== null && typeof inp.manifest === 'object' ? (inp.manifest as Record<string, unknown>).timestampMarks : undefined

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 16 }}>
      <Panel title="PLAYBOOKS · P-001 P-002 P-003" code="FROZEN HYPOTHESES">
        <p style={{ fontSize: 12, margin: '0 0 12px' }}>
          Runs the three frozen Phase 3 playbooks over 1-minute bars you import, one symbol at a time.
          <strong> Each is a pre-registered hypothesis, not a trading rule, and nothing here is evidence of an edge.</strong>{' '}
          Name each file SYMBOL.csv; add the manifest.json that research:alpaca-bars writes and every file is checked against it.
          Nothing is stored.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
          <label>Bar files (SYMBOL.csv) and manifest.json
            <input aria-label="Playbook bar files and manifest" type="file" multiple accept=".csv,text/csv,.json,application/json" onChange={pick} />
          </label>
          <label>Timestamp convention
            <select aria-label="Playbook timestamp convention" style={field} value={inp.marks} onChange={(e) => setInp({ ...inp, marks: e.target.value as PlaybookInputs['marks'] })}>
              <option value="">— choose —</option><option value="OPEN">Stamp marks the bar OPEN</option><option value="CLOSE">Stamp marks the bar CLOSE</option>
            </select>
          </label>
          {PLAYBOOK_IDS.map((id) => (
            <label key={id}>
              <input type="checkbox" aria-label={`Run ${id}`} checked={inp.run[id]} onChange={(e) => setInp({ ...inp, run: { ...inp.run, [id]: e.target.checked } })} />
              {' '}{id} · {PLAYBOOK_TITLES[id]}
            </label>
          ))}
          {needsSpec && text('commission', 'Commission per unit, round trip ($)')}
          {needsSpec && text('slippageTicks', 'Slippage ticks, round trip')}
          {needsSpec && text('tickSize', 'Tick size (every file)')}
          {needsSpec && text('tickValue', 'Tick value $ (every file)')}
          {needsSpec && text('pointValue', 'Point value $ (every file)')}
          {inp.run['P-002'] && text('costBp', 'P-002 round-trip cost (bp)')}
          {inp.run['P-003'] && (
            <label>P-003 value-area basis
              <select aria-label="P-003 value-area basis" style={field} value={inp.basis} onChange={(e) => setInp({ ...inp, basis: e.target.value as PlaybookInputs['basis'] })}>
                <option value="">— choose —</option><option value="VOLUME">VOLUME</option><option value="TPO">TPO</option>
              </select>
            </label>
          )}
          {inp.run['P-003'] && text('binSize', 'P-003 bin size (every file)')}
        </div>
        <p data-testid="playbook-files" style={{ fontSize: 11, fontFamily: MONO }}>
          Files: {Object.keys(inp.files).sort().join(', ') || 'none'} · manifest: {inp.manifest === null ? 'none' : `yes${typeof manifestMarks === 'string' ? ` (says ${manifestMarks})` : ''}`}
        </p>
        {missing.length > 0 && <p role="status" data-testid="playbook-missing" style={{ fontSize: 12, color: '#fbbf24' }}>Required: {missing.join(' · ')}</p>}
        <button disabled={missing.length > 0 || state.kind === 'running'} onClick={run} style={{ marginTop: 8, fontFamily: MONO }}>
          {state.kind === 'running' ? 'RUNNING…' : 'RUN PLAYBOOKS'}
        </button>
      </Panel>
      {state.kind === 'refused' && (
        <Panel title="REFUSED" code="BACKEND">
          <ul role="alert" data-testid="playbook-refused" style={{ fontFamily: MONO, fontSize: 12 }}>{state.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
        </Panel>
      )}
      {state.kind === 'error' && <Panel title="NO ANSWER" code="BACKEND"><p role="alert">{state.message}</p></Panel>}
      {state.kind === 'ok' && <PlaybookReportView report={state.report} />}
    </div>
  )
}

const et = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) + ' ET'

export function PlaybookReportView({ report }: { report: PlaybookRunReport }) {
  return (
    <>
      <Panel title={`PLAYBOOK RUN · ${report.version}`} code={report.manifest ? 'MANIFEST CHECKED' : 'USER IMPORT'}>
        <p style={{ fontSize: 12 }}>{report.scope}</p>
        <p style={{ fontSize: 11 }} data-testid="not-pooled">{report.notPooled}</p>
        <div style={{ fontFamily: MONO, fontSize: 11, wordBreak: 'break-all' }}>
          <div>config {report.configHash} · stamps mark the bar {report.timestampMarks}</div>
          {report.datasets.map((d) => <div key={d.symbol}>{d.symbol} · {d.provenance} · dataset {d.contentId} · {d.rejected.length} rows refused · {d.gaps.length} gaps</div>)}
          {report.manifest === null
            ? <div data-testid="manifest-none">No manifest: the files are the trader&apos;s own import and their source is not checked.</div>
            : (
              <div data-testid="manifest">
                manifest {report.manifest.tool} · {report.manifest.dataset} · feed {String(report.manifest.feed)} · {report.manifest.files.length} file(s) match by SHA-256 ·
                display rights in {report.manifest.rights.mode}: <strong>{report.manifest.rights.rightsClass}</strong>
              </div>
            )}
        </div>
      </Panel>
      {report.playbooks.map((p) => <PlaybookView key={p.id} p={p} floor={report.minSample} />)}
    </>
  )
}

function PlaybookView({ p, floor }: { p: PlaybookWire; floor: number }) {
  if (!p.requested) {
    return (
      <Panel title={`${p.id} · ${PLAYBOOK_TITLES[p.id]}`} code="NOT RUN">
        <p style={{ fontSize: 12 }} data-testid={`not-requested-${p.id}`}>Not requested in this run.</p>
      </Panel>
    )
  }
  return (
    <Panel title={`${p.id} · ${PLAYBOOK_TITLES[p.id]}`} code={p.rulesVersion}>
      <p style={{ fontSize: 11, fontFamily: MONO }}>{p.hypothesis}{p.registeredFor ? ` · registered for ${p.registeredFor.join(', ')} only` : ''}</p>
      {p.cells.map((c) => (
        <div key={c.symbol} data-testid={`cell-${p.id}-${c.symbol}`} style={{ marginTop: 10 }}>
          <h4 style={{ margin: '4px 0' }}>{c.symbol} · {c.status}</h4>
          {c.status === 'REFUSED'
            ? <ul role="alert" style={{ fontFamily: MONO, fontSize: 11 }}>{c.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            : (
              <>
                <div style={{ fontFamily: MONO, fontSize: 11 }}>
                  {Object.entries(c.counts).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no events'}
                </div>
                {(() => {
                  const r = cellRate(p.id, c.summary, floor)
                  return r.kind === 'rate'
                    ? <div data-testid="cell-rate" style={{ fontFamily: MONO, fontSize: 12 }}>{r.text}</div>
                    : <div data-testid="cell-suppressed" style={{ fontFamily: MONO, fontSize: 12, color: 'var(--text-muted)' }}>{r.text}</div>
                })()}
                <table style={{ fontFamily: MONO, fontSize: 11, borderCollapse: 'collapse', marginTop: 4 }}>
                  <thead><tr>{['DATE', 'KIND', 'SIDE', 'ENTRY', 'EXIT', 'RESULT', 'NOTE', 'KNOWN AT'].map((h) => <th key={h} scope="col" style={{ textAlign: 'left', paddingRight: 8 }}>{h}</th>)}</tr></thead>
                  <tbody>{c.events.filter((e) => !/_SIGNAL$|^P3_TRADE$/.test(e.kind)).map((e, i) => (
                    <tr key={`${e.kind}-${e.knownAt}-${i}`} data-testid="event-row">
                      <td style={{ paddingRight: 8 }}>{e.date}</td><td style={{ paddingRight: 8 }}>{e.kind}</td>
                      <td style={{ paddingRight: 8 }}>{e.side ?? '—'}</td>
                      <td style={{ paddingRight: 8 }}>{typeof e.entry === 'number' ? e.entry : '—'}</td>
                      <td style={{ paddingRight: 8 }}>{typeof e.exit === 'number' ? e.exit : '—'}</td>
                      <td style={{ paddingRight: 8 }}>{eventResult(e)}</td>
                      <td style={{ paddingRight: 8 }}>{e.exitReason ?? e.reason ?? (typeof e.sweepKind === 'string' ? e.sweepKind : '—')}</td>
                      <td>{et(e.knownAt)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </>
            )}
        </div>
      ))}
    </Panel>
  )
}
