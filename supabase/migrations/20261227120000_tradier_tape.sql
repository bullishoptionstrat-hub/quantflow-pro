-- The raw Tradier tape: every print that passed the adapter seam while the
-- Tradier validator read VALIDATED, kept in compressed batches.
--
-- One row per batch, not per print. A narrow per-print row costs ~150 bytes of
-- tuple plus index; at ~35k prints a day that is ~5 MB/day against a 500 MB
-- free tier that already holds the signal history. A batch row holds gzip'd
-- NDJSON (format `tape-ndjson-gzip/1`, see backend/src/persistence/tape.ts),
-- its SHA-256 and its print count, so the export can prove each batch is the
-- one that was written.
--
-- Write-once by trigger, default-deny RLS (the service role writes; nothing
-- else reads), search_path pinned. The usage view is security_invoker and its
-- grants are revoked from anon/authenticated, so it answers only the service
-- role. Re-runnable.

begin;

create table if not exists public.tradier_tape_batches (
  id              bigint generated always as identity primary key,
  trade_date      date        not null,
  first_trade_at  timestamptz not null,
  last_trade_at   timestamptz not null,
  print_count     integer     not null,
  raw_bytes       integer     not null,
  payload_bytes   integer     not null,
  sha256          text        not null,
  format          text        not null,
  source          text        not null,
  payload         bytea       not null,
  recorded_at     timestamptz not null default now(),

  constraint tradier_tape_count_positive check (print_count > 0),
  constraint tradier_tape_bytes_positive check (raw_bytes > 0 and payload_bytes > 0),
  constraint tradier_tape_payload_size check (octet_length(payload) = payload_bytes),
  constraint tradier_tape_time_order check (last_trade_at >= first_trade_at),
  constraint tradier_tape_sha256_shape check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint tradier_tape_format_known check (format = 'tape-ndjson-gzip/1'),
  constraint tradier_tape_source_tradier check (source = 'tradier')
);

create unique index if not exists tradier_tape_batches_sha256 on public.tradier_tape_batches (sha256);
create index if not exists tradier_tape_batches_date on public.tradier_tape_batches (trade_date, first_trade_at);

comment on table public.tradier_tape_batches is
  'Raw Tradier option prints (trade, quote with its stamp, contract identity, '
  'trade and receipt time) in gzip NDJSON batches. Write-once.';

create or replace function public.enforce_tape_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception
    'tradier_tape_batches is write-once: % on batch % rejected.',
    tg_op, old.id;
end;
$$;

drop trigger if exists trg_tape_immutability on public.tradier_tape_batches;
create trigger trg_tape_immutability
  before update or delete on public.tradier_tape_batches
  for each row execute function public.enforce_tape_immutability();

alter table public.tradier_tape_batches enable row level security;
alter table public.tradier_tape_batches force row level security;
revoke all on public.tradier_tape_batches from anon, authenticated;

create or replace view public.tradier_tape_usage
with (security_invoker = true) as
  select count(*)::bigint                          as batches,
         coalesce(sum(print_count), 0)::bigint     as prints,
         coalesce(sum(payload_bytes), 0)::bigint   as payload_bytes
  from public.tradier_tape_batches;

revoke all on public.tradier_tape_usage from anon, authenticated;

commit;
