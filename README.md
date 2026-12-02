# k6 load testing toolkit

![Load tests](https://github.com/aanjaneymishra7/k6-load-testing-toolkit/actions/workflows/load-tests.yml/badge.svg)

Performance tests for a ticket-booking API, written with [k6](https://k6.io): one realistic user journey run under six load profiles, a latency budget for every endpoint, a data-integrity check after the load, reports CI can read, and a baseline comparison that fails the build on a performance regression.

The system under test, **TicketHub** (`app/server.js`), ships with two bugs that only show up under load. The toolkit catches both:

| Planted bug | What a functional test sees | What the load test reports |
|---|---|---|
| `RACE_BUG=1`: booking reads the seat count, waits for the "database", writes it back with no lock | every single booking works | `contention` profile: **hundreds of seats booked for a 40-seat event** (lost updates let the count go backwards), `data_integrity` threshold crossed, exit 99 |
| `LOCK_BUG=1`: every booking, for every event, waits on one global lock | every single booking works | `stress` profile: `create_booking` p95 **about 8 s** (budget 1 s) while reads stay at about 6 ms. The overall p95 (1–2 s) stays under the 3 s overall limit, so a single blended threshold would have passed. |

## The journey

`k6/journey.js` models one visitor:

1. list events, then search (checks that every result really matches the query);
2. open one event page;
3. about 40% go on to book: log in once per virtual user (session reused across iterations), book 1–4 seats, read the booking back.

Every request is tagged with an endpoint name (`list_events`, `search_events`, `get_event`, `login`, `create_booking`, `get_booking`), so thresholds and reports are per endpoint. A `409 sold out` is a correct answer, so it is marked as an expected status and does not count as a failed request.

After the load, `teardown()` reads `/api/stats` and checks that no event is oversold and that seats sold equal seats in bookings. **A system that stays fast while corrupting data fails the run.**

## Profiles

```bash
k6 run -e PROFILE=<name> [-e BASE_URL=...] [-e SCALE=0.2] [-e THINK=0.5] k6/journey.js
```

| Profile | Shape | Question it answers |
|---|---|---|
| `smoke` | 2 users, 30 s | Do the script and the system work at all? |
| `load` | ramp to 30 users, hold 3 min, ramp down | Does it meet its budgets at expected peak? |
| `stress` | **open model** (`ramping-arrival-rate`), 5 → 80 journeys/s in steps | Where does it break? The open model keeps sending even when the server slows down, so it cannot hide a bottleneck. Aborts early when p95 > 3 s. |
| `spike` | 5 → 150 users in 10 s, hold, drop back | Does it survive a sudden burst (a sale opening) and recover? |
| `soak` | 20 users for 30 min | Leaks and slow degradation |
| `contention` | 40 users booking the same 40-seat event with no pauses, like a flash sale | Correctness under concurrency |

`SCALE` multiplies every duration (CI uses `0.2`), and `THINK` multiplies the think time between steps (`0` means no pauses).

## Thresholds

Defined in `k6/lib/profiles.js`. k6 exits with code 99 when any threshold is crossed, which fails CI.

- `http_req_failed` < 1%, `checks` > 99%, `booking_success` > 95%, `data_integrity` == 100%
- p95 and p99 budgets **per endpoint**. For example `create_booking` p95 < 500 ms and p99 < 1000 ms, and `get_event` p95 < 250 ms. Stress and spike allow 2× and 3×.

## Reports

`handleSummary` (`k6/lib/summary.js`) writes four files per run into `reports/` (or `OUT_DIR`, which must already exist: k6 does not create folders):

- `<profile>-summary.json`: a compact digest: totals, per-endpoint p90/p95/p99/max and request counts, every threshold with pass/fail;
- `<profile>-junit.xml`: one test case per threshold, so CI shows which budget broke;
- `<profile>-summary.md`: written to the GitHub job summary;
- `<profile>-report.html`: a standalone page.

## Comparing with a baseline

```bash
node tools/compare.mjs reports/baseline/stress-summary.json reports/stress-summary.json --tolerance 20 --min-ms 10 --md diff.md
```

A p95 or p99 is a regression when it is more than `--tolerance` percent slower **and** more than `--min-ms` slower, so 3 ms → 9 ms is not flagged as "+200%". It also flags a rise in error rate and a run whose thresholds passed before and fail now. Exit codes: `0` no regression, `1` regression, `2` bad input.

## CI

`.github/workflows/load-tests.yml`:

1. **unit-and-integration**: `npm test`, which includes real k6 runs (see below);
2. **profiles**: smoke, load, stress, spike and contention in a matrix at `SCALE=0.2`, each posting its Markdown summary and uploading reports;
3. **regression-gate**: runs stress against the healthy build (baseline) and against the `LOCK_BUG` build (candidate), and requires `compare.mjs` to flag the regression;
4. **full-run** (manual): any profile at full length.

## Tests

`npm test` runs 23 Node tests:

- **API** (`test/app.test.js`): validation, auth, pricing, IDOR (another user's booking returns 404), **120 concurrent bookings sell exactly 40 seats**, the `RACE_BUG` build oversells under the same concurrency, and the `LOCK_BUG` build serialises bookings for different events;
- **profiles**: every profile has per-endpoint budgets and the integrity threshold, `SCALE` arithmetic, stress uses an open model with abort, unknown names are rejected;
- **reports**: threshold extraction, per-endpoint stats, JUnit escaping, and that the verdict is the same in every format;
- **compare**: tolerance boundary, noise filter, improvements, new and missing endpoints, error rate, CLI exit codes;
- **k6 integration** (skipped when k6 is not installed): smoke passes against the healthy app and covers every endpoint; contention passes against the healthy app and fails with exactly `data_integrity` against `RACE_BUG`; stress against `LOCK_BUG` crosses the `create_booking` budget while every read endpoint stays within its budget.

The tests were mutation-checked: deliberate bugs (removed lock, IDOR, wrong price, 409 counted as an error, missing integrity check, missing per-endpoint budgets, `SCALE` ignored, the compare noise filter off, and more) each made the suite fail.

## Running it locally

```bash
# install k6: https://grafana.com/docs/k6/latest/set-up/install-k6/
npm run app                                  # TicketHub on :3300
npm run smoke                                # in another terminal
k6 run -e PROFILE=stress -e SCALE=0.25 k6/journey.js
PORT=3301 TEST_MODE=1 RACE_BUG=1 node app/server.js &
k6 run -e PROFILE=contention -e BASE_URL=http://localhost:3301 -e RESET=1 k6/journey.js   # fails: oversold
npm test
```

## Layout

```
app/server.js          TicketHub API (Node, no dependencies) with switchable planted bugs
k6/journey.js          the user journey, setup/teardown, handleSummary
k6/lib/profiles.js     load profiles and thresholds
k6/lib/summary.js      JSON / JUnit / Markdown / HTML reports
tools/compare.mjs      baseline comparison
data/users.json        test accounts
test/                  Node tests, including real k6 runs
```
