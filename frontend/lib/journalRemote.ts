/**
 * The journal under a signed-in account (`supabase/migrations/20261206150000_journal_entries.sql`).
 *
 * Row-level security on `auth.uid()` is what keeps one user's journal from
 * another's; this module only reads and writes the signed-in user's rows. It
 * keeps the browser journal's three rules:
 *  - **A journal that cannot be read is never written.** A failed read leaves
 *    the page read-only.
 *  - **A row that fails the shape check is counted, kept and never rewritten.**
 *    Its id is reserved: nothing new may take it.
 *  - **An entry is never deleted, and an import never rewrites one.** New
 *    entries are inserted ignoring any id that already exists, and the insert
 *    reports which ones it actually wrote, so a refused one is not shown as
 *    saved. Only an entry that already existed is updated.
 */
import { isEntry, type JournalEntry } from './journal'

export const JOURNAL_TABLE = 'journal_entries'

export interface JournalRow { id: string; entry: unknown }
type Err = { message: string } | null

/** The four calls the journal makes. A fake of this is what the tests drive. */
export interface JournalTable {
  readAll(): Promise<{ rows: JournalRow[] | null; error: Err }>
  /** Insert rows whose id is absent; returns the ids actually written. */
  insertNew(rows: JournalRow[]): Promise<{ written: string[] | null; error: Err }>
  /** Update rows that exist. */
  updateExisting(rows: JournalRow[]): Promise<{ error: Err }>
}

/** Minimal shape of the Supabase client the table needs. */
export interface SupabaseLike {
  from(table: string): any
}

export function supabaseJournalTable(client: SupabaseLike, userId: string): JournalTable {
  const withUser = (rows: JournalRow[]) => rows.map((r) => ({ user_id: userId, id: r.id, entry: r.entry }))
  return {
    async readAll() {
      const { data, error } = await client.from(JOURNAL_TABLE).select('id, entry')
      return { rows: (data as JournalRow[] | null) ?? null, error: error ? { message: String(error.message) } : null }
    },
    async insertNew(rows) {
      const { data, error } = await client.from(JOURNAL_TABLE)
        .upsert(withUser(rows), { onConflict: 'user_id,id', ignoreDuplicates: true }).select('id')
      return {
        written: Array.isArray(data) ? data.map((d: { id: unknown }) => String(d.id)) : null,
        error: error ? { message: String(error.message) } : null,
      }
    },
    async updateExisting(rows) {
      const { error } = await client.from(JOURNAL_TABLE).upsert(withUser(rows), { onConflict: 'user_id,id' })
      return { error: error ? { message: String(error.message) } : null }
    },
  }
}

export interface RemoteLoaded {
  entries: JournalEntry[]
  /** Ids of rows that failed the shape check: kept, counted, never rewritten. */
  rejectedIds: string[]
}

export function rowsToLoaded(rows: readonly JournalRow[]): RemoteLoaded {
  const entries: JournalEntry[] = []
  const rejectedIds: string[] = []
  for (const r of rows) {
    if (isEntry(r.entry) && (r.entry as JournalEntry).id === r.id) entries.push(r.entry as JournalEntry)
    else rejectedIds.push(String(r.id))
  }
  return { entries, rejectedIds }
}

/**
 * The parts of an entry frozen when it is saved. The migration's
 * `enforce_journal_entry_frozen` trigger refuses the same four, so an edit the
 * page would refuse here is also refused by the database.
 */
export const FROZEN_FIELDS = ['ticket', 'schema', 'savedAt', 'account'] as const

export type Plan =
  | { ok: true; inserts: JournalEntry[]; updates: JournalEntry[] }
  | { ok: false; reason: string }

/**
 * What a change from `prev` to `next` writes. New ids are inserts, changed
 * ones are updates, unchanged ones are nothing. A removed entry, a new one
 * taking a reserved (unreadable) id, or an edit to a frozen field refuses the
 * whole change.
 */
