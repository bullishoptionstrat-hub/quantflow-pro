# QuantFlow Pro — state of play and the plan from here

Written 2026-09-13. Everything asserted here was checked against the running
tree or a cited page read on that date. Where something could not be verified,
it says so — the same rule `CLAUDE.md` applies to the code applies to this file.

---

## Part 1 — Where we actually are

### What is green

| Check | Result |
|---|---|
| `backend` — `npm test` | **647 / 647 pass** (~117s) |
| `frontend` — vitest | **152 / 152 pass** (16 files) |
| `quantflow-modules/flow-engine` | **30 / 30 pass** |
| `tsc --noEmit`, both packages | clean |
| `frontend` — `npm run build` | clean, `/backtest` prerendered |
| Working tree | clean |

*Re-measured 2026-09-21 by running each suite, not read off the ledger.* The
two "per ledger" rows above were stale in both directions: the module suite had
never been run during the audit that cited it, and the frontend count predated
two merged PRs. A number copied from a ledger is a claim, and this file's own
rule is that a claim gets checked — so these were.

The engineering is in good shape. Sixty-four merged pull requests, as of
2026-09-21, have gone into one question — *is this number true?* — and the
answer machinery is real:
`decisionAt` discipline, `dominantLegOf()`, the n=30 publication floor, the
rights registry, the zero-fill ledger, `committedSecrets.test.ts`.

### What the forensic audit found (2026-09-19, PR #66)

Phase 0 of the audit mandate reproduced **seven defects** in the research path.
They belong on this page, not only in `docs/FORENSIC_AUDIT.md`, because of what
they do to the plan: the sections below say the clock starts the moment the
credentials land, and **three of these seven would have kept it at zero after
that**. Every one was established by running code, in this tree or against the
live Supabase project.

| # | Defect | Why the plan cares |
|---|---|---|
| 1 | A restart lost every pending outcome — nothing repopulated the grader's in-memory set at startup | Render's free tier sleeps at 15 min and M15 is the shortest horizon, so this is close to *every* checkpoint ever scheduled. Item 0.5 was about the sleeping; this is the part where the waking loses the work |
| 2 | One aggregate record became several "observed" executions | The split manufactured the exact multi-venue evidence the `SWEEP` label is built on. Inert only because no real source produced such a record — a live trap on the primary data path |
| 3 | Multi-leg signals graded from the wrong leg | `register()` read `legs[0]`, whichever printed first. A strangle now grades UNGRADED: two long wings is a position on movement, not direction |
| 4 | A long graded history hid every signal a restart had to resume | Defect 1's own failure mode, one layer down, introduced by defect 1's fix. Recovery would resume nothing on a *healthy* deployment and report `examined: 0` |
| 5 | An expiry date resolved against a fixed UTC hour, not the market's clock | Immaterial and said to be: 33 of 20,572 sampled instants, ≤3 points of 100. Fixed because the comment claiming "~4pm ET" was false five months a year |
| 6 | The live database was missing two columns every outcome write sends | `20260917200000_mark_as_of.sql` was on disk, correct, reviewed — and never applied. **Every** outcome write to that project would have failed with 42703 |
| 7 | A failed outcome write discarded the checkpoint, silently | The `remaining.delete()` ran outside the try/catch. 6 and 7 compound: 6 makes every write fail, 7 makes that byte-for-byte identical to an idle grader |

**1, 6 and 7 are the ones that decide Phase 2.** Before them, "wait, visibly,
for n=30" was not a waiting problem — a deployment with perfect credentials
would have collected nothing and reported the same zeros as one with none.

**A claim on this page was wrong and is retracted here.** The paragraph above
lists `dominantLegOf()` among the answer machinery that is "real". It is real,
and it is in the flow-engine module that **nothing in `src/` imports** — the
fix for defect 3 landed in the deprecated path while production kept the bug.
CLAUDE.md recorded that defect as already fixed for the same reason. This is
the repository's recurring failure shape, not a one-off: correct code that
nothing calls reads exactly like a working guarantee.

**What the audit did not close, stated plainly.** `supabaseStore`'s read paths
(`listUngraded`, `trackRecord`, `listOutcomes`) are still covered by
PostgREST-shaped fixtures rather than by a database — and defect 4 is the story
of a fixture standing in for one. Closing it needs a `service_role` key, which
is the same credential item 1.1c waits on; the anon key cannot substitute,
because all four tables are `force row level security` with no policies and
would return zero rows, making every assertion vacuously true. Tracked as
**1.1d** below.

### What is red, and it is the only thing that matters

**The terminal has never seen a real options trade, and has never graded a real
outcome.** `/api/track-record` reports `total: 78, synthetic: 78, real: 0`.
That is not a display bug. It is the literal state of the system.

`npm run collection:doctor` says **verdict: no, 2 of 6 conditions block
collection**:

- **BLOCKED — Durable storage.** `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` unset.
  History is in memory and dies on restart. *Still true on 2026-09-21, and the
  reason has changed*: the database is now fully built and waiting on one
  credential — see 0.2 — rather than a project whose tables live only in a
  migration file. Same verdict, materially different distance from it.
- **BLOCKED — Underlying marks for grading.** `TWELVE_DATA_API_KEY` unset, and
  `getSpotPrice` (`connectors/twelveData.ts:102`) reads *only* the Twelve Data
  cache. Every outcome returns `UNGRADED — no usable entry mark`.
- warn — Twelve Data is `UNVERIFIED` for PERSIST (§16.1 retention cap).
- warn — Render free tier sleeps at 15 min, which is exactly the M15 horizon.

### Finding A (new) — the doctor's one `[ok]` is not ok

The doctor reports:

> `[ ok ] A source permitted to persist — polygon — permitted for PERSIST in
> PRIVATE_RESEARCH and credentialed.`

Probed directly on 2026-09-13 with the key in `backend/.env`:

| Endpoint | Status |
|---|---|
| `GET /v3/trades/options?limit=1` | **403** `NOT_AUTHORIZED` — "You are not entitled to this data" |
| `GET /v3/snapshot/options/AAPL` | **403** |
| `GET /v2/last/trade/AAPL` (equity) | **403** `NOT_AUTHORIZED` |
| `GET /v2/aggs/ticker/AAPL/prev` | 200 |

The key is a free/basic Polygon (now **Massive**) plan. It is entitled to
end-of-day equity aggregates and **nothing the ingestion pipeline asks for**.
`src/ingestion/index.ts:1028` polls `/v3/trades/options` — that call has been
returning 403 every cycle.

Two pieces of corroboration, so this rests on what was run rather than on
inference. First, `backend/.env` holds exactly five variables — `DEMO_MODE`,
`EVENT_REGISTRY_API_KEY`, `FINNHUB_API_KEY`, `FRED_API_KEY`,
`POLYGON_API_KEY`. **`TRADIER_TOKEN` is absent**, so the other entitled
options path is not merely unentitled, it is unconfigured. Second, the doctor
reached the same conclusion independently: Tradier is `PERMITTED` for PERSIST
in `PRIVATE_RESEARCH` (`rights.ts:132-133`) and would have been named on that
`[ok]` line had it been credentialed. It named only polygon.

