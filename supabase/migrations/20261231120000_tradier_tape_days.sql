-- The raw Tradier tape, summarised per ET trade date, for the /tape page.
--
-- Additive: one view over `tradier_tape_batches`; nothing existing is altered.
-- `security_invoker` so the caller's rights apply (the table is forced
-- default-deny RLS; only the service role reads it), and the same grants are
-- revoked as on `tradier_tape_usage`. Payloads are never read: these are sums
-- of the per-batch metadata columns the recorder wrote.
begin;

create or replace view public.tradier_tape_days
with (security_invoker = true) as
  select trade_date,
         count(*)::bigint            as batches,
         sum(print_count)::bigint    as prints,
         sum(payload_bytes)::bigint  as payload_bytes,
         sum(raw_bytes)::bigint      as raw_bytes,
         min(first_trade_at)         as first_trade_at,
         max(last_trade_at)          as last_trade_at
  from public.tradier_tape_batches
  group by trade_date;

revoke all on public.tradier_tape_days from anon, authenticated;

commit;
