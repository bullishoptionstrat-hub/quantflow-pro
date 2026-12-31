# Production migration readiness (2026-10-28)

**Both changes below were applied to production (project `vitnwysywkmpuaoluqom`) on 2026-10-28 with the owner's approval.** Migration A was applied without its `drop trigger if exists` line, which is a no-op on a new table. Post-migration probes, run in a block that rolls back: a valid mark inserts; a duplicate, an update, a delete and a mark with no parent signal are each refused; an insert into `signal_history` omitting `synthetic` fails with 23502 (that probe also omitted other required columns, so the 23502 is not attributed to `synthetic` alone). `signal_entry_marks` holds 0 rows afterwards, RLS is enabled and forced, and the trigger function is pinned to `search_path=""`. Not yet confirmed: `entryMarkWriteFailures` staying at 0 on a running deployment.

## 1. `supabase/migrations/20261024100000_signal_entry_marks.sql` (applied 2026-10-28; production records it as version `20261028153423`)

**What happens without it.**
- Every `writeEntryMark` fails and is counted in `entryMarkWriteFailures`. Grading continues from the in-memory mark.
- Every `getEntryMark` during `recover()` throws and is counted in `entryMarkReadFailures`. Recovery then falls back to an outcome row's mark if one exists.
- A signal with no outcome row yet (that is, one restarted before M15) stays pending and is retried at the next boot. It is not graded from a fresh price.
- Net effect: a restart in the first 15 minutes after a decision still loses that entry mark, which is the loss this table exists to prevent.

**Verified on the disposable cluster:**
- The migration applies cleanly and re-runs cleanly.
- It refuses each of these:
  - a second mark for the same signal (primary key);
  - `UPDATE` and `DELETE` (write-once trigger);
  - a mark for a signal not in `signal_history` (foreign key);
  - a non-positive price (CHECK).
- A valid mark inserts.

**Preflight (read-only):**
- `select to_regclass('public.signal_entry_marks')` returns null.
- `signal_history` exists.

**Apply:** the file as-is. It is additive: one new table, its trigger, and RLS that denies by default.

**After applying:**
1. Re-run the same probes inside a transaction that rolls back.
2. Confirm that `history.grader.entryMarkWriteFailures` stops growing on `/api/health`.

**Rollback:**
- `drop table public.signal_entry_marks` is safe only before any mark has been written.
- After that, roll forward instead, because the marks are the evidence the table exists to keep.

## 2. `supabase/migrations/20261028152742_synthetic_no_default.sql` (applied 2026-10-28)

This was a proposal in `docs/proposals/` when the section below was written. Production
records it as `20261028152742_synthetic_no_default`; the file was moved into
`supabase/migrations/` under that version on 2026-11-06, after a read of
`supabase_migrations.schema_migrations` showed it applied while the repo still called it
unapplied. `supabase/gate-proofs.sql` relied on the default in all six of its
`signal_history` inserts; they now pass `synthetic` explicitly, and a new G1c2 proves the
omission is refused.

**Risk.** `signal_history.synthetic` is `not null default false`. Measured on the disposable cluster, an insert that omits the column stores `f`, which means a real signal. The only writer, `toRow`, now sends `synthetic: r.synthetic !== false`, so the code fails closed already. The default is what would mislabel rows for any future writer, including a manual SQL insert.

**Change.** `alter column synthetic drop default`. Measured on the disposable cluster:
- an insert that omits the column is refused (23502);
- an explicit `true` still inserts;
- re-running the change is harmless.

**Preflight:** `select count(*) from public.signal_history where synthetic is null` must return 0. It is guaranteed by `not null`, and the query checks it.

**Risks:**
- Any external writer that relied on the default starts failing loudly. None is known in this repo.
- The change takes a brief `ACCESS EXCLUSIVE` lock and rewrites no rows.

**Rollback:** `alter table public.signal_history alter column synthetic set default false;`

### 2a. Proposal B compatibility run (disposable PostgreSQL 16, 2026-10-28)

