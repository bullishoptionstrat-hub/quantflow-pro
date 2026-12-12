'use client'
import { useEffect, useState, type CSSProperties } from 'react'
import { Panel } from '@/components/hud/Panel'
import { loadPanel, type Panel as PanelState } from '@/lib/panel'
import { prefillFromAlert, tvLinkQuery, type TvAlertsBody } from '@/lib/tvAlert'

/**
 * Recent TradingView alerts the webhook accepted, each with a link that opens
 * the ticket prefilled. A link is a full page load (a plain anchor), because
 * the ticket reads its prefill once, when it mounts.
 *
 * An alert that the frontend's own checks refuse is listed with the reason and
 * no link. The panel never fills the ticket by itself.
 */

const MONO = "'JetBrains Mono', monospace"
const ROW: CSSProperties = { display: 'flex', gap: 10, padding: '6px 0', borderTop: '1px solid var(--border)', fontSize: 12, flexWrap: 'wrap', alignItems: 'baseline' }
const NOTE: CSSProperties = { fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.6 }
const POLL_MS = 30_000
const SHOWN = 10

export function selectAlerts(body: unknown): TvAlertsBody {
  const b = (body ?? {}) as Partial<TvAlertsBody>
  return {
    adapterVersion: typeof b.adapterVersion === 'string' ? b.adapterVersion : '',
    enabled: b.enabled === true,
    reason: typeof b.reason === 'string' ? b.reason : null,
    counts: b.counts ?? { accepted: 0, duplicates: 0, refused: 0 },
    note: typeof b.note === 'string' ? b.note : '',
    alerts: Array.isArray(b.alerts) ? b.alerts : [],
  }
}

export default function TvAlertsPanel() {
  const [state, setState] = useState<PanelState<TvAlertsBody>>({ status: 'loading' })
  useEffect(() => {
    let live = true
    const read = () => { void loadPanel('/api/webhooks/tradingview/alerts', selectAlerts).then((p) => { if (live) setState(p) }) }
    read()
    const t = setInterval(read, POLL_MS)
    return () => { live = false; clearInterval(t) }
  }, [])

  return (
    <Panel title="TradingView alerts" code="WEBHOOK · THIS PROCESS">
      <div data-testid="tv-alerts">
        {state.status === 'loading' && <p style={NOTE}>Reading…</p>}
        {state.status === 'unauthorized' && <p style={NOTE}>The backend refused this session, so no alerts are shown.</p>}
        {state.status === 'unreachable' && <p style={NOTE}>The backend did not answer, so no alerts are shown.</p>}
        {state.status === 'ok' && (
          <>
            {!state.data.enabled && <p style={{ ...NOTE, color: 'var(--warn)' }}>{state.data.reason ?? 'The webhook is off.'}</p>}
            {state.data.enabled && state.data.alerts.length === 0 && <p style={NOTE}>No alert has arrived since this backend started.</p>}
            {state.data.alerts.slice(0, SHOWN).map((a) => {
              const p = prefillFromAlert(a)
              return (
                <div key={a.id} style={ROW} data-testid="tv-alert">
                  <span style={{ fontFamily: MONO, color: 'var(--text-primary)' }}>
                    {a.side} {a.rawSymbol} · {a.entry} / {a.stop} / {a.target}
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>received {a.receivedAt.replace('T', ' ').slice(0, 16)} UTC{a.setup ? ` · ${a.setup}` : ''}</span>
                  {'reason' in p
                    ? <span style={{ color: 'var(--warn)' }}>{p.reason}</span>
                    : <a href={tvLinkQuery(p)} data-testid="tv-ticket-link" style={{ fontSize: 11 }}>Open in ticket</a>}
                </div>
              )
            })}
            <p style={{ ...NOTE, marginTop: 8 }}>
              {state.data.note} Accepted {state.data.counts.accepted}, duplicates {state.data.counts.duplicates}, refused {state.data.counts.refused}
              {state.data.adapterVersion ? ` · ${state.data.adapterVersion}` : ''}.
            </p>
          </>
        )}
      </div>
    </Panel>
  )
}
