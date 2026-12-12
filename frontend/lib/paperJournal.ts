/**
 * A paper fill as a journal entry, tagged PAPER.
 *
 * The backtester (`backend/src/backtest/engine.ts`) and a paper OMS record
 * fills the market never saw. Importing them lets their process be reviewed
 * beside the frozen ticket, and the `account: 'PAPER'` tag keeps them out of
 * every LIVE figure: statistics, breakdowns, the equity curve, the ticket's
 * attempt and stop-out gates, and the day's risk.
 *
 * Nothing is assumed. Units are an input (the backtester trades R, not size);
 * fees are an input, and a missing fee stays null so the trade has no realized
 * figure, exactly as a LIVE entry. A trade with no entry fill is refused; one
 * with an entry and no decided exit is TAKEN with no exits, never closed at a
 * price it did not reach.
 */
import { createEntry, type JournalEntry, type JournalSpec } from './journal'
import type { TicketRecord } from './tradeTicket'

/** The fields of a backtester `Trade` this reads. Epoch ms, as the engine writes them. */
export interface PaperTradeLike {
  side: 'LONG' | 'SHORT'
  entryFill: { price: number; at: number } | null
  exitFill: { price: number; at: number } | null
}

export interface PaperEntryInput {
  ticket: TicketRecord
  spec: JournalSpec
  trade: PaperTradeLike
  units: number
  fees: number | null
  savedAt: string
  id?: string
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

function iso(ms: number): string | null {
  if (!finite(ms)) return null
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

export function paperEntry(input: PaperEntryInput): { entry: JournalEntry } | { error: string } {
  const { ticket, trade, units, fees } = input
  if (ticket.direction !== trade.side) return { error: `The ticket is ${ticket.direction ?? 'without a direction'} and the paper trade is ${trade.side}.` }
  if (!Number.isInteger(units) || units < 1) return { error: 'Units must be a whole number of at least 1.' }
  if (fees !== null && (!finite(fees) || fees < 0)) return { error: 'Fees must be a non-negative number, or left empty.' }
  if (trade.entryFill === null) return { error: 'The paper trade was never filled; there is nothing to journal.' }
  const fillAt = iso(trade.entryFill.at)
  if (!finite(trade.entryFill.price) || fillAt === null) return { error: 'The paper entry fill has no usable price or time.' }
  let exitAt: string | null = null
  if (trade.exitFill !== null) {
    exitAt = iso(trade.exitFill.at)
    if (!finite(trade.exitFill.price) || exitAt === null) return { error: 'The paper exit fill has no usable price or time.' }
  }
  const made = createEntry(ticket, input.spec, input.savedAt, input.id)
  if ('error' in made) return made
  const entry: JournalEntry = {
    ...made.entry,
    account: 'PAPER',
    status: trade.exitFill === null ? 'TAKEN' : 'CLOSED',
    fill: { price: trade.entryFill.price, units, at: fillAt },
    exits: trade.exitFill === null ? [] : [{ price: trade.exitFill.price, units, at: exitAt as string }],
    fees,
  }
  return { entry }
}
