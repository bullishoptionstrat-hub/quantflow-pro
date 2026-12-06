'use client'
import { useMemo, useState } from 'react'
import { chartModel, flowOverlayModel, PROXY_LABEL, type ChartEvent, type Series } from '@/lib/structureChart'

/**
 * Candles of the imported bars with the structure engine's events drawn over
 * them, at a replay cursor. Every rule about what may be drawn lives in
 * `lib/structureChart.ts`; this component only lays it out. No order, no
 * signal: the chart shows what the engine published and when it knew it.
 */

const MONO = "'JetBrains Mono', monospace"
const W = 900, H = 320, PAD = 8, AXIS = 56
const fmtEt = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

const FLOW_COLOURS: Record<string, string> = { VWAP: '#38bdf8', CVD_TICK_RULE: '#38bdf8', CVD_CLOSE_LOCATION: '#f472b6' }
const flowColour = (id: string) => FLOW_COLOURS[id] ?? '#64748b'
const LEVEL_COLOURS: Record<string, string> = { POC: '#eab308', VAH: '#a3a3a3', VAL: '#a3a3a3', IB_HIGH: '#2dd4bf', IB_LOW: '#2dd4bf' }

function path(s: Series, X: (i: number) => number, Y: (v: number) => number): string[] {
  return s.segments.filter((seg) => seg.length > 0).map((seg) => seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${X(p.x).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' '))
}

