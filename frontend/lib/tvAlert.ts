import { specFor } from '@/lib/contractSpecs'
import { geometryProblem, type IdeaPrefill } from '@/lib/replayIdea'

/**
 * A TradingView alert carried to the trade ticket.
 *
 * The backend accepts an alert at `POST /api/webhooks/tradingview` behind a
 * shared secret, normalizes it with a versioned adapter
 * (`backend/src/webhooks/tradingview.ts`) and lists it to signed-in readers at
 * `GET /api/webhooks/tradingview/alerts`. This module turns one of those into a
 * ticket link and back.
 *
 * The prefill is the replay idea's, field for field, and the ticket applies it
 * with the same rule (`withIdeaPrefill` in `lib/replayIdea.ts`): **tighten-only**.
 * It fills instrument, direction, setup ID, entry, stop and one target, and
 * only where the ticket is still empty. It answers no gate, picks no model,
 * says nothing about liquidity, and supplies no budget, cost or slippage. An
 * alert cannot make a ticket pass a gate the trader has not passed.
 *
 * The alert's id (the SHA-256 the adapter computes) becomes the setup ID, so
 * the journal's one-attempt rule applies to each alert as it does to a typed
 * idea. The prices are what the alert sent; nothing here checked them against
 * a quote, and the ticket says so.
 */

export const TV_LINK_VERSION = '1' as const
export const TV_SETUP_LABEL = 'TRADINGVIEW_ALERT' as const

/** One alert as `GET /api/webhooks/tradingview/alerts` publishes it. */
export interface TvAlert {
  id: string
  adapterVersion: string
  receivedAt: string
  rawSymbol: string
  symbol: string
  side: string
  entry: number
  stop: number
  target: number
  setup: string | null
  alertId: string | null
  alertTime: string | null
}

export interface TvAlertsBody {
  adapterVersion: string
  enabled: boolean
  reason: string | null
  counts: { accepted: number; duplicates: number; refused: number }
  note: string
  alerts: TvAlert[]
}

export type TvPrefill = IdeaPrefill & { source: typeof TV_SETUP_LABEL; receivedAt: number }

const HASH = /^[0-9a-f]{64}$/
const SYMBOL = /^[A-Z0-9.]{1,10}$/
const ADAPTER = /^tradingview-alert\/\d+$/
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The prefill for an alert, or why it cannot open a ticket. */
export function tvPrefill(a: {
  id: string; adapterVersion: string; receivedAt: number; symbol: string; side: string
  entry: number | null; stop: number | null; target: number | null
}): TvPrefill | { reason: string } {
  if (!HASH.test(a.id)) return { reason: 'The alert has no content-hash ID.' }
  if (!ADAPTER.test(a.adapterVersion)) return { reason: 'The alert does not name its adapter version.' }
  if (!fin(a.receivedAt)) return { reason: 'The alert has no receipt time.' }
  if (a.side !== 'LONG' && a.side !== 'SHORT') return { reason: 'The alert has no direction.' }
  if (!fin(a.entry) || !fin(a.stop) || !fin(a.target)) return { reason: 'The alert is missing its entry, stop or target.' }
  const g = geometryProblem(a.side, a.entry, a.stop, a.target)
  if (g) return { reason: g.replace('idea', 'alert') }
  const sym = a.symbol.trim().toUpperCase()
  if (sym !== '' && !SYMBOL.test(sym)) return { reason: 'The alert has no readable symbol.' }
  return {
    source: TV_SETUP_LABEL,
    ideaId: a.id, setup: TV_SETUP_LABEL, side: a.side,
    symbol: sym !== '' && specFor(sym) ? sym : '', replaySymbol: sym,
    entry: a.entry, stop: a.stop, target: a.target,
    actionableAt: a.receivedAt, receivedAt: a.receivedAt, setupMethodVersion: a.adapterVersion,
  }
}

/** The prefill for an alert from the list, or why not. */
export function prefillFromAlert(a: TvAlert): TvPrefill | { reason: string } {
  return tvPrefill({ ...a, receivedAt: Date.parse(a.receivedAt) })
}

/** The ticket URL for a prefill. */
export function tvLinkQuery(p: TvPrefill): string {
  const q = new URLSearchParams({
    tv: TV_LINK_VERSION, alert: p.ideaId, side: p.side, symbol: p.replaySymbol,
    entry: String(p.entry), stop: String(p.stop), target: String(p.target),
    at: String(p.receivedAt), adapter: p.setupMethodVersion,
  })
  return `/ticket?${q.toString()}`
}

/**
 * Read a prefill back off the ticket's URL. Null when no alert link is
 * present; an error when one is present and fails any check the link was
 * built with. A tampered link is refused whole, not half-applied.
 */
export function parseTvLink(search: URLSearchParams): TvPrefill | { error: string } | null {
  if (!search.has('tv')) return null
  if (search.get('tv') !== TV_LINK_VERSION) return { error: `Unknown TradingView link version ${search.get('tv')}.` }
  const num = (k: string): number | null => {
    const v = search.get(k)
    if (v === null || v.trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const p = tvPrefill({
    id: search.get('alert') ?? '', adapterVersion: search.get('adapter') ?? '', receivedAt: num('at') ?? NaN,
    symbol: search.get('symbol') ?? '', side: search.get('side') ?? '',
    entry: num('entry'), stop: num('stop'), target: num('target'),
  })
  return 'reason' in p ? { error: `TradingView link refused: ${p.reason}` } : p
}

export function isTvPrefill(p: IdeaPrefill): p is TvPrefill {
  return (p as Partial<TvPrefill>).source === TV_SETUP_LABEL
}

/** One line for the ticket saying where the prefilled numbers came from. */
export function tvPrefillNote(p: TvPrefill): string {
  const when = new Date(p.receivedAt).toISOString().replace('T', ' ').slice(0, 16)
  const sym = p.symbol === ''
    ? (p.replaySymbol === '' ? ' The alert named no readable symbol, so choose the instrument.' : ` ${p.replaySymbol} is not a preset, so choose the instrument.`)
    : ''
  return `Prefilled from TradingView alert ${p.ideaId.slice(0, 12)}… (${p.side}, received ${when} UTC, ${p.setupMethodVersion}). These prices are what the alert sent, not a quote this terminal checked. No gate is answered by the alert.${sym}`
}
