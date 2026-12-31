import { useRef, type ReactNode } from 'react'
import { Upload } from 'lucide-react'
import type { View } from '@/lib/market/commands'
import { MAX_BYTES, type Series, type Opinion, type Valuation } from '@/lib/market/data'
import type { Workspace } from '@/lib/market/workspace'
import type { Study } from '@/lib/market/technicals'
import { type Horizon, type Lookback, type scenarios } from '@/lib/market/scenarios'
import { isStale, type SpotFeed } from '@/lib/spotQuotes'
import { stamp } from '@/lib/market/monitor'
import { signedPct } from '@/lib/format'
import type { SpotQuote } from '@/lib/types'

export interface Lab {
  symbol: string
  feed: SpotFeed
  data: Record<string, Series>
  studies: Record<string, Study>
  opinions: Opinion[]
  fundamentals: Record<string, Valuation>
  w: Workspace
  patch: (changes: Partial<Workspace>) => void
  go: (view: View, symbol?: string) => void
  status: (message: string) => void
  now: number
  forecast: ReturnType<typeof scenarios>
  days: Horizon
  period: Lookback
  model: 'gbm' | 'bootstrap'
}
export const fmt = (n?: number | null, digits = 2) =>
  n == null || !Number.isFinite(n)
    ? '—'
    : n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
export const money = (n?: number | null) => (n == null ? '—' : '$' + fmt(n))
export const percent = (n?: number | null) => (n == null ? '—' : fmt(n, 1) + '%')
export const tint = (n?: number | null) => (!n ? '' : n > 0 ? 'up' : 'down')
export function Quote({ q, now }: { q?: SpotQuote; now: number }) {
  if (!q) return <span className="soft">No quote</span>
  const stale = isStale(q, now)
  return (
    <span className="mlQuote">
      <b>{fmt(q.price)}</b> <span className={stale ? 'soft' : tint(q.changePct)}>{signedPct(q.changePct)}</span>
      <small>
        {stale ? 'Dated · ' : ''}
        {stamp(q)}
      </small>
    </span>
  )
}
export function Stats({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="mlStats">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}
export function Empty({ lab, min = 1 }: { lab: Lab; min?: number }) {
  const count = lab.data[lab.symbol]?.bars.length ?? 0
  return (
    <section className="mlBlank">
      <h2>
        {lab.symbol} · Daily history {count ? 'incomplete' : 'needed'}
      </h2>
      <p>
        {count} loaded. This view needs at least {min} completed daily {min === 1 ? 'bar' : 'bars'} with valid
        prices.
      </p>
      <button className="primary" onClick={() => lab.go('Data')}>
        Load history
      </button>
    </section>
  )
}
export function ImportFile({
  label,
  apply,
  status,
  json = false,
}: {
  label: string
  apply: (text: string) => void
  status: Lab['status']
  json?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        hidden
        type="file"
        aria-label={label + ' file'}
        accept={json ? '.json' : '.csv,text/csv'}
        ref={ref}
        onChange={async (e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (!file) return
          try {
            if (file.size > MAX_BYTES) throw new Error('File exceeds 4 MB.')
            apply(await file.text())
          } catch (err) {
            status(err instanceof Error ? err.message : 'Import failed.')
          }
        }}
      />
      <button aria-label={label} onClick={() => ref.current?.click()}>
        <Upload size={15} />
        <span>{label}</span>
      </button>
    </>
  )
}
export function Pin({ lab, symbol }: { lab: Lab; symbol: string }) {
  const pins = lab.w.pinned,
    pinned = pins.includes(symbol)
  return (
    <button
      aria-label={(pinned ? 'Unpin ' : 'Pin ') + symbol}
      aria-pressed={pinned}
      onClick={() => {
        if (!pinned && pins.length >= 4) return lab.status('Four tiles are pinned. Unpin a symbol to make room.')
        lab.patch({ pinned: pinned ? pins.filter((x) => x !== symbol) : [...pins, symbol] })
      }}
    >
      {pinned ? 'Unpin' : 'Pin'}
    </button>
  )
}
