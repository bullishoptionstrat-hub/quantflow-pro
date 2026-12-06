-- The Level Ledger (research/hypotheses/L-001-level-ledger.md).
--
-- A level is recorded when it is published, before anything after it is seen,
-- and graded later from closed bars. Only derived data is stored: the level,
-- the label, the touch and break instants, the window and its coverage. Raw
-- bars are never persisted here.
--
-- Both tables are write-once by trigger and default-deny under RLS: the
-- service role is the only path, as for every research table in this schema.
-- Re-runnable: every object is created only if absent or replaced in place.

begin;

create table if not exists public.level_events (
  id              text primary key,
  symbol          text not null,
  level_type      text not null,
  price           numeric not null,
  side            text not null,
  ref_price       numeric not null,
  tick_size       numeric not null,
  known_at        timestamptz not null,
  window_minutes  integer not null,
  method_version  text not null,
  source          text not null,
  rights_class    text not null,
  recorded_at     timestamptz not null default now(),

  constraint level_events_id_is_hash check (id ~ '^[0-9a-f]{64}$'),
  constraint level_events_type_known check (level_type in
    ('CALL_WALL', 'PUT_WALL', 'CALL_WALL_0DTE', 'PUT_WALL_0DTE', 'PDH', 'PDL', 'SWEEP_RECLAIM', 'SMT')),
  constraint level_events_side_known check (side in ('RESISTANCE', 'SUPPORT')),
  constraint level_events_prices_positive check (price > 0 and ref_price > 0 and tick_size > 0),
  constraint level_events_side_matches check (
    (side = 'RESISTANCE' and price > ref_price) or (side = 'SUPPORT' and price < ref_price)),
  constraint level_events_window_positive check (window_minutes > 0),
  constraint level_events_source_named check (length(trim(source)) > 0),
  constraint level_events_rights_kept check (rights_class in ('PERMITTED', 'UNVERIFIED'))
);

create index if not exists level_events_known_at_idx on public.level_events (known_at, id);

create table if not exists public.level_outcomes (
  event_id         text primary key references public.level_events(id) on delete restrict,
  label            text not null,
  touch_at         timestamptz,
  break_at         timestamptz,
  window_start     timestamptz not null,
  window_end       timestamptz not null,
  bars_expected    integer not null,
  bars_seen        integer not null,
  missing_minutes  integer not null,
  reason           text,
  bar_source       text not null,
  method_version   text not null,
  graded_at        timestamptz not null,
  recorded_at      timestamptz not null default now(),

  constraint level_outcomes_label_known check (label in ('HELD', 'BROKE', 'UNTESTED', 'GAP')),
  constraint level_outcomes_broke_has_break check ((label = 'BROKE') = (break_at is not null)),
  constraint level_outcomes_held_touched check (label <> 'HELD' or touch_at is not null),
  constraint level_outcomes_untested_untouched check (label <> 'UNTESTED' or touch_at is null),
  constraint level_outcomes_gap_has_reason check (label <> 'GAP' or length(trim(coalesce(reason, ''))) > 0),
  constraint level_outcomes_window_ordered check (window_end > window_start),
  constraint level_outcomes_coverage_adds_up check (
    bars_expected >= 0 and bars_seen >= 0 and missing_minutes >= 0 and bars_seen + missing_minutes = bars_expected),
  constraint level_outcomes_bar_source_named check (length(trim(bar_source)) > 0)
);

comment on table public.level_events is
  'Levels as published, before anything after them was seen (L-001). Write-once.';
comment on table public.level_outcomes is
  'One grade per level, from closed bars after its knownAt (L-001). Derived data only. Write-once.';

create or replace function public.enforce_level_ledger_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is write-once: % rejected.', tg_table_name, tg_op;
end;
$$;

drop trigger if exists trg_level_events_immutability on public.level_events;
create trigger trg_level_events_immutability
  before update or delete on public.level_events
  for each row execute function public.enforce_level_ledger_immutability();

drop trigger if exists trg_level_outcomes_immutability on public.level_outcomes;
create trigger trg_level_outcomes_immutability
  before update or delete on public.level_outcomes
  for each row execute function public.enforce_level_ledger_immutability();

alter table public.level_events enable row level security;
alter table public.level_events force row level security;
alter table public.level_outcomes enable row level security;
alter table public.level_outcomes force row level security;

commit;