Run on a throwaway local cluster against a table with the same column
definition (`synthetic boolean not null default false`). This is not
production validation.

| Case | Before drop default | After drop default |
|---|---|---|
| Insert omitting `synthetic` | stored `false` | refused, 23502 |
| Explicit `null` | refused (NOT NULL) | refused |
| Explicit `true` / `false` | stored | stored |
| Bulk insert of 3 rows, one `null` | — | **whole statement refused**; the two valid rows are not stored |
| Bulk insert, all explicit | — | stored |
| Upsert omitting `synthetic` that **conflicts** with an existing row | — | **refused**: NOT NULL is checked on the proposed row before `ON CONFLICT` runs |
| Upsert with explicit value, conflicting | — | update applied |
| `ON CONFLICT DO NOTHING`, field omitted | — | refused |
| `UPDATE` of another column on an existing row | — | allowed |
| Rows stored before the change | unchanged | unchanged |
| Re-running the `alter` | — | no-op, no error |

Two consequences for the writer. A batch is all-or-nothing, so one row
missing the field loses the whole batch, not just that row. And an upsert
must carry the field even when it only updates. `supabaseStore.toRow` always
writes `synthetic` (`r.synthetic !== false`), so neither applies to the
current code. PostgREST fills a key missing from some objects in a bulk body
with NULL unless the request sends `Prefer: missing=default`; this was not
measured here.

### 2b. Proposal B and PostgREST (2026-10-28)

| Layer | Finding | Basis |
|---|---|---|
| What the client sends | One write path into `signal_history`: `supabaseStore.ts` `.insert(toRow(rec))`, a **single object** that always carries `synthetic: r.synthetic !== false`, a boolean. There is no bulk insert, upsert or update of this table in `src/` or `tools/`. | Source, this commit |
| postgrest-js 2.110.8 (installed) | For an **array** body it builds `?columns=` from the union of every row's keys. With the default `defaultToNull: true`, a row missing a key is sent without it under that column list. `defaultToNull: false` adds `Prefer: missing=default`. | Installed `dist/index.cjs` |
| What PostgREST does with a missing key under `?columns=` | Expected NULL, or the column default under `missing=default`. **UNKNOWN**: docs.postgrest.org is blocked by this session's network policy, and no PostgREST binary is available here. | Not established |
| What PostgreSQL enforces | NOT NULL with no default refuses the row. One bad row refuses the whole statement. | Disposable PG16, §2a |

Compatibility: with the current writer the change is safe, because it never omits the field and never writes in bulk. A future bulk writer would need `synthetic` on every row. Under Proposal B, `missing=default` would no longer supply `false`; it would fall back to NULL and be refused. That is the intended failure.

Still unverified: PostgREST's own handling of the cases above, and Supabase's gateway in front of it.

## 3. `supabase/migrations/20261206150000_journal_entries.sql` (applied 2026-12-26; production records it as version `20261226014439`)

Merged in #171 and not applied until now. Reviewed before applying, against three questions:

- **Additive.** It creates one new table (`public.journal_entries`), one function (`enforce_journal_entry_frozen`) and two triggers on that table. It alters no existing table, drops no existing object and touches no existing row. `handle_updated_at` already existed in production (checked before applying).
- **RLS default-deny.** RLS is enabled **and forced**. The three policies are `to authenticated` with `auth.uid() = user_id`. There is no policy for `anon` and no delete policy, so anon reads nothing and no API caller can delete a row. The service role bypasses RLS by design, as for every other table here.
- **No data loss.** The table was absent before (`to_regclass` returned null), so there was nothing to lose. The app never deletes a journal row, and the browser's localStorage journal is not touched by the import.

The function pins `search_path = ''` (verified in `pg_proc.proconfig` after applying). The file's `begin;`/`commit;` were removed for `apply_migration`, which runs the statements in its own transaction; nothing else changed.

**Rolled-back probe after applying** (one `DO` block that ends in `raise exception`, so every write was undone), using the project's two existing auth users:

| Check | Result |
|---|---|
| User A inserts and reads own row | `own_read=1` |
| User A inserts a row owned by user B | refused |
| User A edits a frozen field (`ticket`) | refused by the trigger |
| User A edits an editable field (`review`) | 1 row updated |
| User A deletes own row | 0 rows (no delete policy) |
| User B reads user A's row | 0 rows |
| `anon` reads | 0 rows |

After the probe: `journal_entries` holds 0 rows and `relforcerowsecurity` is true. `test-pg/journalEntries.pg.test.ts` still has not run, because no PostgREST binary is available in this container; the probe above covers the same policies directly in SQL.

## 4. `supabase/migrations/20261227120000_tradier_tape.sql` (applied 2026-12-27; production records it as version `20261227185929`)

Creates `tradier_tape_batches` (the raw Tradier tape, one gzip-NDJSON batch per
row), its write-once trigger (`enforce_tape_immutability`, `search_path = ''`),
forced default-deny RLS with grants revoked from `anon` and `authenticated`, and
the `tradier_tape_usage` view (`security_invoker = true`, grants revoked) that
the recorder reads at start to enforce `TAPE_MAX_BYTES`. Additive: nothing
existing is altered.

**Applied through the Supabase MCP `apply_migration` tool** (the file's
`begin;`/`commit;` dropped, since the tool runs the statements itself).

**Verified with a rolled-back probe** (one `do` block that raises at the end, so
every insert was undone):

| probe | result |
|---|---|
| well-formed batch insert (bytea sent as `\x`-hex text, as PostgREST does) | accepted |
| `tradier_tape_usage.batches` after it | 1 |
| update of a batch | refused (write-once) |
| delete of a batch | refused (write-once) |
| second batch with the same `sha256` | refused (unique) |
| `payload_bytes` ≠ `octet_length(payload)` | refused |
| `source` other than `tradier` | refused |
| `last_trade_at` before `first_trade_at` | refused |
| `print_count = 0` | refused |
| `anon` SELECT/INSERT on the table, `authenticated` SELECT on the view | false / false / false |
| RLS enabled / forced | true / true |
| trigger function config | `search_path=""` |
| view options | `security_invoker=true` |

After the probe the table and the view report 0 batches, and `signal_history`
is unchanged (68,984 rows). The security advisor's only new finding is the
expected `rls_enabled_no_policy` INFO on `tradier_tape_batches`. This is
default-deny: the service role is the only writer and reader.

**Not verified here:** an insert through PostgREST itself (no PostgREST binary in
this container; `test:pg` does not cover this table yet), and a real Tradier
print, because no production session has reached `VALIDATED`.

**Update 2026-12-31:** the table now holds real prints. On 2026-12-31 it held
146 batches, all for trade date 2026-12-30: 267,432 prints, 5,368,210 compressed
bytes (about 20 per print), with trades from 15:28 to 16:56 ET. §5's view reports
exactly these sums.

## 5. `supabase/migrations/20261231120000_tradier_tape_days.sql` (applied 2026-12-31; production records it as version `20261231072822`)

The change adds one view, `tradier_tape_days`. It groups `tradier_tape_batches` by `trade_date` and gives the count, the sums of `print_count`, `payload_bytes` and `raw_bytes`, and the min and max trade times. It is declared `security_invoker`, and `anon` and `authenticated` grants are revoked, as for `tradier_tape_usage`. It reads no payload and alters nothing that already exists.

A probe ran first, in a block that raised at the end, so everything rolled back. It created the view, revoked the grants and read the view as the service role. The view returned one row: 2026-12-30, 146 batches, 267,432 prints, 5,368,210 payload bytes. With `set local role anon` and with `set local role authenticated`, reading the view failed with `insufficient_privilege`.

After the migration was applied, the view returned the same row. `has_table_privilege` reports false for both `anon` and `authenticated` with SELECT, and the batch count is unchanged at 146.