export function planChange(prev: readonly JournalEntry[], next: readonly JournalEntry[], reserved: readonly string[]): Plan {
  const before = new Map(prev.map((e) => [e.id, e]))
  const after = new Set(next.map((e) => e.id))
  const removed = prev.filter((e) => !after.has(e.id)).map((e) => e.id)
  if (removed.length > 0) return { ok: false, reason: `The journal never deletes an entry (${removed.length} would be removed). Nothing was changed.` }
  const taken = next.filter((e) => !before.has(e.id) && reserved.includes(e.id)).map((e) => e.id)
  if (taken.length > 0) return { ok: false, reason: `An entry the account holds but cannot read already uses the id ${taken.join(', ')}. Nothing was changed.` }
  const thawed = next.filter((e) => {
    const old = before.get(e.id)
    return old !== undefined && FROZEN_FIELDS.some((f) => JSON.stringify(old[f]) !== JSON.stringify(e[f]))
  }).map((e) => e.id)
  if (thawed.length > 0) return { ok: false, reason: `An entry's ticket, schema, saved time and account are frozen when it is saved (${thawed.join(', ')}). Nothing was changed.` }
  const inserts: JournalEntry[] = []
  const updates: JournalEntry[] = []
  for (const e of next) {
    const old = before.get(e.id)
    if (old === undefined) inserts.push(e)
    else if (JSON.stringify(old) !== JSON.stringify(e)) updates.push(e)
  }
  return { ok: true, inserts, updates }
}

/** Entries in this browser that the account does not hold, by id. */
export function browserOnly(local: readonly JournalEntry[], remote: readonly JournalEntry[], reserved: readonly string[]): JournalEntry[] {
  const have = new Set([...remote.map((e) => e.id), ...reserved])
  return local.filter((e) => !have.has(e.id))
}

const rowOf = (e: JournalEntry): JournalRow => ({ id: e.id, entry: e })

/**
 * Writes a planned change. Inserts first, then updates. Returns the ids that
 * did not reach the account, so the caller can say so instead of showing them
 * as saved.
 */
export async function writePlan(table: JournalTable, plan: { inserts: JournalEntry[]; updates: JournalEntry[] }):
  Promise<{ error: string | null; notWritten: string[] }> {
  if (plan.inserts.length > 0) {
    const r = await table.insertNew(plan.inserts.map(rowOf))
    if (r.error) return { error: `The account refused the save (${r.error.message}).`, notWritten: plan.inserts.map((e) => e.id).concat(plan.updates.map((e) => e.id)) }
    const written = new Set(r.written ?? [])
    const skipped = plan.inserts.filter((e) => !written.has(e.id)).map((e) => e.id)
    if (skipped.length > 0) return { error: `${skipped.length} new entr${skipped.length === 1 ? 'y was' : 'ies were'} not saved: the account already holds that id.`, notWritten: skipped.concat(plan.updates.map((e) => e.id)) }
  }
  if (plan.updates.length > 0) {
    const r = await table.updateExisting(plan.updates.map(rowOf))
    if (r.error) return { error: `The account refused the save (${r.error.message}).`, notWritten: plan.updates.map((e) => e.id) }
  }
  return { error: null, notWritten: [] }
}

/** The one-time import: adds the browser's entries the account lacks, never rewriting one it holds. */
export async function importBrowserEntries(table: JournalTable, toAdd: readonly JournalEntry[]):
  Promise<{ added: string[]; skipped: number; error: string | null }> {
  if (toAdd.length === 0) return { added: [], skipped: 0, error: null }
  const r = await table.insertNew(toAdd.map(rowOf))
  if (r.error) return { added: [], skipped: toAdd.length, error: `The account refused the import (${r.error.message}). Nothing was added.` }
  const written = r.written ?? []
  return { added: written, skipped: toAdd.length - written.length, error: null }
}