So the single source the doctor calls "permitted for PERSIST **and
credentialed**" is entitled to zero options trades. **`credentialed` is not
`entitled`,** and the doctor only checks the former: `CONNECTOR_CREDENTIALS`
asks "is the variable set?", never "does the vendor honour it?".

This is the third generation of the same bug this repo keeps finding:

1. a dead Stooq page presenting itself as data (ledger line 81),
2. `.env` loaded after the import graph, reporting a dead source `connected`
   (line 82), then the same bug again inside the doctor itself (line 140),
3. and now — a source that is configured, reachable, *and refused*, reported as
   the one thing that is working.

It is the worst of the three, because it is the `[ok]` line in the program you
open precisely when you are confused about what is live.

### Finding B (new) — what is actually connected, measured

Read from a **running backend's** `/api/health` on 2026-09-13, not from `curl`
(see the correction at the end — it matters):

| State | Sources |
|---|---|
| `connected` | `cboe`, `cboe_options`, `coingecko`, `eventregistry`, `finnhub`, `fred`, `occ`, `simulation` |
| `disabled` (no credentials) | `tradier`, `twelvedata`, `marketdata`, `schwab`, `tastytrade`, `flashalpha`, `fmp`, `newsapi`, `reddit` |
| `error` | `polygon` — the 403 above |
| `refused` (data rights, not a fault) | `yahoo` — `PROHIBITED` for DISPLAY in `PRIVATE_RESEARCH` |

`RECORDABLE_SOURCES` — the five the doctor will consider for PERSIST — is
`tradier`, `polygon`, `marketdata`, `schwab`, `tastytrade`. Four are
`disabled`, one is `error`. The recorder agrees: **recorded 67, synthetic 67,
graded 0.**

**The only options data reaching the engine is a chain snapshot.**
`cboe_options` is `connected` and working — but ledger line 135 defines
`synthetic` as "simulated, replayed, **or chain-derived**", so it is excluded
from the record by design. You have a working options *chain* and no options
*flow* at all.

**Correction worth keeping.** An external `curl` sweep got two of these
backwards. Event Registry failed to connect from `curl` and looked dead — the
connector pulled **37 headlines** on boot. Yahoo answered `429` and looked
rate-limited — the connector never sends a request at all, because the rights
gate refuses it first. *An external probe measures an endpoint; only the
process measures a connector.* Which is Finding A arriving from the opposite
direction.

### Finding C — the oldest item, still open, still outside the repo

Ledger line 139. `git log --diff-filter=A` confirms **8 archives across 5
commits**, earliest **2026-06-12**, latest **2026-08-27**, all pushed to a
public remote. They are untracked now and `committedSecrets.test.ts` stops the
next one. It does nothing about the last: removing a file from the tip does not
remove it from history.

**Rotation is an act at each vendor that no test here can perform or verify.**
One of the exposed keys bills per call. This is the only item on this page with
real money attached, and it is the only one that cannot be closed by writing
code.

### The honest one-line summary

> QuantFlow Pro is a rigorously honest options-flow terminal that has never
> received any options flow. It is a simulator with an exceptionally good
> conscience.

That is not a failure — the conscience is the hard part and it is done. But it
means **every feature idea below is worth zero until the pipe is open.**

---

## Part 2 — What "100× better" has to mean

Not more panels. You already have twelve routes. Adding a thirteenth to a
system with no data multiplies zero.

The 100× is three step-changes, strictly ordered, each worthless without the
one before it:

1. **Real data in.** An entitled options feed. Today: none.
2. **Real record out.** Persistence + a legal mark source + a process that
   outlives its own 15-minute checkpoint. Today: none of the three.
3. **Real edge found.** Replay and backtest over *your own* accumulated
   history — the thing that turns a feed into an asset.

Everything the competitors have that you don't is downstream of 1 and 2. And
one thing they *can't* have, you already built: a grader that refuses to
publish a flattering number. That is your actual differentiator, and it is
currently pointed at an empty table.

**The scheduling fact that decides the whole plan:** n=30 graded outcomes is
*calendar* time, not work time. Two weeks of feature-building before the
collector runs is two weeks of history you will never get back. So Phase 0 is
"start the clock," and it happens first.

---

## Part 3 — What the field looks like (researched 2026-09-13)

Read against live vendor and review pages on the date shown. Prices and
features move; anything I could not confirm is marked.

### The platforms

| Platform | What it is actually good at | Price (as read) |
|---|---|---|
| **Unusual Whales** | Breadth. Real-time flow from every US exchange, dark pool across 50+ venues, GEX **+ DEX + vanna + charm**, a dedicated 0DTE feed, sector heatmaps, congressional disclosures, historical flow download | not confirmed |
| **SpotGamma** | Interpretation, not data. Dealer-positioning levels plus written commentary — the commentary *is* the product | ~$89/mo indices-only |
| **MenthorQ** | The same levels, delivered *onto a TradingView chart*; futures/overnight focus (ES, NQ, CPI/FOMC sessions) | not confirmed |
| **Tradytics** | **Backtested setups** — "large call sweeps within 15 min of a key level, here is how that performed across hundreds of past instances" | $69/mo Pro (AI flow, GEX/DEX) |
| **InsiderFinance** | AI flow *scoring* + heatmaps across strike / expiry / sector | not confirmed |
| **Market Chameleon** | Earnings & volatility depth — IV rank/percentile, skew, term structure, unusual volume, vol-risk-premium backtests | not confirmed |
| **OptionStrat** | The P/L visualiser and multi-leg builder, plus position tracking | not confirmed |

One number worth holding loosely: reviews claim AI flow classifiers reach
**70–75% accuracy separating directional bets from hedges**, on the premise
that sweeps are 15–20% of daily options volume. Treat that as marketing until
measured — and note that *measuring it* is precisely what your grader exists
to do. **A published, honestly-floored hit rate is a thing none of these
vendors offer.**

### The eight capability axes, scored against your tree

| # | Capability | You have | Cost to close |
|---|---|---|---|
| 1 | GEX / DEX / vanna / charm per strike | GEX route only | **cheap** — same chain, more greeks |
| 2 | 0DTE-specific flow lens | nothing | **cheap** — an expiry filter over existing flow |
| 3 | Multi-leg structure recognition | leg grouping + `dominantLegOf()` | **cheap** — you are one classifier from it |
| 4 | Historical replay + scanner backtest | `polygon-replay.ts` adapter, grader | **medium**, and it is the crown jewel |
| 5 | Flow scoring with *published* hit rates | the whole grader | **already ahead** — just needs data |
| 6 | IV surface / term structure / earnings vol | nothing | medium — needs greeks in the chain |
| 7 | Saved scanner presets | client-side filters only | cheap |
| 8 | Adjacent datasets (dark pool, congress, insider) | dark-pool route | expensive — new vendors, new rights entries |

