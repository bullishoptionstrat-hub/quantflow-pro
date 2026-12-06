# L-001 — Level Ledger: do published levels hold, break, or go untested?

Registered: 2026-12-06. Status: **FROZEN / UNTESTED** (no level has been graded; no bar source exists to grade against).
Rules version: `level-ledger-rules/1`. Any change to a definition or a parameter below, after any outcome has been viewed, is L-002 — never an edit of this file. This file is pinned by hash in `backend/test/levelLedger.test.ts`.

## What is measured

Each **level event** is recorded when it is published, before anything after it is seen: symbol, level type, price, the reference price it was judged against, the tick size, `knownAt` (the close of the bar, or the chain time, that made it knowable), the window, its source and its rights class. Its id is the SHA-256 of that content, so the same level published twice is one row.

Level types (closed set): `CALL_WALL`, `PUT_WALL`, `CALL_WALL_0DTE`, `PUT_WALL_0DTE`, `PDH`, `PDL`, `SWEEP_RECLAIM`, `SMT`. A type is a label for grouping; it does not change the grading rule.

## Side

`RESISTANCE` when the level is above the reference price at `knownAt`; `SUPPORT` when below. A level equal to its reference price has no side and is refused at publication (`AT_REFERENCE`).

## Grading (after the fact, from closed bars only)

Parameters (untuned conventions, fixed here):

- windowMinutes: 60
- touchTicks: 2
- breakTicks: 10
- barMinutes: 1

The window is `[knownAt, knownAt + windowMinutes)`. Only 1-minute bars whose `tOpen >= knownAt` and `closedAt <= knownAt + windowMinutes` are read. A bar that opened before `knownAt` is never read, including the bar that made the level knowable.

Only regular-session minutes (from the market calendar, 13:00 on a half day) are expected. A window whose date the calendar cannot answer for is a gap with that reason.

- **Touch**: the first bar whose high reaches `level − touchTicks × tick` (RESISTANCE) or whose low reaches `level + touchTicks × tick` (SUPPORT).
- **Break**: the first bar whose close is at least `breakTicks × tick` beyond the level (above for RESISTANCE, below for SUPPORT).
- **BROKE**: a break occurs inside the window before the first missing expected minute.
- **HELD**: a touch occurs, no break occurs, and every expected minute of the window has a bar.
- **UNTESTED**: no touch occurs, and every expected minute has a bar.
- **GAP**: any expected minute is missing and no break preceded it. A gap is recorded with the number of missing minutes and is never dropped and never graded.

An event is graded only once the bar source's data reaches the window's end. Until then it is pending, and counted as pending.

## What is reported

Grouped by level type × symbol × window × killzone. The killzone is the New York clock time of `knownAt`: `NY_AM` 09:30–12:00, `NY_LUNCH` 12:00–13:30, `NY_PM` 13:30–16:00, `OUTSIDE_RTH` otherwise.

- n = HELD + BROKE (tested levels). UNTESTED, GAP and pending are counted and shown, and are excluded from the rate.
- The hold rate HELD / n and its Wilson 95% interval are published only when n ≥ 30. Below that the row shows `n=k of 30 — no rate yet`.
- Recent misses (BROKE) are listed with their times.
- Only derived data is stored: the label, touch and break times, the window and its coverage. Raw bars are never persisted.

## What this is not

Not a forecast and not a trade signal. The definitions are hypotheses with no measured predictive value. A hold rate is descriptive of the levels this deployment published, over the windows it could grade.
