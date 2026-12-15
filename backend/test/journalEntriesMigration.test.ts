/**
 * The account journal's table (`20261206150000_journal_entries.sql`): per-user
 * row-level security on auth.uid() for read, add and edit, for the
 * `authenticated` role only; no delete policy, because the journal never
 * removes an entry; and a row whose entry disagrees with its id is refused.
 * The behaviour was probed on a local PostgreSQL 16 with two users and anon
 * (see the PR); this file holds the SQL to the rules it was probed under.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SQL = readFileSync(join(__dirname, '..', '..', 'supabase', 'migrations', '20261206150000_journal_entries.sql'), 'utf8');
const policies = [...SQL.matchAll(/create policy "(\w+)" on public\.journal_entries\s+for (\w+) to (\w+)([^;]*);/g)]
  .map((m) => ({ name: m[1]!, cmd: m[2]!, role: m[3]!, body: m[4]! }));

test('row-level security is enabled and forced', () => {
  assert.match(SQL, /alter table public\.journal_entries enable row level security;/);
  assert.match(SQL, /alter table public\.journal_entries force row level security;/);
});

test('select, insert and update are each limited to the signed-in user’s own rows; nothing else is allowed', () => {
  assert.deepEqual(policies.map((p) => p.cmd).sort(), ['insert', 'select', 'update']);
  for (const p of policies) {
    assert.equal(p.role, 'authenticated', `${p.name} is for authenticated only`);
    if (p.cmd !== 'insert') assert.match(p.body, /using \(auth\.uid\(\) = user_id\)/, `${p.name} reads only own rows`);
    if (p.cmd !== 'select') assert.match(p.body, /with check \(auth\.uid\(\) = user_id\)/, `${p.name} writes only own rows`);
    assert.match(SQL, new RegExp(`drop policy if exists "${p.name}" on public\\.journal_entries;`), `${p.name} is re-runnable`);
  }
  assert.doesNotMatch(SQL, /for (delete|all)\b/, 'no delete policy: the journal never removes an entry');
});

test('one row per entry per user, and the entry must carry its own id', () => {
  assert.match(SQL, /primary key \(user_id, id\)/);
  assert.match(SQL, /references auth\.users\(id\) on delete cascade/);
  assert.match(SQL, /check \(entry ->> 'id' = id\)/);
  assert.match(SQL, /check \(jsonb_typeof\(entry\) = 'object'\)/);
});

test('the browser addresses exactly this table', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'frontend', 'lib', 'journalRemote.ts'), 'utf8');
  assert.match(src, /export const JOURNAL_TABLE = 'journal_entries'/);
  assert.match(SQL, /create table if not exists public\.journal_entries \(/);
});

test('an update cannot change what the journal freezes, and the guard pins its search_path', () => {
  const fn = SQL.match(/create or replace function public\.enforce_journal_entry_frozen\(\)([\s\S]*?)\$\$;/);
  assert.ok(fn, 'the frozen-fields function exists');
  const body = fn[1]!;
  assert.match(body, /set search_path = ''/);
  assert.doesNotMatch(body, /security definer/);
  for (const col of ['user_id', 'id', 'created_at']) {
    assert.match(body, new RegExp(`new\\.${col} is distinct from old\\.${col}`), `${col} is frozen`);
  }
  const frozen = [...body.matchAll(/\(new\.entry -> '(\w+)'\) is distinct from \(old\.entry -> '\1'\)/g)].map((m) => m[1]);
  // The browser refuses the same four before it sends anything (journalRemote.ts FROZEN_FIELDS).
  const src = readFileSync(join(__dirname, '..', '..', 'frontend', 'lib', 'journalRemote.ts'), 'utf8');
  const client = src.match(/export const FROZEN_FIELDS = \[([^\]]*)\]/);
  assert.ok(client);
  const clientFields = [...client[1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual(frozen.sort(), clientFields.sort());
  assert.deepEqual(frozen.sort(), ['account', 'savedAt', 'schema', 'ticket']);
  assert.match(SQL, /drop trigger if exists trg_journal_entries_frozen on public\.journal_entries;\s*create trigger trg_journal_entries_frozen\s+before update on public\.journal_entries\s+for each row execute function public\.enforce_journal_entry_frozen\(\);/);
});