**#1, #2, #3, #5 and #7 are all reachable from data you can already get.**
That is the shape of the plan.

### Data vendors, as read on 2026-09-13

| Vendor | Relevant tier | Verdict for this project |
|---|---|---|
| **Tradier Brokerage** | API free to every account holder; **real-time US stock + options quotes and streaming included with a funded account**; no real-time for non-accountholders | **The unlock.** Already wired (`TRADIER_TOKEN`, `wss://ws.tradier.com`), already `PERMITTED` for DISPLAY *and* PERSIST in `PRIVATE_RESEARCH`, already has a token-verdict probe that distinguishes prod / sandbox / rejected |
| Massive (ex-Polygon) | Basic free (EOD); Starter $29 (15-min delayed); Developer $79 (delayed + trades); **Advanced $199 (real-time, trades + quotes)** | Your key is Basic. Options trades start at $79/mo delayed |
| Twelve Data | **Basic free — 8 credits/min, 800/day**; Grow $29; Pro $99 | Free tier is *enough* for grader marks on a small watchlist. Note Basic is "internal non-display usage" and §16.1 caps retention |
| Databento | OPRA Standard $199/mo (7y OHLCV + 12mo L0/L1); real-time from $1,399/mo annual | Historical tier is plausible for backtesting; real-time is out of scope |
| CBOE DataShop / All Access | intraday files 15-min delayed; OPRA fields need professional-subscriber designation | Already consuming the free delayed JSON |

**The decisive line:** a funded Tradier account converts a $199/mo problem into
a $0/mo one, on the only source in your registry that is `PERMITTED` for
PERSIST. Nothing else on this table competes with that.

---

### 2026-09-27 — event truth before data (the next-phase directive)

The audit of 2026-09-27 reordered the plan: before any real options data is
bought, the system must be able to represent what the tape actually did. Done in
PR #71: Event Model V2 (`docs/EVENT_MODEL_V2.md`), the OPRA code table with a
standing per row (`docs/OPRA_EVENT_SEMANTICS.md`), four session authorities in
place of one "market open" (`docs/SESSION_AUTHORITY_MODEL.md`), an effective-dated
contract lifecycle registry (`docs/CONTRACT_LIFECYCLE_MODEL.md`), a
provider-neutral historical source contract with the §17 small-sample gate,
rights manifests per research dataset, H-001-v2 frozen with dated windows, and
the exposure and search ledgers.

**Exit gate (§27) — not passed, and the failures are external:**

| item | state |
|---|---|
| current branch independently verified | yes — re-run at every commit |
| Event Model V2; cancellation; late/out-of-sequence; append-only lineage; as-known and final views | yes — 20 fixtures, property tests, 34 mutations |
| session identifier; legacy ETH transition | yes — on SEARCH_ONLY / UNVERIFIED semantics |
| feed / product / research sessions separated | yes |
| AM vs PM settlement | yes, in the registry; the engine's DTE does not consume it yet |
| unknown product / session fails honestly | yes |
| H-001-v2 frozen; exposure and search ledgers | yes |
| historical adapter interface; provider field matrix | yes — every discriminating cell `AMBIGUOUS` until a sample is inspected |
| **primary-source rights facts updated without legal overclaim** | **no** — every primary host refused by the egress policy; nothing promoted |

So the next step is not engineering: allow the OPRA, Cboe and vendor hosts in
the environment's network policy, read the specification and terms, then run
the §17 gate on two SPY days (2026-09-22, 2026-09-24) from whichever provider
the operator chooses to trial.

## Part 4 — The plan

Five phases. Phase 0 is hours and starts the clock; nothing later is worth
doing before it.

### Phase 0 — Start the clock (today, ~2–4 hours)

Goal: `collection:doctor` prints **verdict: yes**, and history begins
accumulating in wall-clock time while you build everything else.

- [ ] **0.1 — Rotate the exposed credentials.** At each vendor, not in the
      repo. Eight archives, five commits, public remote, since 2026-06-12. One
      bills per call. Do this first because it is the only item with money on
      it and the only one no code can do for you.
- [ ] **0.2 — Supabase. Three of four parts are done; the last one is the
      whole blocker. Measured against the live project 2026-09-21.**
      The project exists and is `ACTIVE_HEALTHY` (`vitnwysywkmpuaoluqom`,
      PostgreSQL 17.6, us-east-2). Every object `supabase/schema.sql` declares
      is present, counted rather than sampled: seven application tables, eight
      indexes, nineteen RLS policies, two functions, three triggers.
      All six migrations are applied, including
      `20260917200000_mark_as_of.sql`, so `signal_outcomes` carries
      `entry_mark_at` / `exit_mark_at` and the defect that would have failed
      **every** outcome write is closed. The four tables the grader writes all
      exist and hold, **counted on 2026-09-21**: 0 outcomes, 3,709 signals of
      which 3,709 are synthetic, 0 incidents, 12 gaps. PR #66 reported 3,244
      and 9 for the last two; those were true when it measured and are not now,
      which is the reason a count in a document carries its date.
      **What is left is one credential**, and it is worth stating precisely
      because it changes what "BLOCKED — Durable storage" below means: the
      database is built and waiting, not missing. `SUPABASE_URL` and
      `SUPABASE_SERVICE_KEY` are unset in `backend/.env`, the management API
      issues only `anon` and publishable keys, and the service key is the one
      thing no tool here can produce — it has to be copied from the dashboard
      by hand and never pasted into a transcript. It also unblocks 1.1c and
      1.1d, which is three items waiting on one paste.
      **Two findings from measuring it, both fixed or recorded rather than
      noted.** The sequence this item describes — `schema.sql`, then every
      migration in filename order — **aborted**, because both files define the
      same nineteen RLS policies and the migration created them unguarded;
      reproduced on PostgreSQL 17 and fixed, see the CLAUDE.md ledger and
      `backend/test/migrationsRerunnable.test.ts`. And the applied migrations'
      recorded *versions* do not match these filenames — five of six differ,
      because they were applied through an interface that stamps its own
      timestamp — so match them by **name**, not version, and do not read a
      version mismatch as an unapplied migration.
