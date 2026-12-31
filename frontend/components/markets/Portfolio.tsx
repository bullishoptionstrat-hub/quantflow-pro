import { useState } from 'react'
import { download, readHoldings, holdingsCsv, validHolding, decimal, type Holding } from '@/lib/market/data'
import { portfolio } from '@/lib/market/monitor'
import { fmt, money, percent, tint, ImportFile, Stats, type Lab } from './Shared'

export function Portfolio({ lab }: { lab: Lab }) {
  const { w, symbol, patch, feed, status, now, data, go } = lab
  const [daily, setDaily] = useState(false)
  const [draft, edit] = useState<Holding | null>(null)
  const p = portfolio(w.holdings, feed.quote, now, daily ? data : undefined)
  function save(rows: Holding[]) {
    if (rows.length > 500) return status('Limit of 500 holdings.')
    patch({ holdings: rows })
    edit(null)
    status('Portfolio updated.')
  }
  return (
    <section className="mlPanel">
      <div className="mlRow split">
        <h2>
          Holdings <span>Long USD equities and ETFs</span>
        </h2>
        <div className="mlRow">
          <ImportFile
            label="Import positions"
            status={status}
            apply={(text) => {
              const holdings = readHoldings(text)
              if (
                !w.holdings.length ||
                confirm('Replace all holdings with ' + holdings.length + ' imported positions?')
              )
                save(holdings)
            }}
          />
          <button disabled={!p.rows.length} onClick={() => download('positions.csv', holdingsCsv(w.holdings))}>
            Export CSV
          </button>
          <select
            aria-label="Valuation basis"
            value={daily ? 'bars' : 'board'}
            onChange={(e) => setDaily(e.target.value === 'bars')}
          >
            <option value="board">Fresh quotes</option>
            <option value="bars">Loaded closes</option>
          </select>
        </div>
      </div>
      <Stats
        items={[
          ['Market value', money(p.value)],
          ['Cost basis', money(p.cost)],
          ['Unrealized P&L', <span className={tint(p.pnl)}>{money(p.pnl)}</span>],
          ['Return', p.pnl === null ? '—' : percent((100 * p.pnl) / p.cost)],
        ]}
      />
      <p>
        {daily
          ? 'Latest closes must share the first holding’s date (' + (p.date ?? 'missing') + ').'
          : 'Only vendor-stamped quotes up to five minutes old qualify.'}
        {p.missing ? ' Missing ' + p.missing + ' marks. Total value, return and weights are withheld.' : ''}
      </p>
      <form
        key={(draft?.symbol ?? symbol) + (draft ? 'edit' : w.holdings.length)}
        className="mlRow"
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          const h = {
            symbol: String(f.get('symbol')).trim().toUpperCase(),
            shares: decimal(String(f.get('shares'))),
            cost: decimal(String(f.get('cost'))),
            sector: String(f.get('sector')).trim() || 'Other',
          }
          if (!validHolding(h))
            return status('Use a US share symbol and positive quantity and unit cost. Futures are excluded.')
          if (!draft && w.holdings.some((v) => v.symbol === h.symbol))
            return status('Already in holdings. Edit the existing row.')
          save(draft ? w.holdings.map((v) => (v.symbol === draft.symbol ? h : v)) : [...w.holdings, h])
        }}
      >
        <label>
          Ticker{' '}
          <input
            required
            name="symbol"
            size={8}
            maxLength={10}
            defaultValue={draft?.symbol ?? symbol}
            readOnly={!!draft}
          />
        </label>
        <label>
          Shares <input required name="shares" size={8} inputMode="decimal" defaultValue={draft?.shares} />
        </label>
        <label>
          Avg cost <input required name="cost" size={9} inputMode="decimal" defaultValue={draft?.cost} />
        </label>
        <label>
          Sector <input name="sector" size={12} maxLength={60} defaultValue={draft?.sector} />
        </label>
        <button className="primary">{draft ? 'Save' : 'Add holding'}</button>
        {draft && (
          <button type="button" onClick={() => edit(null)}>
            Cancel
          </button>
        )}
      </form>
      {p.rows.length > 0 && (
        <div className="mlScroll">
          <table>
            <thead>
              <tr>
                {['Ticker', 'Shares', 'Avg cost', 'Price', 'Value', 'Weight', 'P&L', 'Manage'].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {p.rows.map((r, i) => (
                <tr key={r.symbol}>
                  <td>
                    <button className="mlLink" onClick={() => go('Chart', r.symbol)}>
                      {r.symbol}
                    </button>
                    <small>{r.sector}</small>
                  </td>
                  <td>{r.shares}</td>
                  <td>{fmt(r.cost)}</td>
                  <td>{fmt(r.price)}</td>
                  <td>{money(r.value)}</td>
                  <td>{percent(p.value && r.value ? (100 * r.value) / p.value : null)}</td>
                  <td className={tint(r.pnl)}>
                    {money(r.pnl)}
                    {r.pnl !== null && r.pnl < 0 && <small>Review loss</small>}
                  </td>
                  <td>
                    <button onClick={() => edit(w.holdings[i])}>Edit</button>{' '}
                    <button
                      onClick={() => {
                        if (confirm('Remove ' + r.symbol + '?'))
                          save(w.holdings.filter((h) => h.symbol !== r.symbol))
                      }}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {p.sectors.length > 0 && (
        <>
          <h3>Sector concentration</h3>
          {p.sectors.map(([s, v]) => (
            <div key={s} className="mlRow">
              {s} <progress max="100" value={v} />
              {percent(v)}
            </div>
          ))}
        </>
      )}
      <p>
        CSV columns are ticker, shares, cost and optional sector. Average cost per share. Manual research only.
        Loss flags omit wash sales, lots, fees and taxes. No brokerage connection.
      </p>
    </section>
  )
}
