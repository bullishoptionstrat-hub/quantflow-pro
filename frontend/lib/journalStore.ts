'use client'
import { useCallback, useEffect, useState } from 'react'
import { isEntry, type JournalEntry } from './journal'
import { isSupabaseConfigured, supabase } from './supabase'
import {
  browserOnly, importBrowserEntries, planChange, rowsToLoaded, supabaseJournalTable, writePlan, type JournalTable,
} from './journalRemote'

/**
 * The journal lives in this browser's localStorage, or — when a Supabase
 * project is configured and someone is signed in — under their account
 * (`journalRemote.ts`, per-user RLS). The page says which. The browser journal
 * is never deleted or rewritten by the account: it is the fallback when signed
 * out and the source of the one-time import, which adds by id only.
 *
 * Two failure rules matter more than the storage itself:
 *  - **A journal that cannot be read is never overwritten.** If the stored
 *    value will not parse, the page goes read-only and the raw value is left
 *    in place, because the next save would otherwise replace someone's trade
 *    history with an empty list.
 *  - **An entry that fails the shape check is counted, not dropped silently.**
 *    It stays in storage (saves keep it) and the page says how many there are.
 */

export const STORAGE_KEY = 'quantflow.journal.v1'

export interface Loaded {
  entries: JournalEntry[]
  /** Stored values that failed the shape check. Kept in storage, not shown. */
  rejected: unknown[]
  /** Set when the stored value could not be read at all. Saving is then refused. */
  error: string | null
}

export function parseJournal(raw: string | null): Loaded {
  if (raw === null || raw === '') return { entries: [], rejected: [], error: null }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (e) {
    return { entries: [], rejected: [], error: `The stored journal could not be read (${(e as Error).message}). It has been left untouched, and saving is off so it is not overwritten.` }
  }
  if (!Array.isArray(data)) {
    return { entries: [], rejected: [], error: 'The stored journal is not a list of entries. It has been left untouched, and saving is off so it is not overwritten.' }
  }
  const entries: JournalEntry[] = []
  const rejected: unknown[] = []
  for (const v of data) (isEntry(v) ? entries : rejected).push(v as JournalEntry)
  return { entries, rejected, error: null }
}

/** Entries plus whatever failed the shape check, so a save never deletes either. */
export function serializeJournal(entries: readonly JournalEntry[], rejected: readonly unknown[]): string {
  return JSON.stringify([...entries, ...rejected])
}

/**
 * Merge an exported journal into this one. An id already present is skipped,
 * whatever it holds: an import never rewrites an existing entry.
 */