- [x] **0.3 — `TWELVE_DATA_API_KEY`** *Done 2026-09-16.* Set, and probed rather
      than assumed: `entitled`, HTTP 200 from `api.twelvedata.com`. Verifying it
      end to end is what found the health-reporting gap and the credit
      arithmetic — see the two CLAUDE.md notes and PR #58. **The open caveat
      here was answered 2026-09-17, and its premise was wrong.** The WebSocket
      does not carry the board: the subscribe ack accepts **QQQ and AAPL and
      refuses the other eight**, SPY included, so REST was never a fallback —
      it is the only path to a mark for most of the watchlist, and it could not
      complete a cycle. Both are fixed: the rotation is scoped from the ack,
      cut to the per-minute cap less a reservation for the entitlement probe
      (which the first live boot proved was needed — the boot pass refused the
      probe), and paced off the 800/day cap at ~19 min for eight symbols, with
      a `scheduleDailyReset` counter as the backstop pacing cannot provide
      across Render's restarts. Note what this does *not* buy: a 19-minute mark
      cannot grade an M15 horizon, and `Mark` carries no as-of for the grader
      to notice — see 2.4. ~~The REST batch requests 10 symbols against an
      8/min cap and can never succeed; whether that matters depends on whether
      the WebSocket carries the board during a session, which is still
      unmeasured.~~ ~~on the free Basic tier, **then
      `npm run collection:doctor -- --probe`**. Setting the key is not the
      exit condition — that is the exact move 1.1a removed from this tool.
      Twelve Data's entitlement to `/price` on the `WATCHED` symbols is
      unverified on the free tier, and their public `demo` key already refuses
      SPY while serving AAPL, so a symbol-scoped plan is a real shape here. 8 credits/min is
      ample for spot marks on a short watchlist. Unblocks the grader today.~~
      (The last sentence was wrong in a way worth keeping visible: 8 credits/min
      is ample for a *short* watchlist, and this one is ten symbols.)
- [x] **0.4 — The retention question, read rather than decided.**
      *Closed 2026-09-21 — and neither of the two branches below was taken,
      which is the result rather than a dodge.* The item's real complaint was
      `UNVERIFIED` "means *we have not read our own plan*". It has now been
      read, and **the verdict is unchanged while the reason moved from assumed
      to measured** — the distinction this whole repository runs on.
      What the terms actually say, quoted into `rights.ts` with the reading
      dated: **2.2(a) grants storage** — "Access, receive, process, and store
      Data solely for Internal Use" — so persisting a mark is licensed, not
      merely untested. What is unestablished is its *duration*: **16.1** caps
      retention at "duration permitted by subscription" and **2.3** bars
      storing beyond the timeframes "specified in the Documentation" — and the
      Documentation is a **defined term**: Section 1 points it at
      `twelvedata.com/docs`, and that guide **names no retention timeframe at
      all** (zero occurrences of "retention" on the page as served; its one
      piece of caching guidance *recommends* caching and attaches no duration).
      The first pass of this reading cited the pricing page as "the
      Documentation" and was wrong — recorded rather than quietly fixed,
      because citing a document by description instead of by its definition is
      the failure this registry exists to prevent.
      So the clause that would bound retention points at a document that
      defines no bound. That is neither a permission nor a prohibition, which
      is exactly what `UNVERIFIED` is for, and **re-reading will not move it** —
      only the operator asking the vendor what their plan permits will. That is
      a legal determination, not something a registry can infer, so the first
      branch ("resolve it to `PERMITTED`") was not available to take.
      **The second branch was not taken either, deliberately.** Building the
      retention policy today would mean inventing a window the terms do not
      define, in order to expire rows from a table holding **zero** of them, by
      adding an exception to `enforce_outcome_immutability` — a guarantee that
      *is* enforced. Machinery for a hypothetical, bought by weakening a live
      invariant. The design is recorded instead, in `rights.ts` and in
      `docs/SYSTEM_INVARIANTS.md` under "invariants this system cannot yet
      state": expire the raw `entry_mark` / `exit_mark` (the vendor's Data) and
      keep `label` and `directional_return_at_horizon` (Derived Data under
      **2.2(c)**), which is sound only once the raw marks are gone — that ratio
      beside a retained entry mark recovers the exit exactly.
      Two things the entry was missing and now carries: **2.2**, whose absence
      made the registry read more prohibitive than the terms are, and **16.2**,
      the one retention rule here that *is* defined — all Data deleted within
      30 days of termination — for which the code has no mechanism.
      The doctor's fix text was rewritten from "check Section 16.1" (which now
      sends an operator to a page already established as silent) to the two
      things that are actionable. The check stays a `warn`: it is still the
      operator's call. **Phase 1.3 may still delete this item's subject
      entirely** — if Tradier serves the grader's marks, Twelve Data leaves the
      persistence path and takes this question with it.
- [ ] **0.5 — Keep the process awake.** The shortest horizon is M15 and
      Render's free tier sleeps at 15 minutes. Either a paid instance, an
      external ping, or accept that M15 stays `UNGRADED` — but choose, and
      write the choice down, because a sleeping process *silently* stops
      collecting.
      **Chosen 2026-12-19: a paid instance (Render Starter) for
      `quantflow-pro-backend` alone.** An external ping is a second system
      whose silent failure is this item's own failure, and accepting
      `UNGRADED` M15 gives up the shortest horizon for good. It is
      cost-neutral against what was being paid: the same day, the Render
      workspace was audited and four services suspended (reversible; settings
      and env vars kept). `quantflow-pro` was on the **paid Starter plan**
      building `packages/shared` and `services/ingest`, which do not exist in
      this repo, and had failed every build since at least 2026-11-19.
      `quantflow-pro-ml` built the `ml-service/` deleted in #24 and had failed
      ever since. `quantflow-pro-backend-d2h4` and `-3gsg` were extra copies
      of this backend, each running its own ingestion against the **same
      Supabase project and the same `TRADIER_TOKEN`** — three recorders
      writing one history. The one backend left is the one the frontend
      reaches by default (it sets no `BACKEND_URL`). The Starter upgrade itself
      is a dashboard click no tool here can make, so the box stays unticked
      until it is done. **Moving keys over:** `-d2h4` held `TWELVE_DATA_API_KEY`,
      `FRED_API_KEY` and `FIRECRAWL_API_KEY`, and `-3gsg` `NEWS_API_KEY`;
      `quantflow-pro-backend` holds none of them, which is why its `/api/health`
      reports `twelvedata: disabled`, the grader's only mark source. They are copied by hand
      in the dashboard. Its `TRADIER_TOKEN` is rejected upstream (401,
      `InvalidAPICallAsNoApiProductMatchFound`), which is 1.3, not this item.

**Exit test:** `npm run collection:doctor` → `Verdict: yes`. From that moment,
every day is sample.

### Phase 1 — Real data in (week 1)

- [x] **1.1a — Teach the doctor the difference between configured and
      entitled.** *Done 2026-09-14.* `src/ingestion/entitlement.ts` holds one
      probe per vendor with a per-source status map that says whether it was
      measured or documented; `--probe` asks. Check 2 and check 4 both stopped
      claiming entitlement from a set variable, and the live board now reaches
      the verdict. 30 guards in `test/entitlement.test.ts`; six mutations run
      back through them, each failing exactly the intended one. Check 3
      (`Durable storage`) was the same defect and is narrowed, not probed —
      see 1.1c.
