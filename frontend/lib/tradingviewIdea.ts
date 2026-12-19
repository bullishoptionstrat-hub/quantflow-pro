import { specFor } from '@/lib/contractSpecs'
import type { Side } from '@/lib/riskSize'
import type { TicketInput } from '@/lib/tradeTicket'
import { geometryProblem } from '@/lib/replayIdea'

/**
 * A TradingView alert, received by `POST /api/webhook/tradingview` and listed
 * by `GET /api/webhook/tradingview/recent`, carried to the trade ticket.
 *
 * Same rule as a replay idea (`lib/replayIdea.ts`): the prefill is
 * **tighten-only**. It fills fields the trader could have typed — instrument
 * (presets only), direction, setup ID, entry, stop, the first target price —
 * and only where the ticket is still empty, and only with values the alert
 * actually sent: an absent price stays empty. It answers no gate, picks no
 * model, says nothing about internal or external liquidity, and supplies no
 * budget, cost or slippage. A ticket loaded from an alert evaluates exactly like
 * the same numbers typed by hand.
 *
 * The setup ID is `TV-` and the first 16 hex characters of the alert's content
 * hash, so the journal's one-attempt rule applies to an alert as it does to a
 * typed idea.
 */

export const TV_ADAPTER = 'tradingview/v1' as const

/** The wire shape of one received idea (`backend/src/tradingview/inbox.ts`). */
export interface TvIdeaWire {
  adapter: typeof TV_ADAPTER
  source: 'TRADINGVIEW_WEBHOOK'
  contentHash: string
  alertId: string | null
  symbol: string
  rawTicker: string
  side: Side
  entry: number | null
  stop: number | null
  targets: number[]
  timeframe: string | null
  barTime: number | null
  message: string | null
  receivedAt: number
}

export interface TvPrefill {
  contentHash: string
  alertId: string | null
  setupId: string
  side: Side
  /** The preset symbol; '' when the alert's symbol is not a preset here. */
  symbol: string
  rawTicker: string
  entry: number | null
  stop: number | null
  /** The first target, the only one filled. */
  target: number | null
  /** Targets after the first, named in the note and never filled. */
  moreTargets: number[]
  timeframe: string | null
  receivedAt: number
}

const HASH = /^[0-9a-f]{64}$/
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
const finOrNull = (v: unknown): v is number | null => v === null || fin(v)
const textOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string'

/** One received idea, checked field by field; null when anything fails. */
export function readTvIdea(v: unknown): TvIdeaWire | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.adapter !== TV_ADAPTER || o.source !== 'TRADINGVIEW_WEBHOOK') return null
  if (typeof o.contentHash !== 'string' || !HASH.test(o.contentHash)) return null
  if (o.side !== 'LONG' && o.side !== 'SHORT') return null
  if (typeof o.symbol !== 'string' || typeof o.rawTicker !== 'string') return null
  if (!finOrNull(o.entry) || !finOrNull(o.stop)) return null
  if (!Array.isArray(o.targets) || !o.targets.every(fin)) return null
  if (!textOrNull(o.alertId) || !textOrNull(o.timeframe) || !textOrNull(o.message)) return null
  if (!(o.barTime === null || (typeof o.barTime === 'number' && Number.isFinite(o.barTime)))) return null
  if (typeof o.receivedAt !== 'number' || !Number.isFinite(o.receivedAt)) return null
  return o as unknown as TvIdeaWire
}

/** The `/recent` body's ideas, and how many entries failed the shape check. */
export function readRecent(body: unknown): { ideas: TvIdeaWire[]; dropped: number } {
  const list = body !== null && typeof body === 'object' && Array.isArray((body as { ideas?: unknown }).ideas)
    ? (body as { ideas: unknown[] }).ideas : []
  const ideas = list.map(readTvIdea).filter((x): x is TvIdeaWire => x !== null)
  return { ideas, dropped: list.length - ideas.length }
}

/** Why the prices that were sent disagree with the direction, or null. */
export function tvGeometryProblem(side: Side, entry: number | null, stop: number | null, target: number | null): string | null {
  const below = (a: number, b: number) => (side === 'LONG' ? a < b : a > b)
  if (entry !== null && stop !== null && target !== null) return geometryProblem(side, entry, stop, target)
  if (entry !== null && stop !== null && !below(stop, entry)) return `A ${side} alert needs its stop on the far side of its entry.`
  if (entry !== null && target !== null && !below(entry, target)) return `A ${side} alert needs its target beyond its entry.`
  if (entry === null && stop !== null && target !== null && !below(stop, target)) return `A ${side} alert needs its target beyond its stop.`
  return null
}

/** The prefill for a received idea, or the reason it cannot be used. */
export function tvPrefill(idea: TvIdeaWire): TvPrefill | { reason: string } {
  const target = idea.targets[0] ?? null
  // The backend refuses bad geometry; re-checked here so a bad payload cannot
  // put a stop on the wrong side of a ticket.
  const g = tvGeometryProblem(idea.side, idea.entry, idea.stop, target)
  if (g) return { reason: g }
  return {
    contentHash: idea.contentHash, alertId: idea.alertId, setupId: `TV-${idea.contentHash.slice(0, 16)}`,
    side: idea.side, symbol: specFor(idea.symbol) ? idea.symbol : '', rawTicker: idea.rawTicker,
    entry: idea.entry, stop: idea.stop, target, moreTargets: idea.targets.slice(1),
    timeframe: idea.timeframe, receivedAt: idea.receivedAt,
  }
}

/**
 * Apply a prefill to a ticket input, filling only fields that are still empty
 * and only with values the alert sent. The page applies the same rule to its
 * string state; this is the form the tighten-only invariant is tested against.
 */
export function withTvPrefill(input: TicketInput, p: TvPrefill): TicketInput {
  const preset = p.symbol === '' ? undefined : specFor(p.symbol)
  const takeSymbol = input.symbol === '' && preset !== undefined
  return {
    ...input,
    symbol: takeSymbol ? p.symbol : input.symbol,
    spec: takeSymbol ? { tickSize: preset!.tickSize, tickValue: preset!.tickValue, unit: preset!.unit, micro: preset!.micro } : input.spec,
    side: input.side ?? p.side,
    setupId: input.setupId.trim() === '' ? p.setupId : input.setupId,
    entry: input.entry ?? p.entry,
    stop: input.stop ?? p.stop,
    targets: input.targets.length || p.target === null ? input.targets : [{ price: p.target, kind: null }],
  }
}

/** One line for the ticket saying where the prefilled numbers came from. */
export function tvPrefillNote(p: TvPrefill): string {
  const when = new Date(p.receivedAt).toISOString().replace('T', ' ').slice(0, 16)
  const sym = p.symbol === '' ? ` ${p.rawTicker} is not a preset, so choose the instrument.` : ''
  const absent = [p.entry === null && 'entry', p.stop === null && 'stop', p.target === null && 'target'].filter(Boolean)
  const gaps = absent.length ? ` The alert sent no ${absent.join(', ')}.` : ''
  const more = p.moreTargets.length ? ` Further targets ${p.moreTargets.join(', ')} were not filled; split exits yourself.` : ''
  return `Prefilled from TradingView alert ${p.setupId}${p.alertId ? ` (${p.alertId})` : ''}, ${p.rawTicker} ${p.side}${p.timeframe ? ` on ${p.timeframe}` : ''}, received ${when} UTC. An alert is not an order and answers no gate.${gaps}${more}${sym}`
}