export function mergeImport(current: readonly JournalEntry[], raw: string):
  { entries: JournalEntry[]; added: number; skipped: number; rejected: number } | { error: string } {
  const p = parseJournal(raw)
  if (p.error) return { error: p.error.replace('stored journal', 'imported file').replace(/ It has been left.*$/, '') }
  const have = new Set(current.map((e) => e.id))
  const added = p.entries.filter((e) => !have.has(e.id))
  return { entries: [...current, ...added], added: added.length, skipped: p.entries.length - added.length, rejected: p.rejected.length }
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export type JournalMode = 'BROWSER' | 'ACCOUNT'

export interface JournalHandle {
  entries: JournalEntry[]
  rejected: number
  error: string | null
  ready: boolean
  /** Where the journal lives: this browser, or the signed-in account. Null while deciding. */
  mode: JournalMode | null
  /** Set when the account refused a save; the change was taken back. */
  syncError: string | null
  /** Entries in this browser's journal that the account does not hold (ACCOUNT mode only). */
  pendingImport: number
  /** Apply a change and persist it. Refused while the journal is unreadable. */
  update: (fn: (entries: JournalEntry[]) => JournalEntry[]) => string | null
  /** The one-time import: add this browser's entries the account lacks. Never rewrites one. */
  importBrowser: () => Promise<string>
}

function readBrowser(): Loaded {
  const s = storage()
  if (!s) return { entries: [], rejected: [], error: 'This browser does not allow local storage here, so the journal cannot be kept.' }
  try {
    return parseJournal(s.getItem(STORAGE_KEY))
  } catch (e) {
    return { entries: [], rejected: [], error: `Local storage refused the read (${(e as Error).message}).` }
  }
}

/** Puts back, for each id that did not reach the account, what was there before the change. */
export function revertIds(current: readonly JournalEntry[], prev: readonly JournalEntry[], ids: readonly string[]): JournalEntry[] {
  const before = new Map(prev.map((e) => [e.id, e]))
  const drop = new Set(ids)
  return current.flatMap((e) => (drop.has(e.id) ? (before.has(e.id) ? [before.get(e.id)!] : []) : [e]))
}

interface State {
  mode: JournalMode | null
  entries: JournalEntry[]
  rejected: unknown[]
  rejectedIds: string[]
  error: string | null
  ready: boolean
  syncError: string | null
  browser: JournalEntry[]
  table: JournalTable | null
}

const START: State = { mode: null, entries: [], rejected: [], rejectedIds: [], error: null, ready: false, syncError: null, browser: [], table: null }

export function useJournal(): JournalHandle {
  const [state, setState] = useState<State>(START)

  useEffect(() => {
    let alive = true
    const browserMode = () => {
      const b = readBrowser()
      if (alive) setState({ ...START, mode: 'BROWSER', entries: b.entries, rejected: b.rejected, error: b.error, ready: true })
    }
    // No Supabase project: the browser is the only place the journal can live.
    if (!isSupabaseConfigured) { browserMode(); return () => { alive = false } }
    void (async () => {
      let userId: string | null = null
      try {
        const { data } = await supabase.auth.getSession()
        userId = data.session?.user?.id ?? null
      } catch {
        userId = null
      }
      if (!userId) return browserMode()
      const table = supabaseJournalTable(supabase, userId)
      const browser = readBrowser().entries
      const r = await table.readAll().catch((e: unknown) => ({ rows: null, error: { message: (e as Error).message } }))
      if (!alive) return
      if (r.error || r.rows === null) {
        setState({ ...START, mode: 'ACCOUNT', table, browser, ready: true,
          error: `The account journal could not be read (${r.error?.message ?? 'no rows returned'}). Saving is off so nothing is overwritten.` })
        return
      }
      const l = rowsToLoaded(r.rows)
      setState({ ...START, mode: 'ACCOUNT', table, browser, entries: l.entries, rejectedIds: l.rejectedIds, ready: true })
    })()
    return () => { alive = false }
  }, [])

  const update = useCallback((fn: (entries: JournalEntry[]) => JournalEntry[]): string | null => {
    if (!state.ready) return 'The journal has not loaded yet.'
    if (state.error) return state.error
    const next = fn(state.entries)
    if (state.mode === 'ACCOUNT') {
      const table = state.table!
      const prev = state.entries
      const plan = planChange(prev, next, state.rejectedIds)
      if (!plan.ok) return plan.reason
      setState((cur) => ({ ...cur, entries: next, syncError: null }))
      void writePlan(table, plan).then((r) => {
        if (r.error) setState((cur) => ({ ...cur, entries: revertIds(cur.entries, prev, r.notWritten), syncError: `${r.error} The change was taken back.` }))
      })
      return null
    }
    const s = storage()
    if (!s) return 'Local storage is not available.'
    try {
      s.setItem(STORAGE_KEY, serializeJournal(next, state.rejected))
    } catch (e) {
      return `The browser refused to save (${(e as Error).message}). Nothing was changed.`
    }
    setState((cur) => ({ ...cur, entries: next }))
    return null
  }, [state])

  const pending = state.mode === 'ACCOUNT' && state.error === null ? browserOnly(state.browser, state.entries, state.rejectedIds) : []

  const importBrowser = useCallback(async (): Promise<string> => {
    if (state.mode !== 'ACCOUNT' || state.table === null) return 'There is no account journal to import into.'
    if (state.error) return state.error
    const toAdd = browserOnly(state.browser, state.entries, state.rejectedIds)
    if (toAdd.length === 0) return 'Nothing to import: the account already holds every entry in this browser.'
    const r = await importBrowserEntries(state.table, toAdd)
    if (r.error) return r.error
    const added = new Set(r.added)
    setState((cur) => ({ ...cur, entries: [...cur.entries, ...toAdd.filter((e) => added.has(e.id))] }))
    return `Imported ${r.added.length} entr${r.added.length === 1 ? 'y' : 'ies'} from this browser${r.skipped > 0 ? `; ${r.skipped} already in the account ${r.skipped === 1 ? 'was' : 'were'} left as ${r.skipped === 1 ? 'it was' : 'they were'}` : ''}. This browser’s copy is unchanged.`
  }, [state])

  return {
    entries: state.entries,
    rejected: state.mode === 'ACCOUNT' ? state.rejectedIds.length : state.rejected.length,
    error: state.error,
    ready: state.ready,
    mode: state.mode,
    syncError: state.syncError,
    pendingImport: pending.length,
    update,
    importBrowser,
  }
}
