'use client'
import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/apiFetch'

/**
 * Keyless public-domain sources: U.S. Treasury Debt to the Penny and CFTC
 * Traders in Financial Futures. Field names are the routes' own
 * (`/api/macro/treasury`, `/api/macro/cot`). A missing figure renders `—`;
 * nothing here is filled in when a source has not answered.
 */
export interface TreasuryDebt {
  recordDate: string
  totalPublicDebt: number
  debtHeldByPublic: number | null
  intragovernmentalHoldings: number | null
}
/** One EIA series as `/api/macro/eia` publishes it. */
export interface EiaReading {
  seriesId: string
  label: string
  period: string
  value: number
  previousValue: number | null
  units: string | null
  frequency: 'weekly' | 'daily'
}
export interface CotPosition { long: number | null; short: number | null }
export interface CotReport {
  code: string
  market: string
  reportDate: string
  openInterest: number
  dealer: CotPosition
  assetManager: CotPosition
  leveragedFunds: CotPosition
}

const mono = "'JetBrains Mono', monospace"

export function trillions(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? `$${(v / 1e12).toFixed(3)}T` : '—'
}

/** Net contracts (long − short), or `—` when either side is missing. */
export function net(p: CotPosition): string {
  if (p.long === null || p.short === null) return '—'
  const n = p.long - p.short
  return `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}`
}

/** Change from the previous period, or `—` when EIA sent no previous value. */
export function change(r: Pick<EiaReading, 'value' | 'previousValue'>): string {
  if (r.previousValue === null || !Number.isFinite(r.previousValue)) return '—'
  const d = r.value - r.previousValue
  const digits = Math.abs(r.value) >= 1000 ? 0 : 2
  return `${d > 0 ? '+' : ''}${d.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

function Empty({ what, source = 'the source' }: { what: string; source?: string }) {
  return (
    <div style={{ padding: '24px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 11 }}>
      No {what} available — {source} has not reported yet. Its status is on the Settings page.
    </div>
  )
}

export default function PublicDataPanels() {
  const [debt, setDebt] = useState<TreasuryDebt | null>(null)
  const [cot, setCot] = useState<CotReport[]>([])
  const [eia, setEia] = useState<EiaReading[]>([])

  useEffect(() => {
    let live = true
    async function load() {
      const [t, c, e] = await Promise.allSettled([
        apiFetch('/api/macro/treasury').then(r => (r.ok ? r.json() : null)),
        apiFetch('/api/macro/cot').then(r => (r.ok ? r.json() : null)),
        apiFetch('/api/macro/eia').then(r => (r.ok ? r.json() : null)),
      ])
      if (!live) return
      setDebt(t.status === 'fulfilled' && t.value?.debt ? t.value.debt : null)
      setCot(c.status === 'fulfilled' && Array.isArray(c.value?.reports) ? c.value.reports : [])
      setEia(e.status === 'fulfilled' && Array.isArray(e.value?.readings) ? e.value.readings : [])
    }
    load()
    const id = setInterval(load, 5 * 60_000)
    return () => { live = false; clearInterval(id) }
  }, [])

  const asOf = cot.map(r => r.reportDate).sort().at(-1)

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16, marginTop: 16 }}>
      <div className="card" data-testid="treasury-panel">
        <div className="card-header"><span style={{ fontWeight: 700, fontSize: 12 }}>🏛 U.S. PUBLIC DEBT</span></div>
        {debt ? (
          <div style={{ padding: 16, fontFamily: mono, fontSize: 12, lineHeight: 1.8 }}>
            <div>Total outstanding: <strong>{trillions(debt.totalPublicDebt)}</strong></div>
            <div>Held by the public: {trillions(debt.debtHeldByPublic)}</div>
            <div>Intragovernmental: {trillions(debt.intragovernmentalHoldings)}</div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>As of {debt.recordDate} · U.S. Treasury FiscalData, Debt to the Penny</div>
          </div>
        ) : <Empty what="Treasury data" />}
      </div>
      <div className="card" data-testid="cot-panel">
        <div className="card-header"><span style={{ fontWeight: 700, fontSize: 12 }}>📑 CFTC POSITIONING (NET CONTRACTS)</span></div>
        {cot.length > 0 ? (
          <div style={{ padding: 12, overflowX: 'auto' }}>
            <table style={{ width: '100%', fontFamily: mono, fontSize: 11, borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ color: 'var(--text-muted)', textAlign: 'right' }}>
                  <th style={{ textAlign: 'left' }}>Market</th><th>Dealer</th><th>Asset mgr</th><th>Lev. funds</th><th>OI</th>
                </tr>
              </thead>
              <tbody>
                {cot.map(r => (
                  <tr key={r.code} style={{ textAlign: 'right' }}>
                    <td style={{ textAlign: 'left' }}>{r.market}</td>
                    <td>{net(r.dealer)}</td><td>{net(r.assetManager)}</td><td>{net(r.leveragedFunds)}</td>
                    <td>{r.openInterest.toLocaleString('en-US')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
              Positions as of {asOf} (the report Tuesday; published weekly) · Source: CFTC Commitments of Traders, futures only
            </div>
          </div>
        ) : <Empty what="CFTC positioning" />}
      </div>
      <div className="card" data-testid="eia-panel">
        <div className="card-header"><span style={{ fontWeight: 700, fontSize: 12 }}>🛢 ENERGY (EIA)</span></div>
        {eia.length > 0 ? (
          <div style={{ padding: 12, overflowX: 'auto' }}>
            <table style={{ width: '100%', fontFamily: mono, fontSize: 11, borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ color: 'var(--text-muted)', textAlign: 'right' }}>
                  <th style={{ textAlign: 'left' }}>Series</th><th>Value</th><th>Chg</th><th>Period</th>
                </tr>
              </thead>
              <tbody>
                {eia.map(r => (
                  <tr key={r.seriesId} style={{ textAlign: 'right' }}>
                    <td style={{ textAlign: 'left' }}>{r.label}</td>
                    <td>{r.value.toLocaleString('en-US')}{r.units ? ` ${r.units}` : ''}</td>
                    <td>{change(r)}</td>
                    <td>{r.period}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
              Period is the week or day each value is for · Source: U.S. Energy Information Administration
            </div>
          </div>
        ) : <Empty what="EIA energy data" source="the U.S. Energy Information Administration (EIA) source" />}
      </div>
    </div>
  )
}
