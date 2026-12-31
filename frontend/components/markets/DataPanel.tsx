import { useState } from 'react'
import { supabase } from '@/lib/supabase'
import { apiFetch } from '@/lib/apiFetch'
import {
  download,
  readOpinions,
  readValuations,
  type Valuation,
  validateBars,
  type Series,
  type Opinion,
} from '@/lib/market/data'
import { parseLists, parseWorkspace } from '@/lib/market/workspace'
import { VIEWS, type View } from '@/lib/market/commands'
import { ImportFile, Stats, type Lab } from './Shared'

const NAME = 'Market Lab · lists v1'
export function DataPanel({
  lab,
  account,
  load,
  clear,
  historyImport,
  ratings,
  valuations,
  reset,
}: {
  lab: Lab
  account: string | null
  valuations: (values: Record<string, Valuation>) => void
  load: (s: Record<string, Series>) => void
  clear: () => void
  historyImport: (text: string) => void
  ratings: (rows: Opinion[]) => void
  reset: () => void
}) {
  const { symbol, feed, w, patch, status, data, opinions, go } = lab
  const [busy, setBusy] = useState(false)
  async function provider() {
    setBusy(true)
    try {
      const res = await apiFetch('/api/macro/daily?symbol=' + encodeURIComponent(symbol), { cache: 'no-store' })
      if (!res.ok) {
        status(
          res.status === 403 || res.status === 401
            ? 'History disabled for this account. Import a CSV instead.'
            : res.status === 429
              ? 'Rate limit reached. Try later.'
              : 'Daily history unavailable. Check the US equity or ETF symbol.',
        )
        return
      }
      const body = await res.json()
      if (body.symbol !== symbol || body.source !== 'twelvedata') throw new Error()
      load({ [symbol]: { source: 'Twelve Data', bars: validateBars(body.bars) } })
    } catch {
      status('Unable to validate history. Existing data kept.')
    } finally {
      setBusy(false)
    }
  }
  async function cloud(restore: boolean) {
    if (!account || busy) return
    setBusy(true)
    try {
      if (restore) {
        const result = await supabase
          .from('saved_filters')
          .select('filter_json,created_at')
          .eq('user_id', account)
          .eq('name', NAME)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (result.error) throw result.error
        if (!result.data) return status('No saved lists found for this account.')
        const next = parseLists(result.data.filter_json)
        if (!confirm('Replace local lists and pins with the copy from ' + result.data.created_at + '?')) return
        patch(next)
        reset()
        status('Lists and pins restored.')
      } else {
        const result = await supabase
          .from('saved_filters')
          .insert({ user_id: account, name: NAME, filter_json: { version: 1, lists: w.lists, pinned: w.pinned } })
        if (result.error) throw result.error
        status('Saved a private snapshot of lists and pins.')
      }
    } catch {
      status('Account storage unavailable or snapshot invalid. Local workspace kept.')
    } finally {
      setBusy(false)
    }
  }
  const loaded = Object.entries(data)
  const count = Object.keys(lab.fundamentals).length
  return (
    <>
      <div className="mlColumns">
        <section className="mlPanel">
          <h2>
            Daily history <span>Session only</span>
          </h2>
          <p>
            Import completed bars before today in New York. Use one consistent adjustment basis, one row per
            trading date. Supply the ticker column for multiple symbols. Without it rows belong to {symbol}.
          </p>
          <code>symbol,date,open,high,low,close,volume</code>
          <p>
            ISO dates (YYYY-MM-DD). Symbol and volume are optional. Up to 3,000 bars per symbol, 4 MB per file.
          </p>
          <div className="mlRow">
            <ImportFile label="Import bars" apply={historyImport} status={status} />
            <button
              disabled={!account || busy || ['ES', 'NQ', 'GC', 'SI', 'MES', 'MNQ', 'CL'].includes(symbol)}
              onClick={provider}
            >
              Fetch {symbol} daily
            </button>
          </div>
          <p>
            Fetch uses the private Twelve Data connection for eligible US equities and ETFs. Requires sign-in,
            account access and separate credits. Use CSV for futures.
          </p>
          {loaded.map(([s, h]) => (
            <div className="mlRow split" key={s}>
              <button onClick={() => go('Chart', s)}>{s}</button>
              <span>
                {h.source} · {h.bars.length} bars · {h.bars.at(-1)?.date}
              </span>
            </div>
          ))}
          <h3>Valuation · {count} snapshots</h3>
          <code>symbol,date,market_cap,pe</code>
          <p>
            One dated snapshot per ticker. Use total market value in USD and a positive trailing P/E, or leave P/E
            blank.
          </p>
          <ImportFile
            label="Valuation CSV"
            status={status}
            apply={(text) => {
              const rows = readValuations(text)
              if (count && !confirm('Replace all valuation snapshots?')) return
              valuations(rows)
              status('Valuations loaded. See Brief for the selected ticker.')
            }}
          />
          <h3>Analyst reports · {opinions.length} rows</h3>
          <code>symbol,date,firm,rating,target</code>
          <p>Use buy, hold or sell with a positive price target and one row per firm, symbol and date.</p>
          <div className="mlRow">
            <ImportFile
              label="Ratings CSV"
              status={status}
              apply={(text) => {
                const rows = readOpinions(text)
                if (opinions.length && !confirm('Replace all loaded analyst reports?')) return
                ratings(rows)
                status('Loaded ' + rows.length + ' analyst reports. Open Brief for the selected ticker.')
              }}
            />
            <button disabled={!loaded.length && !opinions.length && !count} onClick={clear}>
              Clear session data
            </button>
          </div>
        </section>
        <section className="mlPanel">
          <h2>
            Workspace <span>{account ? 'Account on this device' : 'Local browser'}</span>
          </h2>
          <label>
            Start Market Lab on{' '}
            <select value={w.landing} onChange={(e) => patch({ landing: e.target.value as View })}>
              {VIEWS.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <p>
            Lists, pins, rules, preferences, holdings and notes stay in browser storage on this device. Local
            backups include these items in plain text. Quotes, histories, valuations, ratings and fired alerts are
            excluded.
          </p>
          <div className="mlRow">
            <button onClick={() => download('market-lab.json', JSON.stringify(w, null, 2))}>Save JSON</button>
            <ImportFile
              json
              label="Restore JSON"
              status={status}
              apply={(text) => {
                const next = parseWorkspace(text)
                if (confirm('Replace this entire local workspace, including holdings and notes?')) {
                  patch(next)
                  reset()
                  status('Workspace restored.')
                }
              }}
            />
          </div>
          <h3>Private list backup</h3>
          <p>
            With a signed-in account you can save named lists and pins to QuantFlow storage. Only those items are
            sent. Restore reads the latest snapshot.
          </p>
          <div className="mlRow">
            <button disabled={!account || busy} onClick={() => cloud(false)}>
              Back up lists
            </button>
            <button disabled={!account || busy} onClick={() => cloud(true)}>
              Restore lists
            </button>
          </div>
          <h3>Feed diagnostics</h3>
          <Stats
            items={[
              ['Board', feed.panel.status],
              ['Quotes', feed.panel.status === 'ok' ? feed.panel.data.length : '—'],
              ['Histories', loaded.length],
            ]}
          />
          <p>
            Quote presence depends on the configured board. Receipt-only timestamps cannot qualify for alerts or
            valuation. Daily data, valuations and ratings clear when you leave Market Lab.
          </p>
        </section>
      </div>
      <div className="mlPanel">
        <h2>Commands</h2>
        <p>
          Use the symbol box or Ctrl / ⌘ K. Append CHART, SCEN, ALERT, BRIEF or DATA to a ticker. SCAN and
          PORTFOLIO open their views. Company search covers the local directory. Use tickers for other instruments.
        </p>
        <div className="mlRow">
          {['SPY CHART', 'ES SCEN', 'QQQ ALERT', 'NVDA BRIEF'].map((command) => (
            <button
              key={command}
              onClick={() => {
                const [sym, verb] = command.split(' ')
                go(
                  verb === 'CHART'
                    ? 'Chart'
                    : verb === 'SCEN'
                      ? 'Scenarios'
                      : verb === 'ALERT'
                        ? 'Alerts'
                        : 'Brief',
                  sym,
                )
              }}
            >
              {command}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}