- [ ] **1.1c — Probe Supabase. Narrowed 2026-09-16, still open.**
      Check 3 claimed two set strings mean records survive a restart — and so
      did `initPersistence`, which set `durable: true` with the reason *"history
      survives restarts"*. `src/persistence/serviceKey.ts` now classifies the
      credential **offline** and both consumers read the verdict: an anon or
      publishable key in the service slot, a lapsed key, or a key issued for
      another project are each `blocked` with the fault named. Measured against
      the live project, which issues both key eras side by side.
      **Why this does not close the item.** The success path is "this key writes
      `signal_history`", and measuring it needs a real `SUPABASE_SERVICE_KEY` in
      the environment — which must be set in `backend/.env` by hand and never
      pasted into a transcript. A probe built from what is reachable today would
      have `entitled` as the one branch never observed, which is the shape
      `entitlement.ts` refuses. The right-shape branch therefore stays a `warn`
      with the sentence it always had: shape is not validity.
- [x] **1.1d — Run the store's read paths against a real Postgres.** *Done
      2026-10-23 (F-22), against PostgreSQL + PostgREST rather than Supabase.*
      `npm run test:pg` boots a throwaway stack with every file in `supabase/`
      applied and runs twenty tests, most of them comparing this store with the
      memory store. It found `in.(…)` URLs past the client's 16 KB header
      limit at production size (every chunked path, and `listUngraded`
      unchunked), a double-counted exclusion, and a drifted incident note.
      Bound (b) below turned out smaller than estimated: a static PostgREST
      binary, the distro's PostgreSQL, a 60-line shim, and no container.
      Supabase's own gateway and keys remain unmeasured, and that is 1.1c.
      *Original text:* Opened
      2026-09-21 by PR #66, which named it as the thing to do before the next
      merge and could not do it.** `listUngraded`, `trackRecord` and
      `listOutcomes` are covered by fixtures shaped like PostgREST replies.
      Defect 4 above is what that costs: a query-construction bug that every
      fixture agreed with. Two facts bound the work, and both were measured
      on 2026-09-21 rather than assumed:
      **(a)** the Supabase management API issues only `anon` and publishable
      keys, and all four tables are `alter table ... force row level security`
      with no policies (`20260829120000_signal_history.sql:213-226`), so an
      anon-key test reads zero rows and passes for the wrong reason — this is
      the designed behaviour and must not be relaxed to make a test convenient;
      **(b)** there is no container runtime here, so a local stack means
      PostgreSQL 17 (installed) plus a PostgREST binary, an `auth` schema shim
      for the `handle_new_user` trigger the migrations reference, the three
      Supabase roles, and a `bypassrls` test connection — because `force` binds
      the table owner too. That is the estimate; the download is not the work.
      **Cheapest path is the credential**, which is 1.1c's blocker as well.
      Until then the gap is stated, not papered over — which is why the item is
      open rather than a caveat in a merged PR body.
- [x] **1.1b — Probe at startup, not only from the tool.** *Done 2026-09-15.*
      `startEntitlementProbes()` sweeps at boot and hourly (`.unref()`ed);
      `/api/health` gains an `entitlement` block with a per-source verdict and
      timestamp, and a denial appends to `sourceNotes` without ever writing
      `sources`. Verified on a real boot: `polygon: refused`. Found on the way:
      the `.unref()` guard scanned only `connectors/`, leaving nine timers in
      `index.ts` unchecked — scope widened to all of `src/`, no exception list. This is Finding A and it is the highest-value code change on
      this page. `CONNECTOR_CREDENTIALS` asks "is the variable set?". Add an
      entitlement probe that asks the vendor: one cheap authenticated call per
      credentialed source at startup, classified `entitled` / `refused` /
      `unreachable`, surfaced in `/api/health` `sourceErrors` and in the
      doctor. Tradier already has exactly this shape in `probeTradierToken()`
      (prod → sandbox → rejected) — **generalise that pattern** rather than
      inventing a second one. A `403 NOT_AUTHORIZED` must never again read as
      `[ok] ... and credentialed`.
- [x] **1.2 — A guard for it.** *Done — landed with 1.1 rather than after it,
      so the fix did not ship without a canary.* In the spirit of `deadSources.test.ts`: a
      source that answers `NOT_AUTHORIZED` is not a configured source. Assert
      the doctor's verdict degrades when a probe is refused.
- [ ] **1.3 — Open a funded Tradier account and set `TRADIER_TOKEN`.**
      **This is the one item on this page that costs money, and the amount is
      not established here.** What was verified: API access is free to every
      Tradier Brokerage account holder, real-time US stock and options data is
      included, and non-accountholders get no real-time solution at all. What
      was **not** verified: the account funding minimum, and what their
      market-data agreement says about non-professional subscriber status.
      Read both before funding — the plan leans on this item, so it should not
      be the sentence that reads as free.
      **Correction, 2026-10-24 (F-23): "the connector is already written" was
      not true in the sense that mattered.** As written it subscribed to the
      underlyings, dropped every timesale, and filed SPXW under an underlying
      called "SPXW" — a funded account would have delivered **no options
      prints at all**, behind a source reporting `connected`. It now subscribes
      to a stated contract universe (two nearest expirations, ±5% strikes, 100
      contracts per underlying, published on `/api/health` as
      `tradierUniverse`) and parses timesales with their quote. It has still
      **never run against Tradier**: every mapping is SEARCH_ONLY until the
      first live session, which is the first thing to check after funding.
      With that said: it is `PERMITTED` for DISPLAY **and** PERSIST in
      `PRIVATE_RESEARCH`, the connector is now written, and
      `probeTradierToken()` already distinguishes prod / sandbox / rejected.
      This is the single highest-leverage act in the whole document: it turns
      the terminal on. It may also retire Phase 0.4 — if Tradier can
      serve the grader's underlying marks too, Twelve Data leaves the
      persistence path and the `UNVERIFIED` warning goes with it.
- [x] **1.4 — Break `getSpotPrice`'s single-vendor coupling.** *Done 2026-09-15.*
      `MarkLookup` returns `{price, source, rightsClass}`, so a mark cannot be
      recorded without its provenance; `signal_outcomes` gains
      `entry_mark_source`/`exit_mark_source` with a CHECK binding the pairing.
      Ranking is derived from rights (PERMITTED > UNVERIFIED, PROHIBITED never),
      **not** from `.allowed` — that filter would have dropped Twelve Data and
      silently disabled the only working path. Check 4 now reports the registry
      rather than one variable name.
      **The registry is one entry long**, which is the honest state: Finnhub and
      Yahoo are PROHIBITED, Polygon's plan here is EOD-only, and Tradier has no
      token. So this buys auditability today and resilience only once 1.3 lands
      — Tradier would rank above Twelve Data automatically.

