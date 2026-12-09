/**
 * The account journal against a real PostgreSQL + PostgREST: each signed-in
 * user reads, adds and edits only their own entries; nobody deletes one; anon
 * sees nothing; and the browser's insert-ignoring-duplicates reports only the
 * rows it wrote, so an existing entry is never rewritten by an import.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { startStack, type Stack } from '../tools/pgstack/stack';

const U1 = '11111111-1111-1111-1111-111111111111';
const U2 = '22222222-2222-2222-2222-222222222222';
let stack: Stack;
let u1: SupabaseClient, u2: SupabaseClient, anon: SupabaseClient;
const opts = (token?: string) => ({
  auth: { persistSession: false, autoRefreshToken: false },
  ...(token ? { global: { headers: { Authorization: `Bearer ${token}` } } } : {}),
});

before(async () => {
  stack = await startStack();
  stack.psql(`insert into auth.users (id) values ('${U1}'), ('${U2}') on conflict do nothing;`);
  u1 = createClient(stack.url, stack.anonKey, opts(stack.userKey(U1)));
  u2 = createClient(stack.url, stack.anonKey, opts(stack.userKey(U2)));
  anon = createClient(stack.url, stack.anonKey, opts());
});
after(async () => { await stack?.stop(); });
beforeEach(() => { stack.psql('truncate public.journal_entries;'); });

const row = (user: string, id: string, extra: Record<string, unknown> = {}) => ({ user_id: user, id, entry: { id, ...extra } });

test('each user reads only their own entries; anon reads none', async () => {
  assert.equal((await u1.from('journal_entries').insert(row(U1, 'a'))).error, null);
  assert.equal((await u2.from('journal_entries').insert(row(U2, 'b'))).error, null);
  assert.deepEqual((await u1.from('journal_entries').select('id')).data, [{ id: 'a' }]);
  assert.deepEqual((await u2.from('journal_entries').select('id')).data, [{ id: 'b' }]);
  assert.deepEqual((await anon.from('journal_entries').select('id')).data ?? [], []);
});

test('nobody writes another user’s row, and nobody deletes one', async () => {
  assert.ok((await u2.from('journal_entries').insert(row(U1, 'x'))).error, 'u2 cannot insert as u1');
  await u1.from('journal_entries').insert(row(U1, 'a', { v: 1 }));
  await u2.from('journal_entries').update({ entry: { id: 'a', v: 9 } }).eq('id', 'a');
  await u1.from('journal_entries').delete().eq('id', 'a');
  assert.equal(stack.psql("select entry->>'v' from public.journal_entries where id = 'a'").trim(), '1');
});

test('insert-ignoring-duplicates writes only absent ids and says which', async () => {
  await u1.from('journal_entries').insert(row(U1, 'a', { v: 'account' }));
  const r = await u1.from('journal_entries')
    .upsert([row(U1, 'a', { v: 'browser' }), row(U1, 'b')], { onConflict: 'user_id,id', ignoreDuplicates: true }).select('id');
  assert.equal(r.error, null);
  assert.deepEqual(r.data, [{ id: 'b' }]);
  assert.equal(stack.psql("select entry->>'v' from public.journal_entries where id = 'a'").trim(), 'account');
});

test('an entry whose id disagrees with its row is refused', async () => {
  const r = await u1.from('journal_entries').insert({ user_id: U1, id: 'a', entry: { id: 'b' } });
  assert.ok(r.error);
});

test('an edit keeps the frozen ticket, schema, savedAt and account; the rest stays editable', async () => {
  const base = { schema: 'quantflow.journal/v1', savedAt: 't0', ticket: { stop: 1 }, status: 'PLANNED' };
  await u1.from('journal_entries').insert(row(U1, 'a', base));
  assert.equal((await u1.from('journal_entries').update({ entry: { id: 'a', ...base, status: 'CLOSED' } }).eq('id', 'a')).error, null);
  for (const change of [{ ticket: { stop: 2 } }, { savedAt: 't1' }, { schema: 'x' }, { account: 'PAPER' }]) {
    const r = await u1.from('journal_entries').update({ entry: { id: 'a', ...base, status: 'CLOSED', ...change } }).eq('id', 'a');
    assert.ok(r.error, `refused: ${JSON.stringify(change)}`);
  }
  assert.equal(stack.psql("select entry->>'status' || ':' || (entry->'ticket'->>'stop') from public.journal_entries where id = 'a'").trim(), 'CLOSED:1');
});
