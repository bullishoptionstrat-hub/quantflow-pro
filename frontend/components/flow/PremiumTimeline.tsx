'use client'
import { useStore } from '@/store/useStore'
import { matchesFilters } from '@/lib/flowFilter'
import { premiumTimeline } from '@/lib/premiumTimeline'
import { formatPremium, formatTime } from '@/lib/utils'

const BUCKET_MINUTES = 5
const UNDERLYINGS = 3
const ROWS = 12

/**
 * Premium by 5-minute bucket for the underlyings carrying the most premium,
 * split by each signal's published sentiment. It reads the feed's filters, so
 * Observed Only and a ticker narrow it the same way they narrow the feed.
 */
export function PremiumTimeline() {
  const { flowEvents, filters } = useStore()
  const shown = flowEvents.filter(e => matchesFilters(e, filters))
  const tl = premiumTimeline(shown, BUCKET_MINUTES, UNDERLYINGS)

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card-header" style={{ padding: '10px 14px', display: 'block' }}>
        <h2 style={{ fontWeight: 700, fontSize: 13, color: '#fafafa', margin: 0 }}>PREMIUM BY SENTIMENT · {BUCKET_MINUTES}-MIN BUCKETS</h2>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4, fontFamily: "'JetBrains Mono', monospace" }}>
          {`Over ${shown.length} of ${flowEvents.length} signals held in this browser (at most 500, since page load) that pass the filters. Not a session total. Sentiment is as the backend published it; a multi-leg signal's legs are summed under its one sentiment. NET is bullish minus bearish premium.`}
          {tl.skipped > 0 && ` ${tl.skipped} signal(s) left out: a premium or time was not usable.`}
        </div>
      </div>
      {tl.underlyings.length === 0 ? (
        <div style={{ padding: '20px 14px', fontSize: 11, color: 'var(--text-muted)' }}>
          {flowEvents.length === 0 ? 'No signals held yet.' : 'No held signal passes the current filters.'}
        </div>
      ) : (
        tl.underlyings.map(u => (
          <div key={u.underlying} data-testid="premium-timeline" style={{ borderTop: '1px solid var(--border)' }}>
            <div style={{ padding: '8px 14px 4px', fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' }}>
              {u.underlying}
              <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 400, color: 'var(--text-muted)' }}>
                {`${formatPremium(u.total)} · ${u.signals} signal(s)`}
              </span>
              {u.constructed > 0 && (
                <span title="Signals constructed from aggregate volume or generated — not observed prints"
                  style={{ marginLeft: 6, fontSize: 9, color: '#fbbf24' }}>
                  {`SYN ${u.constructed}/${u.signals}`}
                </span>
              )}
            </div>
            <table style={{ width: '100%', fontSize: 11, fontFamily: "'JetBrains Mono', monospace", borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
                  <th style={{ padding: '4px 14px' }}>FROM</th>
                  <th>BULLISH</th>
                  <th>BEARISH</th>
                  <th>NEUTRAL</th>
                  <th>NET</th>
                  <th>SIGNALS</th>
                </tr>
              </thead>
              <tbody>
                {u.buckets.slice(-ROWS).map(b => (
                  <tr key={b.startMs} data-testid="premium-bucket" style={{ borderTop: '1px solid var(--border)' }}>
                    <td style={{ padding: '4px 14px' }}>{formatTime(new Date(b.startMs).toISOString())}</td>
                    <td>{formatPremium(b.bullish)}</td>
                    <td>{formatPremium(b.bearish)}</td>
                    <td>{formatPremium(b.neutral + b.unknown)}{b.unknown > 0 && <span title="Sentiment not published as BULLISH, BEARISH or NEUTRAL"> *</span>}</td>
                    <td>{`${b.net < 0 ? '−' : b.net > 0 ? '+' : ''}${formatPremium(Math.abs(b.net))}`}</td>
                    <td>{b.signals}{b.constructed > 0 && <span style={{ color: '#fbbf24' }}>{` (${b.constructed} SYN)`}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {u.buckets.length > ROWS && (
              <div style={{ padding: '4px 14px 8px', fontSize: 10, color: 'var(--text-muted)' }}>
                {`${u.buckets.length - ROWS} earlier bucket(s) not shown.`}
              </div>
            )}
          </div>
        ))
      )}
      {tl.seen > tl.underlyings.length && (
        <div style={{ padding: '6px 14px 10px', fontSize: 10, color: 'var(--text-muted)' }}>
          {`${tl.seen - tl.underlyings.length} more underlying(s) not shown.`}
        </div>
      )}
    </div>
  )
}