- [x] **1.5 — Decide what `refused` should mean to the operator.** *Done
      2026-09-15.* The `disabled` / `refused` / `error` distinction was already
      well made on the settings board. The real gap was one layer over: the
      backend's fourth channel, `sourceNotes` — the "connected but degraded"
      vocabulary — **had never been read by the browser at all**, so a source
      could be contributing with its NBBO lookups refused, or with the vendor
      refusing its key, and the page said `✓ LIVE` in green. Notes now render
      in their own line, and `connected` + a note reads `◐ DEGRADED`. No new
      backend field: a derived `disposition` would be a seventh channel
      answering what three already answer.

- [x] **2.5 — Make the published rate say what it measured.** *Opened and
      closed 2026-09-17.* `MeasuredInterval` ships on every graded row —
      n, undated count, median/min/max and the horizon's own nominal length —
      and a note fires only when the median exceeds the nominal. Reported, not
      corrected: correcting means picking a tolerance and discarding rows.
      Found on the way, and worse than the item: **the row-and-note logic
      already had two copies and they had drifted**, with the "three readings
      of the same signals" warning present only in the Supabase store — the
      one that has never run. Collapsed into `persistence/trackRecordRows.ts`.
      Unexercised in production (`real: 0`), which is stated rather than
      implied. *The original description:* `entry_mark_at` / `exit_mark_at` now record the
      interval each outcome was actually measured over, and on this tier an
      `M15` row can span anywhere from fifteen minutes to an hour. Nothing
      reads those columns yet, so `/api/track-record` would publish an "M15
      hit rate" pooled across intervals of very different lengths — which is
      the category's characteristic lie, arrived at honestly. The fix is to
      report the measured interval per horizon beside the rate (median and
      spread, or a refusal above some multiple of the nominal horizon), in the
      same spirit as `labelRule: 'MAX_EXCURSION'` and the `eventTimeOnly`
      count: state what the number is, do not quietly widen what it covers.
      Deliberately not a tolerance constant picked in 2.4 — the right shape is
      disclosure, and it belongs in the route that publishes.

- [ ] **2.1** Watch `/api/track-record` climb toward n=30. Let it run. The
      floor exists so you don't fool yourself; respect it.
- [x] **2.2 — A collection heartbeat.** *Done 2026-09-15 — and it was not
      "surface it".* `collection_gaps` had a migration, a type, three CHECK
      constraints and two store implementations, and **nothing had ever called
      `recordGap`**. The table built to stop a flattering hit rate had recorded
      nothing. `persistence/coverage.ts` is the writer, on the grader's existing
      tick; `/api/health` carries the open gap. ~~`MARKET_CLOSED` is never
      emitted — that needs a holiday calendar this repo does not have~~
      **superseded 2026-09-27:** `flow-engine/calendar.ts` exists, so the verdict is
      emitted whenever *every* date a window touches is a published closure;
      `UNKNOWN` is still never one, which is where the flattering direction
      actually lives. `/api/health` also carries `coverage.summary` now — the
      totals per kind, which `summariseCoverage` had been computing for nobody.
      Also found: the two
      stores disagreed about `recordGap` (Postgres upserts, memory pushed), so
      an extending gap was one row in production and one per tick under test.
      ~~`collection_gaps` exists — surface it.~~
      "Collecting for 11 days · 3 gaps totalling 47 min · 22 of 30 graded."
      You need to *see* the clock running or you won't trust the number when
      it arrives.
- [x] **2.4 — Give a mark an as-of.** *Opened and closed 2026-09-17.* `Mark.asOf` carries the vendor's stamp; three refusals (exit before `dueAt`, exit not after entry, entry older than the shortest horizon) replace a silent division; `entry_mark_at`/`exit_mark_at` persist with a CHECK requiring the pair to be ordered. The defect was worse than this item described: not merely that staleness was unnoticed, but that **the grader never established the two prices were in order at all** — at M15 the exit mark could predate the decision, so the move was measured backwards. Same shape as the NBBO look-ahead in ledger note 22. Cost, stated carefully: M15 still grades for a REST-priced symbol — the first mark at or after `dueAt` arrives within a rotation and `maxLatenessMs` bounds it transitively — but the interval such a row is measured over can reach an hour, and about a fifth are refused for a stale entry. The horizon is the schedule; the stamps are the measurement. See 2.5. *The original description, which was accurate but incomplete rather than wrong:* `MarkLookup` is
      `(underlying) => {price, source, rightsClass}` and `markSources` supplies
      a bare cache read, so a mark taken from the 19-minute REST rotation is
      indistinguishable from one taken off the stream a second ago. The
      staleness is published to the operator on `/api/health` and is invisible
      to the grader. Same shape as 1.4 — a mark could not be recorded without
      its provenance, and can still be recorded without its age — and the fix
      is the same kind of change: an as-of on `Mark`, a column beside
      `entry_mark_source`, and a grader that refuses or labels a mark older
      than the horizon it grades. Deliberately not folded into the connector
      PR that found it.

- [x] **2.3 — Record the entitlement state on every persisted signal.**
      *Closed 2026-09-15 with no code, which is the honest answer.*
      `SignalRecord` already persists `source`, `datasetId`, `rightsClass` and
      `synthetic` per row — the question "which feed was live that day" is
      already answerable. The entitlement *verdict* is a moment-in-time fact
      about a vendor, not a property of a signal, and stapling a mutable probe
      result onto an append-only row would be the wrong shape.

### Phase 3 — Dealer positioning (week 3+, parallel with waiting)

The cheapest real capability gap. GEX is one number from a family, and you
already fetch the chain that produces all of them.

- [x] **3.1 — DEX per strike.** *Done 2026-09-15.* Cboe publishes per-contract
      delta, so dollar delta is as direct a computation as GEX. **Vanna and
      charm are refused, not deferred**: Cboe does not publish them, and
      deriving them means inverting Cboe's own delta to recover a pricing model
      this codebase does not have — importing every assumption silently. The
      payload says so. The sign trap is the interesting part: gamma is positive
      for both rights so `gex`'s split is an *imposed* convention, while delta
      carries its own — imposing a second flips the puts twice.

- [x] **3.2 — The gamma-flip level.** *Done 2026-09-15, by removing it.* The
      published value was the first per-strike sign change in a strike-sorted
      array: on a live AAPL chain with spot at 331.75 it returned **80**, a
      strike holding $1,420 of the chain's $1.45bn. A cumulative-sum crossing
      gives 100 — still 70% below spot — and the vendors' method is a third
      computation again. Three candidates, no established basis, so `null` with
      `flipUnavailable` saying why. Picking a replacement is a research step
      with a citation, not an edit.

