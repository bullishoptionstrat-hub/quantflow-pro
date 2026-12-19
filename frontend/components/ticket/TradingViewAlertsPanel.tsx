'use client'
import { useState } from 'react'
import { Panel } from '@/components/hud/Panel'
import { loadPanel, type Panel as PanelState } from '@/lib/panel'
import { readRecent, tvPrefill, type TvIdeaWire, type TvPrefill } from '@/lib/tradingviewIdea'

const MONO = "'JetBrains Mono', monospace"

/**
 * Alerts received by the TradingView webhook, offered to the ticket.
 *
 * Fetched only when asked: the list lives in the backend's memory and a ticket
 * opened without it should not wait on it. Loading an alert fills empty fields
 * only (`lib/tradingviewIdea.ts`); it answers no gate.
 */
export function TradingViewAlertsPanel({ onLoad }: { onLoad: (p: TvPrefill) => void }) {
  const [panel, setPanel] = useState<PanelState<{ ideas: TvIdeaWire[]; dropped: number }> | null>(null)

  const fetchList = async () => {
    setPanel({ status: 'loading' })
    setPanel(await loadPanel('/api/webhook/tradingview/recent', readRecent))
  }

  return (
    <Panel title="TradingView alerts" code="WEBHOOK · MEMORY">
      <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8 }}>
        Alerts your TradingView webhook delivered to this backend. Loading one fills only empty fields; it is not an order and answers no gate.
      </p>
      <button type="button" onClick={fetchList} style={{ fontFamily: MONO, fontSize: 11 }}>LOAD RECEIVED ALERTS</button>
      {panel?.status === 'loading' && <p role="status" style={{ fontSize: 11, marginTop: 8 }}>Loading…</p>}
      {panel?.status === 'unauthorized' && <p role="alert" style={{ fontSize: 11, marginTop: 8, color: 'var(--warn)' }}>The backend refused this session for the alert list.</p>}
      {panel?.status === 'unreachable' && <p role="alert" style={{ fontSize: 11, marginTop: 8, color: 'var(--warn)' }}>The backend did not answer.</p>}
      {panel?.status === 'ok' && (
        <div data-testid="tv-alerts" style={{ marginTop: 8 }}>
          {panel.data.ideas.length === 0 && <p style={{ fontSize: 11 }}>No alerts received since the backend last started.</p>}
          {panel.data.dropped > 0 && <p style={{ fontSize: 11, color: 'var(--warn)' }}>{panel.data.dropped} entries were unreadable and are not shown.</p>}
          {panel.data.ideas.map((i) => {
            const p = tvPrefill(i)
            const label = `${i.rawTicker} ${i.side}${i.timeframe ? ` ${i.timeframe}` : ''} · ${new Date(i.receivedAt).toISOString().slice(11, 16)} UTC`
            return (
              <div key={i.contentHash + i.receivedAt} style={{ display: 'flex', gap: 8, alignItems: 'center', fontFamily: MONO, fontSize: 11, marginBottom: 4 }}>
                <span>{label}</span>
                {'reason' in p
                  ? <span style={{ color: 'var(--warn)' }}>{p.reason}</span>
                  : <button type="button" aria-label={`Load alert ${p.setupId}`} onClick={() => onLoad(p)}>LOAD</button>}
              </div>
            )
          })}
        </div>
      )}
    </Panel>
  )
}