export function StructureChart({ bars, events, overlay }: { bars: unknown; events: ChartEvent[]; overlay?: unknown }) {
  const closes = useMemo(() => chartModel(bars, events, null), [bars, events])
  const [cursorIdx, setCursorIdx] = useState<number | null>(null)
  const idx = cursorIdx ?? closes.bars.length - 1
  const cursor = closes.bars[idx]?.closedAt ?? null
  const m = useMemo(() => chartModel(bars, events, cursor), [bars, events, cursor])
  const f = useMemo(() => flowOverlayModel(overlay, m.bars, m.cursor), [overlay, m.bars, m.cursor])

  if (closes.bars.length === 0) {
    return <p role="note" style={{ fontSize: 12 }}>No drawable bar in this report{closes.unreadableBars > 0 ? ` (${closes.unreadableBars} bars did not form a candle)` : ''}.</p>
  }
  const n = closes.bars.length
  const prices = m.bars.flatMap((b) => [b.h, b.l]).concat(m.overlays.flatMap((o) => (o.type === 'BOX' ? [o.top, o.bottom] : [o.price])))
    .concat(f === null ? [] : [...f.price.flatMap((s) => s.segments.flat().map((p) => p.v)), ...f.levels.map((l) => l.price)])
  const hi = Math.max(...prices), lo = Math.min(...prices)
  const span = hi - lo || 1
  const cw = (W - AXIS - PAD) / n
  const X = (i: number) => PAD + i * cw + cw / 2
  const Y = (p: number) => PAD + ((hi - p) / span) * (H - 2 * PAD)

  return (
    <figure style={{ margin: 0 }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Candles to ${cursor !== null ? fmtEt(cursor) : ''} ET with ${m.overlays.length} structure marks`} style={{ width: '100%', height: 'auto', background: 'var(--bg-surface, transparent)' }}>
        {m.overlays.filter((o) => o.type === 'BOX').map((o) => o.type === 'BOX' && (
          <rect key={o.id} data-overlay="BOX" x={X(o.x) - cw / 2} width={Math.max(cw, (o.xEnd - o.x + 1) * cw)} y={Y(o.top)} height={Math.max(1, Y(o.bottom) - Y(o.top))}
            fill={o.label === 'FVG+' ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)'} stroke={o.open ? 'var(--accent, #22d3ee)' : 'none'} strokeDasharray="3 2" />
        ))}
        {m.bars.map((b, i) => {
          const up = b.c >= b.o
          const col = up ? 'var(--green, #22c55e)' : 'var(--red, #ef4444)'
          return (
            <g key={b.closedAt} data-bar={b.closedAt}>
              <line x1={X(i)} x2={X(i)} y1={Y(b.h)} y2={Y(b.l)} stroke={col} strokeWidth={1} />
              <rect x={X(i) - Math.max(0.5, cw * 0.35)} width={Math.max(1, cw * 0.7)} y={Y(Math.max(b.o, b.c))} height={Math.max(0.8, Math.abs(Y(b.o) - Y(b.c)))} fill={col} />
            </g>
          )
        })}
        {m.overlays.map((o) => {
          if (o.type === 'LEVEL') return <g key={o.id} data-overlay="LEVEL"><line x1={X(o.x)} x2={W - AXIS} y1={Y(o.price)} y2={Y(o.price)} stroke="#f59e0b" strokeDasharray="4 3" /><text x={W - AXIS + 2} y={Y(o.price) + 3} fontSize={9} fill="#f59e0b" fontFamily={MONO}>{o.label}</text></g>
          if (o.type === 'MARK') return <g key={o.id} data-overlay="MARK" data-kind={o.kind}><circle cx={X(o.x)} cy={Y(o.price)} r={2.5} fill="#a78bfa" /><text x={X(o.x) + 3} y={Y(o.price) - 3} fontSize={8} fill="#c4b5fd" fontFamily={MONO}>{o.label}</text></g>
          return null
        })}
        {f !== null && f.price.map((s) => path(s, X, Y).map((d, i) => (
          <path key={`${s.id}:${i}`} data-flow={s.id} d={d} fill="none" stroke={flowColour(s.id)} strokeWidth={s.id === 'VWAP' ? 1.4 : 0.8} strokeDasharray={s.id === 'VWAP' ? undefined : '2 2'}><title>{s.label}</title></path>
        )))}
        {f !== null && f.levels.map((l) => (
          <g key={l.id} data-flow-level={l.kind}>
            <line x1={X(l.x)} x2={W - AXIS} y1={Y(l.price)} y2={Y(l.price)} stroke={LEVEL_COLOURS[l.kind]} strokeDasharray="6 3"><title>{l.label}</title></line>
            <text x={X(l.x) + 2} y={Y(l.price) - 2} fontSize={8} fill={LEVEL_COLOURS[l.kind]} fontFamily={MONO}>{l.label}</text>
          </g>
        ))}
        <text x={W - AXIS + 2} y={PAD + 8} fontSize={9} fill="var(--text-muted, #94a3b8)" fontFamily={MONO}>{hi.toFixed(2)}</text>
        <text x={W - AXIS + 2} y={H - PAD} fontSize={9} fill="var(--text-muted, #94a3b8)" fontFamily={MONO}>{lo.toFixed(2)}</text>
      </svg>
      {f !== null && <CvdPane f={f} n={n} />}
      {f !== null && (
        <ul aria-label="Overlay legend" style={{ listStyle: 'none', padding: 0, margin: '6px 0 0', fontSize: 11, fontFamily: MONO, display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {[...f.price, ...f.cvd].map((s) => <li key={s.id} style={{ color: flowColour(s.id) }}>{s.label}</li>)}
          <li style={{ color: LEVEL_COLOURS.POC }}>POC / VAH / VAL · {PROXY_LABEL} · drawn from the session close</li>
          <li style={{ color: LEVEL_COLOURS.IB_HIGH }}>IB HIGH / LOW · {PROXY_LABEL} · drawn from the IB close</li>
        </ul>
      )}
      <label style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
        Replay to close{' '}
        <input type="range" aria-label="Replay cursor" min={0} max={n - 1} value={idx} onChange={(e) => setCursorIdx(Number(e.target.value))} style={{ width: '60%', verticalAlign: 'middle' }} />
        {' '}<span style={{ fontFamily: MONO }}>{cursor !== null ? `${fmtEt(cursor)} ET` : ''}</span>
      </label>
      <figcaption style={{ fontSize: 11, color: 'var(--text-muted)' }}>
        Closed bars only. Each mark appears at the bar that closed when the engine knew it (swings at their confirming bar, not their pivot). {m.bars.length} of {n} bars · {m.overlays.length} marks
        {closes.unreadableBars > 0 ? ` · ${closes.unreadableBars} bars not drawn (not a candle)` : ''}{m.unplacedEvents > 0 ? ` · ${m.unplacedEvents} events not placed (no bar closed at their knownAt)` : ''}. Swings, FVGs, BOS/CHoCH, sweeps and session levels are drawn; other kinds are in the table.
        {f !== null && ` Overlay: every line is an ${PROXY_LABEL} — a bar records no aggressor, so none of it is buying or selling volume. A gap in a line is a value the bars could not give (a missing volume), never a zero.${f.tpoFallbacks > 0 ? ` ${f.tpoFallbacks} session profile(s) use TPO because a bar carried no volume.` : ''}${f.unplaced > 0 ? ` ${f.unplaced} overlay values not placed.` : ''}`}
      </figcaption>
    </figure>
  )
}

/** CVD under both proxies, one zero line, one shared scale. */
function CvdPane({ f, n }: { f: NonNullable<ReturnType<typeof flowOverlayModel>>; n: number }) {
  const CH = 90
  const vals = f.cvd.flatMap((s) => s.segments.flat().map((p) => Math.abs(p.v)))
  const max = vals.length > 0 ? Math.max(...vals) : 0
  const cw = (W - AXIS - PAD) / n
  const X = (i: number) => PAD + i * cw + cw / 2
  const Y = (v: number) => CH / 2 - (max > 0 ? (v / max) * (CH / 2 - 6) : 0)
  return (
    <svg viewBox={`0 0 ${W} ${CH}`} role="img" aria-label={`Cumulative delta, two ${PROXY_LABEL} methods`} style={{ width: '100%', height: 'auto', marginTop: 4 }}>
      <line x1={PAD} x2={W - AXIS} y1={CH / 2} y2={CH / 2} stroke="var(--border, #334155)" />
      {f.cvd.map((s) => path(s, X, Y).map((d, i) => (
        <path key={`${s.id}:${i}`} data-flow={s.id} d={d} fill="none" stroke={flowColour(s.id)} strokeWidth={1}><title>{s.label}</title></path>
      )))}
      <text x={W - AXIS + 2} y={10} fontSize={9} fill="var(--text-muted, #94a3b8)" fontFamily={MONO}>CVD</text>
      <text x={W - AXIS + 2} y={20} fontSize={8} fill="var(--text-muted, #94a3b8)" fontFamily={MONO}>{PROXY_LABEL}</text>
      {vals.length === 0 && <text x={PAD + 4} y={CH / 2 - 4} fontSize={10} fill="var(--text-muted, #94a3b8)" fontFamily={MONO}>No CVD value at this cursor</text>}
    </svg>
  )
}
