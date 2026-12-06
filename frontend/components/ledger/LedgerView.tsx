'use client'
import { useEffect, useState, type CSSProperties } from 'react'
import { Panel } from '@/components/hud/Panel'
import { loadPanel, type Panel as PanelState } from '@/lib/panel'
import { KILLZONE_LABEL, baseRateOf, type LedgerResponse } from '@/lib/ledger'

/**
 * The Level Ledger (L-001), read only. Every number comes from `/api/ledger`;
 * the page computes no rate. A row below the backend's floor shows how far it
 * is from one instead of a number, and the misses are listed beside the rates.
 */

const MONO = "'JetBrains Mono', monospace"
const NOTE: CSSProperties = { fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.6 }
const TD: CSSProperties = { padding: '4px 8px', borderTop: '1px solid var(--border)', fontFamily: MONO, fontSize: 11, whiteSpace: 'nowrap' }

const fmtEt = (ms: number) => `${new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(ms))} ET`

export function LedgerView() {
  const [panel, setPanel] = useState<PanelState<LedgerResponse>>({ status: 'loading' })
  useEffect(() => {
    let alive = true
    void loadPanel<LedgerResponse>('/api/ledger', (b) => b as LedgerResponse).then((p) => { if (alive) setPanel(p) })
    return () => { alive = false }
  }, [])
  if (panel.status === 'loading') return <p style={NOTE}>Reading the ledger…</p>
  if (panel.status === 'unauthorized') return <p role="alert" style={NOTE}>The backend refused this session for /api/ledger, so nothing is shown.</p>
  if (panel.status === 'unreachable') return <p role="alert" style={NOTE}>The backend did not answer for /api/ledger, so nothing is shown.</p>
  return <LedgerReportView r={panel.data} />
}

export function LedgerReportView({ r }: { r: LedgerResponse }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Panel title="METHOD" code="HYPOTHESIS · FIXED IN ADVANCE">
        <div style={{ fontFamily: MONO, fontSize: 11, wordBreak: 'break-all' }}>
          <div>hypothesis {r.method.hypothesis}</div>
          <div>method {r.method.methodVersion}</div>
          <div>{Object.entries(r.method.params).map(([k, v]) => `${k} ${v}`).join(' · ')}</div>
        </div>
        <p style={NOTE}>{r.disclaimer}</p>
        {r.grading.barSource === null
          ? <p role="note" data-testid="ledger-no-bars" style={{ ...NOTE, color: '#fbbf24' }}>NOT GRADING — {r.grading.reason}</p>
          : <p style={NOTE}>Grading from {r.grading.barSource}.</p>}
        <p data-testid="ledger-store" style={NOTE}>Store {r.store.kind ?? 'none'} — {r.store.reason}</p>
      </Panel>

      <Panel title="BASE RATES" code="BACKEND · SAMPLE-GATED">
        <p style={NOTE}>
          {r.totals.published} published · {r.totals.graded} graded · {r.totals.pending} pending · {r.totals.gaps} gaps.
          The hold rate is HELD ÷ (HELD + BROKE); untested levels, gaps and pending ones are counted and left out of it.
          No rate and no interval below n={r.minSample}.
        </p>
        {r.rows.length === 0 ? (
          <p data-testid="ledger-empty" style={NOTE}>No level has been published, so there is nothing to grade and no rate to show.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>{['SYMBOL', 'LEVEL', 'KILLZONE', 'WINDOW', 'PUBLISHED', 'PENDING', 'HELD', 'BROKE', 'UNTESTED', 'GAPS', 'BASE RATE'].map((h) => <th key={h} align="left" style={{ ...TD, borderTop: 'none' }}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {r.rows.map((row) => {
                  const rate = baseRateOf(row, r.minSample)
                  return (
                    <tr key={`${row.symbol}|${row.levelType}|${row.killzone}|${row.windowMinutes}|${row.methodVersion}`} data-testid="ledger-row">
                      <td style={TD}>{row.symbol}</td>
                      <td style={TD}>{row.levelType}</td>
                      <td style={TD} title={KILLZONE_LABEL[row.killzone]}>{row.killzone}</td>
                      <td style={TD}>{row.windowMinutes}m</td>
                      <td style={TD}>{row.published}</td>
                      <td style={TD}>{row.pending}</td>
                      <td style={TD}>{row.held}</td>
                      <td style={TD}>{row.broke}</td>
                      <td style={TD}>{row.untested}</td>
                      <td style={TD}>{row.gaps}{row.missingMinutes > 0 ? ` (${row.missingMinutes} min)` : ''}</td>
                      <td style={{ ...TD, color: rate.kind === 'RATE' ? 'var(--text-primary)' : 'var(--text-muted)' }} data-testid="ledger-rate">{rate.text}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="RECENT MISSES" code="BROKE · NEWEST FIRST">
        {r.recentMisses.length === 0 ? (
          <p style={NOTE}>No graded level has broken.</p>
        ) : (
          <ul style={{ fontFamily: MONO, fontSize: 11, paddingLeft: 16 }}>
            {r.recentMisses.map((m) => (
              <li key={m.eventId} data-testid="ledger-miss">
                {m.symbol} {m.levelType} {m.price} ({m.side}) · published {fmtEt(m.knownAt)} · broke {fmtEt(m.breakAt)}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  )
}
