-- The trade journal, per account (frontend/lib/journalRemote.ts).
--
-- Until now the journal lived only in one browser's localStorage. This table
-- keeps each signed-in user's entries under their own account, behind
-- row-level security keyed on auth.uid(): a user reads, adds and edits their
-- own rows and nobody else's. The entry is stored whole, as the browser's
-- shape-checked JSON, so a row the app cannot read is kept and counted rather
-- than dropped or rewritten.
--
-- There is no delete policy. The journal never removes an entry, and an import
-- from the browser adds by id and never rewrites one that exists.
-- Re-runnable: every object is created only if absent or replaced in place.

begin;

create table if not exists public.journal_entries (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  entry       jsonb not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  primary key (user_id, id),
  constraint journal_entries_id_named check (length(trim(id)) > 0 and length(id) <= 200),
  constraint journal_entries_entry_object check (jsonb_typeof(entry) = 'object'),
  constraint journal_entries_entry_id_matches check (entry ->> 'id' = id)
);

comment on table public.journal_entries is
  'Trade journal entries, one row per entry per user, under per-user RLS on auth.uid(). Never deleted by the app.';

drop trigger if exists trg_journal_entries_updated_at on public.journal_entries;
create trigger trg_journal_entries_updated_at
  before update on public.journal_entries
  for each row execute function public.handle_updated_at();

-- The parts of an entry the journal freezes when it is saved. The ticket is the
-- plan, and frozen so it cannot be edited after the fact to agree with the
-- outcome; id, schema, savedAt and the PAPER tag say what the entry is and
-- which statistics count it. RLS limits an edit to the user's own row; this
-- limits what the edit may change. The fill, exits, fees, stop, status, tags
-- and review stay editable, as they are in the browser journal.
create or replace function public.enforce_journal_entry_frozen()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.user_id is distinct from old.user_id
     or new.id is distinct from old.id
     or new.created_at is distinct from old.created_at then
    raise exception 'journal_entries: an entry''s owner, id and creation time are frozen';
  end if;
  if (new.entry -> 'ticket') is distinct from (old.entry -> 'ticket')
     or (new.entry -> 'schema') is distinct from (old.entry -> 'schema')
     or (new.entry -> 'savedAt') is distinct from (old.entry -> 'savedAt')
     or (new.entry -> 'account') is distinct from (old.entry -> 'account') then
    raise exception 'journal_entries: an entry''s ticket, schema, savedAt and account are frozen when it is saved';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_journal_entries_frozen on public.journal_entries;
create trigger trg_journal_entries_frozen
  before update on public.journal_entries
  for each row execute function public.enforce_journal_entry_frozen();

alter table public.journal_entries enable row level security;
alter table public.journal_entries force row level security;

drop policy if exists "journal_entries_select_own" on public.journal_entries;
create policy "journal_entries_select_own" on public.journal_entries
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "journal_entries_insert_own" on public.journal_entries;
create policy "journal_entries_insert_own" on public.journal_entries
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists "journal_entries_update_own" on public.journal_entries;
create policy "journal_entries_update_own" on public.journal_entries
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

commit;
