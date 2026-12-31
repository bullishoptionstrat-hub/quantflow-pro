import { useEffect, useRef, useState } from 'react'
import type { Study } from '@/lib/market/technicals'
import type { gbm } from '@/lib/market/scenarios'
import { fmt } from './Shared'

type Sample = number | null
interface PlotProps {
  label: string
  x: string[]
  lines?: { color: string; values: Sample[]; dashed?: boolean }[]
  candles?: Study['rows']
  band?: ReturnType<typeof gbm>[]
  bandStart?: number
  columns?: Sample[]
  colors?: boolean[]
  cursor?: number
  select?: (i: number) => void
  limits?: [number, number]
  height?: number
  dates?: boolean
  pct?: boolean
}
const up = '#4ade80',
  down = '#fb7185'
export function Plot({
  label,
  x,
  lines = [],
  candles,
  columns,
  colors,
  band,
  bandStart = 0,
  cursor,
  select,
  limits,
  height = 282,
  dates = false,
  pct,
}: PlotProps) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(760)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.max(220, Math.floor(entry.contentRect.width)))
    })
    if (box.current) observer.observe(box.current)
    return () => observer.disconnect()
  }, [])
  const values = [
    ...lines.flatMap((l) => l.values),
    ...(candles?.flatMap((b) => [b.low, b.high]) ?? []),
    ...(band?.flatMap((b) => [b.low, b.high]) ?? []),
    ...(columns ? [0, ...columns] : []),
  ].filter((v): v is number => v !== null && Number.isFinite(v))
  if (!x.length || !values.length) return <p>{label} unavailable</p>
  const min = limits?.[0] ?? Math.min(...values),
    max = limits?.[1] ?? Math.max(...values)
  const pad = limits ? 0 : (max - min) * 0.06 || Math.max(0.01, Math.abs(max) * 0.02)
  const low = min - pad,
    high = max + pad
  const left = 8,
    right = width - (Math.abs(max) > 9999 ? 89 : 74),
    bottom = height - (dates ? 26 : 8)
  const step = (right - left) / x.length
  const px = (i: number) => left + (i + 0.5) * step
  const py = (n: number) => bottom - ((n - low) / (high - low)) * (bottom - 11)
  const count = height > 160 ? 4 : 2
  const points = (arr: Sample[]) =>
    arr.map((n, i) => (n === null ? '' : (i && arr[i - 1] !== null ? 'L' : 'M') + px(i) + ',' + py(n))).join('')
  return (
    <div ref={box} className="mlPlot">
      <svg
        role="img"
        aria-label={label}
        width="100%"
        height={height}
        viewBox={'0 0 ' + width + ' ' + height}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          select?.(
            Math.min(
              x.length - 1,
              Math.max(0, Math.floor((((e.clientX - rect.left) * width) / rect.width - left) / step)),
            ),
          )
        }}
      >
        {Array.from({ length: count + 1 }, (_, i) => {
          const price = low + ((high - low) * i) / count,
            y = py(price)
          return (
            <g key={i}>
              <path d={'M' + left + ' ' + y + 'H' + right} stroke="#233148" />
              <text x={width - 4} y={y + 4} textAnchor="end">
                {fmt(price, Math.abs(price) > 999999 ? 0 : 2)}
                {pct ? '%' : ''}
              </text>
            </g>
          )
        })}
        {band && (
          <polygon
            points={[
              ...band.map((b, i) => px(i + bandStart) + ',' + py(b.high)),
              ...band.map((b, i) => px(i + bandStart) + ',' + py(b.low)).reverse(),
            ].join(' ')}
            fill="#8b5cf6"
            opacity=".19"
          />
        )}
        {columns?.map(
          (v, i) =>
            v !== null && (
              <rect
                key={i}
                x={px(i) - step * 0.34}
                y={Math.min(py(v), py(0))}
                width={Math.max(0.5, step * 0.68)}
                height={Math.abs(py(v) - py(0))}
                fill={colors?.[i] ? up : down}
                opacity=".65"
              />
            ),
        )}
        {candles?.map((b, i) => {
          const color = b.close >= b.open ? up : down
          return (
            <g key={b.date}>
              <path stroke={color} d={'M' + px(i) + ' ' + py(b.high) + 'V' + py(b.low)} />
              <rect
                fill={color}
                x={px(i) - step * 0.31}
                y={py(Math.max(b.open, b.close))}
                width={Math.max(0.5, step * 0.62)}
                height={Math.max(1, Math.abs(py(b.open) - py(b.close)))}
              />
            </g>
          )
        })}
        {lines.map((l, i) => (
          <path
            key={i}
            fill="none"
            stroke={l.color}
            strokeWidth={1.7}
            strokeDasharray={l.dashed ? '5 5' : undefined}
            d={points(l.values)}
          />
        ))}
        {bandStart > 0 && <path stroke="#a78bfa" strokeDasharray="4 3" d={'M' + px(bandStart) + ' 5V' + bottom} />}
        {cursor !== undefined && (
          <path stroke="#94a3b8" strokeDasharray="3 4" d={'M' + px(cursor) + ' 5V' + bottom} />
        )}
        {dates &&
          [0, 0.5, 1].map((position, i) => (
            <text
              key={i}
              x={left + position * (right - left)}
              y={height - 5}
              textAnchor={i === 0 ? 'start' : i === 1 ? 'middle' : 'end'}
            >
              {x[Math.round(position * (x.length - 1))]}
            </text>
          ))}
      </svg>
    </div>
  )
}
export function Spark({ rows }: { rows: Study['rows'] }) {
  const bars = rows.slice(-32)
  if (bars.length < 2) return null
  const min = Math.min(...bars.map((b) => b.low)),
    max = Math.max(...bars.map((b) => b.high))
  const y = (v: number) => 27 - ((v - min) / (max - min || 1)) * 25
  return (
    <svg
      viewBox="0 0 132 30"
      width="100%"
      height="30"
      role="img"
      aria-label={'Last ' + bars.length + ' daily candles'}
    >
      {bars.map((b, i) => {
        const x = 2 + (i * 128) / (bars.length - 1),
          color = b.close >= b.open ? up : down
        return (
          <g key={b.date}>
            <path stroke={color} d={'M' + x + ' ' + y(b.low) + 'V' + y(b.high)} />
            <path stroke={color} strokeWidth="3" d={'M' + x + ' ' + y(b.open) + 'V' + y(b.close)} />
          </g>
        )
      })}
    </svg>
  )
}
