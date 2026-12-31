import { useState } from 'react'
import { ArrowUpDown, Bell, Plus, Trash2 } from 'lucide-react'
import { useStore } from '@/store/useStore'
import { MIN_SAMPLE } from '@/lib/journal'
import { signedPct } from '@/lib/format'
import { FACTORS, fiveBar } from '@/lib/market/technicals'
import { isSymbol } from '@/lib/market/data'
import { type Lab, fmt, percent, Pin, Quote, tint } from './Shared'

export function Monitor({
  lab,
  index,
  choose,
  scanner,
  setScanner,
}: {
  lab: Lab
  index: number
  choose: (n: number) => void
  scanner: boolean
  setScanner: (v: boolean) => void
}) {
  const { w, symbol, feed, studies, now, patch, status, go } = lab
  const flow = useStore((s) => s.watchlist)
  const [manage, setManage] = useState(false)
  const [cost, setCost] = useState(5)
  const [sort, setSort] = useState('List order')
  const [ascending, setAscending] = useState(false)
  const list = w.lists[index] ?? w.lists[0]
  function save(symbols: string[]) {
    if (symbols.length > 200) return status('Limit of 200 symbols per list.')
    patch({ lists: w.lists.map((l) => (l === list ? { ...l, symbols } : l)) })
  }
  function name(rename = false) {
    if (!rename && w.lists.length >= 100) return status('Limit of 100 lists.')
    const value = window
      .prompt(rename ? 'Rename this list' : 'New watchlist name', rename ? list.name : '')
      ?.trim()
    if (!value) return
    if (value.length > 40 || w.lists.some((l) => l.name.toLowerCase() === value.toLowerCase()))
      return status('Use a unique name of up to 40 characters.')
    if (rename) patch({ lists: w.lists.map((l) => (l === list ? { ...l, name: value } : l)) })
    else {
      patch({ lists: [...w.lists, { name: value, symbols: [] }] })
      choose(w.lists.length)
    }
  }
  const rows = list.symbols.map((s) => {
    const st = studies[s],
      last = st?.last,
      q = feed.quote(s)
    const test = st ? fiveBar(st.rows, cost) : undefined
    return { s, last, range: st?.range, q, test }
  })
  function metric(row: (typeof rows)[number]) {
    if (sort === 'Symbol') return row.s
    if (sort === 'Score') return row.last?.score
    if (sort === 'RVOL') return row.last?.rvol
    if (sort === 'RSI') return row.last?.rsi
    return row.q?.changePct
  }
  if (sort !== 'List order')
    rows.sort((a, b) => {
      const x = metric(a),
        y = metric(b)
      if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1
      return (ascending ? 1 : -1) * (x < y ? -1 : x > y ? 1 : 0)
    })
  const extra = flow.filter((s) => isSymbol(s) && !list.symbols.includes(s))
  return (
    <section className="mlPanel">
      <div className="mlRow split mlManage">
        <div className="mlRow">
          <select aria-label="Watchlist" value={list.name} onChange={(e) => choose(e.target.selectedIndex)}>
            {w.lists.map((l) => (
              <option key={l.name} value={l.name}>
                {l.name} ({l.symbols.length})
              </option>
            ))}
          </select>
          <button aria-expanded={manage} onClick={() => setManage(!manage)}>
            {manage ? 'Done' : 'Edit lists'}
          </button>
        </div>
        <div className="mlRow">
          <button aria-pressed={!scanner} onClick={() => setScanner(false)}>
            Quotes
          </button>
          <button aria-pressed={scanner} onClick={() => setScanner(true)}>
            Quant scanner
          </button>
        </div>
      </div>
      {manage && (
        <div className="mlRow mlInset">
          <button onClick={() => name()}>
            <Plus size={14} />
            List
          </button>
          <button onClick={() => name(true)}>Rename</button>
          <button
            aria-label="Delete list"
            disabled={w.lists.length === 1}
            onClick={() => {
              if (confirm('Delete ' + list.name + ' from this device?')) {
                patch({ lists: w.lists.filter((l) => l !== list) })
                choose(0)
              }
            }}
          >
            <Trash2 size={15} />
          </button>
          <button disabled={list.symbols.includes(symbol)} onClick={() => save([...list.symbols, symbol])}>
            {list.symbols.includes(symbol) ? symbol + ' in list' : '+ ' + symbol}
          </button>
          <button disabled={!extra.length} onClick={() => save(Array.from(new Set([...list.symbols, ...extra])))}>
            Add flow watchlist
          </button>
          <button
            disabled={!Object.keys(studies).some((s) => !list.symbols.includes(s))}
            onClick={() => save(Array.from(new Set([...list.symbols, ...Object.keys(studies)])))}
          >
            Add loaded symbols
          </button>
        </div>
      )}
      <div className="mlRow mlSort">
        {!manage && !list.symbols.includes(symbol) && (
          <button onClick={() => save([...list.symbols, symbol])}>+ {symbol}</button>
        )}
        <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value)}>
          {['List order', 'Symbol', 'Change %', 'Score', 'RVOL', 'RSI'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <button disabled={sort === 'List order'} onClick={() => setAscending(!ascending)}>
          <ArrowUpDown size={14} />
          {ascending ? 'Asc' : 'Desc'}
        </button>
        {scanner && (
          <label>
            Round trip (bps){' '}
            <input
              type="number"
              min="0"
              max="500"
              value={cost}
              onChange={(e) => setCost(Math.min(500, Math.max(0, Number(e.target.value))))}
            />
          </label>
        )}
      </div>
      {scanner && (
        <details>
          <summary>How scores work</summary>
          <p>
            Daily score counts {FACTORS.join(' · ')}. A squeeze means band width is in the lowest tenth of the
            prior 60 readings. Crosses are new 50/200 SMA events.
          </p>
        </details>
      )}
      {!rows.length ? (
        <p>Search a ticker above and add it to this list.</p>
      ) : (
        <div className="mlScroll" tabIndex={0} role="region" aria-label="Watchlist table">
          <table>
            <thead>
              <tr>
                <th>Symbol</th>
                {scanner ? (
                  <>
                    <th>Score</th>
                    <th>RVOL</th>
                    <th>RSI 14</th>
                    <th>Cross / BB</th>
                    <th>5 bars · n</th>
                    <th>Win / mean</th>
                  </>
                ) : (
                  <>
                    <th>Quote / change</th>
                    <th>Source</th>
                    <th>Daily close</th>
                    <th>252-bar range</th>
                    <th>Actions</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ s, last, range, q, test }) => (
                <tr key={s} data-active={s === symbol}>
                  <td>
                    <button className="mlLink" onClick={() => go('Chart', s)}>
                      {s}
                    </button>
                    {scanner && <small>{last?.date ?? 'No bars'}</small>}
                  </td>
                  {scanner ? (
                    !last ? (
                      <td colSpan={6}>
                        <button onClick={() => go('Data', s)}>Load daily history</button>
                      </td>
                    ) : (
                      <>
                        <td>
                          <strong>{last.score === null ? '—' : last.score + '/5'}</strong>
                        </td>
                        <td>{last.rvol === null ? '—' : fmt(last.rvol) + '×'}</td>
                        <td>{fmt(last.rsi, 1)}</td>
                        <td>
                          {last.cross ?? '—'} / {last.squeeze == null ? '—' : last.squeeze ? 'Squeeze' : 'Normal'}
                        </td>
                        <td>{test?.n}</td>
                        <td>
                          {percent(test?.win)} / {signedPct(test?.mean)}
                        </td>
                      </>
                    )
                  ) : (
                    <>
                      <td>
                        <Quote q={q} now={now} />
                      </td>
                      <td>
                        {q?.source ?? '—'}
                        <small className={tint(q?.change)}>
                          {q?.changeBasis === 'conflict'
                            ? 'Conflict'
                            : q?.change != null
                              ? (q.change >= 0 ? '+' : '') + fmt(q.change)
                              : '—'}
                        </small>
                      </td>
                      <td>
                        {last ? (
                          <>
                            {fmt(last.close)}
                            <small>{last.date}</small>
                          </>
                        ) : (
                          <button onClick={() => go('Data', s)}>Load</button>
                        )}
                      </td>
                      <td>
                        {range && last ? (
                          <>
                            <progress max={range.high - range.low || 1} value={last.close - range.low} />
                            <small>
                              {fmt(range.low)} – {fmt(range.high)}
                            </small>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <div className="mlRow">
                          <Pin lab={lab} symbol={s} />
                          <button aria-label={'Alert on ' + s} onClick={() => go('Alerts', s)}>
                            <Bell size={14} />
                          </button>
                          <button
                            aria-label={'Remove ' + s}
                            onClick={() => save(list.symbols.filter((x) => x !== s))}
                          >
                            ×
                          </button>
                        </div>
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p>
        {scanner
          ? 'Exploratory long study. Scores of 4–5 at close enter at the next open and exit at the fifth close, with no overlap. Rates hidden until ' +
            MIN_SAMPLE +
            ' outcomes. Missing inputs stay blank. No out-of-sample claim.'
          : 'Quote times in New York. Daily studies use only the loaded history. A list entry does not subscribe the feed to a new symbol.'}
      </p>
    </section>
  )
}