- [x] **3.3 — State the assumption, on the payload.** *Done 2026-09-15.* Not a
      UI task done later: an `assumptions` block ships with every response and a
      guard asserts it. GEX is modelled, not observed — the call-positive /
      put-negative convention *is* the dealer assumption, and it is the one
      nobody states. Also removed `generateSyntheticGEX`, the last
      `Math.random()` in the tree: 31 strikes over a 2024 spot map, plus a 60s
      timer writing fresh random levels into the cache `getGEXLevels` reads as
      the last real chain.

- [x] **3.4 — A 0DTE lens.** *Done 2026-09-15.* Same aggregation restricted to
      the chain's own trading date, taken from the vendor's timestamp rather
      than this server's clock. `null` is the ordinary answer and that is
      deliberate: measured live, SPY carried 310 same-day contracts and SPX 484,
      while AAPL had none at all — showing the nearest expiry instead would
      relabel tomorrow as today for most of the market.


### Phase 4 — Replay and backtest (month 2) — the crown jewel

This is the feature that makes accumulated history worth more than the day it
was collected, and it is worthless before Phase 0.

- [x] **4.1 — Scanner backtest.** *Done — built and proven against fixtures,
      never yet run on a real graded signal.* Tradytics' pitch — "large call
      sweeps within 15 min of a key level, here is how that performed across
      hundreds of past instances" — is, in this architecture, exactly *a filter
      applied to `signal_history` joined to `signal_outcomes`*, and that is what
      shipped. `persistence/backtest.ts` holds `matchesScanner` (kinds,
      underlyings, sides, min premium/size/score, ISO-only, a `decisionAt`
      window — case-insensitive set membership, inclusive numeric bounds) and
      `assembleBacktest`; both stores gained a `backtest(filter)` that gathers
      the matched population and hands it to the shared assembler.
      `POST /api/backtest` publishes it on the same demo-capable, sample-gated
      tier as `/api/track-record`, and rejects a malformed filter (an empty
      `kinds: []`, a non-finite bound, an inverted window) with a 400 rather
      than a confidently-empty result. **The honest caveat, kept visible:**
      `/api/track-record` still reports `real: 0`, so every property below is
      proven by 40 tests over fixtures and one live smoke run against the
      *simulation* feed — the backtester works, and it has never once
      backtested a real options signal, because Phase 0 has not opened the pipe.
      It is worth exactly what the data behind it is worth, which today is zero.
- [x] **4.2 — Reuse the grader, do not write a second one.** *Done, and it is
      the load-bearing design choice.* A backtest grades nothing: grading
      happened once, when `SignalGrader` wrote the outcome. `backtest.ts` reaches
      its POSITIVE/NEGATIVE/FLAT counts through the *same* `tallyOutcome` →
      `tallyToRows` → `reportNotes` path `/api/track-record` uses — the one copy
      that `trackRecordRows.ts` collapsed the two stores into. Ledger line 74's
      rule was "hold two copies in agreement rather than allow a third"; a
      backtest computing its own labels would have been that third copy. Two
      guards hold it: a source check asserting `backtest.ts` carries no
      `flatBandPct`/label arithmetic/`median` of its own, and a behavioural one
      — a match-all backtest must return rows *byte-identical* to the track
      record's (`assert.deepEqual(bt.rows, tr.rows)`). Two numbers there would
      mean two grading paths had diverged; there is only one.
- [x] **4.3 — Carry every honesty flag into the backtest result.** *Done — for
      free, which was the point.* Because the tally is shared, the backtest
      inherits all of them and *cannot* drop one without editing the shared
      module and failing its tests: synthetic signals never enter a rate (and a
      filter cannot smuggle them in — proven), `EVENT_TIME_ONLY` and
      rights-refused signals are excluded and counted scoped to the filter,
      `UNGRADED` outcomes stay in the denominator and never pad a thin sample
      into publishability, `INSUFFICIENT_SAMPLE` suppresses a rate below n=30
      while still showing the sample, and the measured-interval disclosure
      (`MAX_EXCURSION`, median-vs-nominal) travels on every row. A backtester
      that drops these is the entire failure mode of the category; this one
      structurally can't. The exclusion counts are scoped to the *matched*
      population, so a reader can see how much of each their filter selected for
      against `/api/track-record`'s global counts.
- [x] **4.1-UI — The backtest surface.** *Done — the frontend for 4.1.* A
      `/backtest` route (Next 14, `components/backtest/Backtest.tsx`) builds a
      `ScannerFilter` — kind/side chips, ISO-only, comma-separated underlyings,
      min premium/size/score — posts it, and renders the rows. The honesty is in
      what it draws: a bucket below n=30 renders `SUPPRESSED (n<30)` and the
      sample, **never a 0%** (binding `hitRate ?? 0` is refused); the measured
      interval shows beside the horizon when they drift; and every backend
      `note` and the `disclaimer` render **verbatim**, not summarised. Found and
      fixed a latent bug on the way: the `/api/*` rewrite proxy in
      `next.config.js` claimed to list every backend route and had silently
      dropped `track-record` — so that page's calls would 404 at the Next server
      rather than reach Render, and `backtest` was about to ship with the same
      gap. Both added; `test/apiProxy.test.ts` now reads both sides and fails if
      the proxy is not a superset of the backend's mounted routes. Same `real: 0`
      caveat as 4.1: proven against the recorded `backtest.json` fixture and a
      live demo-mode boot, never yet over a real graded signal.
- [x] **4.4 — Multi-leg structure recognition.** *Done 2026-09-16, narrowly.*
      The classifier existed and had one real defect: every call-and-put pair at
      one expiry was `STRADDLE_STRANGLE`, ignoring `leg.side`. A long call
      against a **short** put is a risk reversal — the opposite kind of position
      from a long strangle. `RISK_REVERSAL` separates them; an `AMBIGUOUS` leg
      yields `UNKNOWN` rather than a guess.
      **Not done, deliberately:** straddle-vs-strangle and diagonal are label
      refinements with no downstream reader, and butterflies/condors need
      >2-leg grouping that does not exist. Adding union members nothing consumes
      is cost without a reader.
      Checking the premise also found that ledger line 74 had misnamed its own
      fixture — both legs are bought, so it is a long strangle, not the "bullish
      risk reversal" it claimed. Corrected in all four places.


### Phase 5 — The daily surface (ongoing)

Only after there is something to show. Ordered by "will you open it every day":

- [x] **5.1 — Saved scanner presets.** *Done — the habit-forming half of the
      backtest surface.* A named `ScannerFilter` in localStorage
      (`lib/presets.ts`), surfaced as a preset bar on `/backtest`: save the
      current filter, click a name to load it back, delete with the ×.
      Client-only on purpose — a preset carries no entitled data and there is no
      per-user server table to sync to, so localStorage is the honest scope
      (this browser, this origin, stated in the UI). Two defensive rules the
      tests hold: it is SSR-safe (no `window` during Next's server render → the
      list is `[]` and hydrates on the client, never throws), and a corrupt or
      hand-edited store opens empty rather than white-screening — a malformed row
      is dropped, not trusted. Same-name re-save replaces rather than
      duplicating, so the habit does not become a pile of near-identical rows.
