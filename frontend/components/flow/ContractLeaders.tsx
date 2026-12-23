'use client'
import { useStore } from '@/store/useStore'
import { matchesFilters } from '@/lib/flowFilter'
import { contractLeaders } from '@/lib/contractLeaders'
import { formatPremium, formatTime, formatExpiry } from '@/lib/utils'

const LIMIT = 10

/**
 * Top contracts by premium, over the signals held in this browser that pass
 * the feed's filters. It reads the same filters as the feed, so narrowing the
 * feed (to one ticker, or to observed prints) narrows this panel the same way.
 */
export function ContractLeaders() {
  const { flowEvents, filters } = useStore()
  const shown = flowEvents.filter(e => matchesFilters(e, filters))
  const board = contractLeaders(shown, LIMIT)

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card-header" style={{ padding: '10px 14px', display: 'block' }}>
        <h2 style={{ fontWeight: 700, fontSize: 13, color: '#fafafa', margin: 0 }}>TOP CONTRACTS BY PREMIUM</h2>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4, fontFamily: "'JetBrains Mono', monospace" }}>
          {`Over ${shown.length} of ${flowEvents.length} signals held in this browser (at most 500, since page load) that pass the filters. Not a session total. A multi-leg signal is split by leg.`}
          {board.skipped > 0 && ` ${board.skipped} signal(s) or leg(s) left out: a figure was not a usable number.`}
        </div>
      </div>
      {board.leaders.length === 0 ? (
        <div style={{ padding: '20px 14px', fontSize: 11, color: 'var(--text-muted)' }}>
          {flowEvents.length === 0 ? 'No signals held yet.' : 'No held signal passes the current filters.'}
        </div>
      ) : (
        <table style={{ width: '100%', fontSize: 11, fontFamily: "'JetBrains Mono', monospace", borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
              <th style={{ padding: '6px 14px' }}>CONTRACT</th>
              <th>SIGNALS</th>
              <th>SIZE</th>
              <th>PREMIUM</th>
              <th>LAST</th>
            </tr>
          </thead>
          <tbody>
            {board.leaders.map(r => (
              <tr key={r.key} data-testid="contract-leader" style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: '6px 14px', color: 'var(--text-primary)' }}>
                  {`${r.underlying} ${formatExpiry(r.expiry)} ${r.strike}${r.option_type}`}
                  {r.constructed > 0 && (
                    <span
                      title="Signals constructed from aggregate volume or generated — not observed prints"
                      style={{ marginLeft: 6, fontSize: 9, color: '#fbbf24' }}
                    >
                      {`SYN ${r.constructed}/${r.signals}`}
                    </span>
                  )}
                </td>
                <td>{r.signals}</td>
                <td>{r.size.toLocaleString()}</td>
                <td>{formatPremium(r.premium)}</td>
                <td>{r.lastAt === null ? '—' : formatTime(r.lastAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {board.contracts > board.leaders.length && (
        <div style={{ padding: '6px 14px 10px', fontSize: 10, color: 'var(--text-muted)' }}>
          {`${board.contracts - board.leaders.length} more contract(s) not shown.`}
        </div>
      )}
    </div>
  )
}