- [x] **5.2 — A morning view.** *Written 2026-10-13 without a shell; verified
      2026-10-22: `npm run verify` green in both packages (backend 902/902,
      frontend 193/193), backend live-booted in demo mode, `/api/flow/overnight`
      captured into `backend/test/fixtures/overnight.json` and held to
      `OvernightFlowResponse` by `wireContract.test.ts`. See the CLAUDE.md note.*
      `/morning` puts the overnight flow, a GEX summary for SPY/SPX/QQQ, the
      gamma flip and the track record on one screen. "Overnight" is the
      exchange's last published regular close to its next open, derived in
      `backend/src/market/overnight.ts` from the session calendar and served
      at `/api/flow/overnight` with a coverage block. The 500-signal buffer
      and a process that started mid-window both make the window
      `PARTIAL`, and an unanswerable calendar date makes it `UNKNOWN`. The
      flip renders the backend's refusal and its reason. **The caveat that
      decides what it is worth:** `/api/track-record` reports `real: 0`, so
      every panel on this screen today is showing either a delayed chain or
      non-observed prints, and it says so. *The original description:* A
      morning view: overnight flow, today's GEX profile, gamma flip, the
      track record to date. One screen, opened once a day.
- [x] **5.3** Alerting that names its own trigger. *Done 2026-10-24.* Every
      power alert carries `trigger`: the heat that crossed the line, the
      backend's threshold as published on the event (`unusual_threshold`, or
      `null` — never a browser-side 75), and whether it was actually spoken or
      pushed. Speech and push now fire only for alerts, so nothing is announced
      without a row. *Original text:* Alerting that names its own trigger. Ledger line 98 records the
      power-alerts page describing a trigger the code did not implement and
      crediting a model that did not exist. Whatever fires, the rule that
      fired it goes on the row.
      *The PR that shipped 5.2 and 5.4 (written 2026-10-13, merged 2026-12)
      also carried its own 5.3 (`FlowEvent.alert_trigger`, `lib/alertRules.ts`).
      Main had already closed 5.3 as above, so that half was dropped at the
      merge rather than shipping two descriptions of one rule.*
- [x] **5.4 — IV term structure; IV rank and percentile refused.** *Written
      2026-10-13 without a shell; verified 2026-10-22, and the open units
      question below is closed: a live SPY chain (trade date 2026-10-21,
      captured to `backend/test/fixtures/vol.json`) shows the per-contract
      `iv` as a fraction (0.1443 at 30 DTE) beside an `iv30` of 14.023, so
      the payload now says `ivUnits: 'FRACTION'`, `iv30Units: 'PERCENT'`,
      `termStructure.test.ts` holds the factor of 100 to the fixture, and the
      panel renders both as percentages.* Term structure ships: per expiry, the
      strike nearest spot that carries both a call and a put IV, from Cboe's
      own per-contract `iv`, at `GET /api/gex/vol` and under the GEX chart.
      **IV rank and percentile are `null` with the reason on the payload, and
      that is the result, not a deferral.** Both need a trailing year of
      stored IV, and `CBOE_CDN_DELAYED_CHAIN` is `UNVERIFIED` for PERSIST, so
      the registry refuses the history they need. An in-memory one dies with
      every restart. They become possible when a PERSIST-permitted chain
      exists (1.3, Tradier) *and* a year has passed. **Was open, now settled
      (see the italics above):** Cboe's per-contract IV is a fraction and its
      `iv30` a percentage; the values are still passed through unconverted and
      the panel multiplies the fraction by 100 once, at render. *The original
      description:* IV rank / percentile / term structure — needs greeks in
      the chain, so it lands naturally after Phase 3.
- [x] **5.5 — IV skew: the 25-delta risk reversal per expiry.** *Opened and
      closed 2026-10-22, in four committed phases, each verified before the
      next.* The other half of capability axis #6 that is a reading of one
      chain. Cboe publishes a per-contract `delta` beside its `iv`, so "the
      25-delta put" is a **selection** among rows the vendor sent, not a
      computation: per expiry, the put and the call whose published |delta|
      is nearest 0.25 and that carry an IV. Nothing is interpolated — that
      would be a model (linear in what?) with no basis chosen here — and
      **the delta actually chosen is published beside each leg**, so a
      sparse expiry's 0.31Δ is on the row rather than behind the header.
      Ties go to the lower strike; a wrong-sign, zero or |δ|>1 delta is
      missing, not selected, and counted in `deltaMissing`. Risk reversal is
      put IV minus call IV, sign convention stated on the payload (positive
      means puts bid over calls), in both fraction and vol points so the
      renderer converts nothing. On the live SPY chain (trade date
      2026-10-22, captured to `vol.json`): delta on nearly every row, chosen
      |deltas| within 0.03 of target, risk reversal +0.1 at 0 DTE rising to
      +5.7 points at a month — the ordinary state, which is what a correct
      reading of an ordinary day should show. Served on the existing
      `/api/gex/vol` payload as `skew`; rendered as a second table under the
      term structure, uncoloured, because a positive number is not a
      warning. **Held:** 9 backend tests (3 mutations each caught by the
      intended test), wire check holding `rr == put.iv − call.iv`, leg signs
      and delta proximity on the recording, 7 frontend tests including the
      captured chain. **Not done, same reason as 5.4:** skew *history* (is
      today's RR high for this name?) needs persisted IV, which the rights
      registry refuses for this chain.

---

## The one-page version

| When | Do | Because |
|---|---|---|
| **Today** | Rotate keys. Supabase. Twelve Data free key. Choose the awake-process answer. | Doctor flips to **yes** and the sample clock starts. Everything else is worth zero until it does. |
| **Week 1** | Fix the doctor's `credentialed ≠ entitled` blind spot. Fund a Tradier account (cost not verified — see 1.3). | Finding A means you currently have *no* options feed while being told you do. Tradier is the only PERSIST-legal real-time path. |
| **Weeks 2–4** | Wait, visibly. Surface the collection heartbeat. | n=30 is calendar time. Build Phase 3 while it runs. |
| **Week 3+** | DEX / vanna / charm / gamma-flip / 0DTE — and say on the chart that it's modelled. | Cheapest real gap vs. the field, and the honesty note is a differentiator none of them offer. |
| **Month 2** | Scanner backtest over your own graded history. **Built (PR pending) — waiting on data.** | The one thing that compounds — and the one thing nobody else can sell you about *your* filters. The engine ships; it grades nothing new until Phase 0 opens the pipe. |

### And the thing to keep

Every platform in Part 3 sells a hit rate. Not one of them publishes what
happens when the sample is too small, counts the trades whose direction was
unreadable instead of guessing, or says on the chart that its gamma number is
a model. You built all three before you had a single row of data.

**Get the data. The honesty is already done.**
