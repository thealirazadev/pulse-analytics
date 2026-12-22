# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This changelog starts here. `main` has not been tagged or released yet, so the
current state of the codebase is tracked under Unreleased; the first entry with a
version number and date will be added when the first release is cut.

## [Unreleased]

### Added

- Cookieless, privacy-first pageview tracking. A tiny `public/p.js` snippet
  sends a beacon on load and on SPA navigation, honors Do Not Track and Global
  Privacy Control, sets no cookies or storage, and never throws into the host
  page.
- Resilient ingest endpoint `POST /api/collect`: body-size cap, hand-rolled
  payload validation and path normalization, per-site origin check, per-site
  token-bucket rate limiting, bot filtering, in-house device classification, and
  optional offline MaxMind GeoIP country lookup.
- Cookieless unique-visitor counting via a daily-rotating salted hash; the
  visitor IP is used only in memory and never stored or logged, and expired
  salts are destroyed so visitors cannot be linked across UTC days.
- Idempotent, catch-up-safe aggregation job `POST /api/jobs/rollup`: recomputes
  hourly and daily rollups from a watermark, upserts-overwrite (never
  increments), prunes raw events past 72 hours, and destroys expired salts. All
  buckets are UTC-pinned.
- Single-admin authentication built on `node:crypto`: scrypt password hashing, an
  HMAC-signed stateless session cookie, an in-memory login attempt limiter, and
  middleware that guards the dashboard and stats APIs.
- Site management UI and CRUD API: register a site, copy its install snippet, and
  watch it flip to verified on the first accepted pageview; delete cascades a
  site's events and rollups.
- Dashboard read path over rollups only (never raw events): site and range
  pickers, pageviews/unique-visitors tiles, a uPlot time-series chart with an
  accessible data-table alternative, and top pages / referrers / countries /
  devices breakdown panels, each with loading, empty, and retryable error states.
- Named custom events with counts only (no properties): a `pulse('event', name)`
  snippet API, validation and storage on a dedicated raw table, a UTC-pinned
  daily rollup, a `GET /api/stats/events` endpoint, and a dashboard panel.
- Light/dark theming with no flash, an accessibility pass (landmarks, labels,
  focus states, keyboard-operable pickers and dialog, skip link, reduced-motion
  handling), and styled 404 and error pages.

### Fixed

- Login, site creation and goal creation read at most 4 KB, 16 KB and 16 KB
  of body and answer `413` past that. They buffered a body of any size, and
  login passed whatever password arrived to scrypt.
- `DELETE /api/goals/{id}` accepts only a plain decimal id: `1.0` or `0x10`
  no longer delete another goal, and an id past the int range is a `404`, not
  a `500`.
- The dashboard chart labels its hours and days in UTC, like the buckets it
  plots. It used the browser's time zone, so west of UTC every daily point sat
  under the previous day's label.
- The rollup job no longer prunes raw rows on a UTC day it has not finished.
  After a gap longer than about six days, a catch-up run used to delete the
  rest of the day it stopped in, and the next run overwrote that day's daily
  rollups with a partial count and lost its remaining hours.
- `POST /api/collect` stops reading a body once it passes 1024 bytes. A chunked
  request has no Content-Length, and the whole body used to be buffered before
  the size check ran.
- Changing `ADMIN_PASSWORD_HASH` or `ADMIN_EMAIL` now signs out every session
  issued under the old credentials. They used to stay valid for up to seven
  days unless `SESSION_SECRET` was rotated as well.
- Logout ends the session on the server (migration `0004_revoked_session`), so
  a copy of the cookie taken before logout is refused instead of working until
  it expires.
- A beacon or goal path holding a control character (such as U+0000, which
  Postgres text cannot store) is rejected with `400 invalid_payload`. It used
  to reach the insert and fail with a `500`.
- The test suite no longer runs against `DATABASE_URL` when
  `TEST_DATABASE_URL` is unset. It truncates every table, so following the
  README without that variable wiped the dev database; it now uses the
  documented `pulse_test` default, which `.env.example` also sets.
- Bot beacons are dropped before the ingest rate limit. A rendering crawler
  running the snippet from many addresses used to drain the site's bucket, and
  real visitors' pageviews were refused with `429` and lost.
- On single-page sites the snippet sends `document.referrer` with the landing
  pageview only. Every in-app navigation used to repeat it, so the top
  referrers list credited all of a visitor's later pageviews to the site they
  arrived from, while the same visit on a multi-page site counts them under
  "(direct)" (no external referrer).
- Login, logout and the site and goal write APIs refuse cross-origin browser
  requests with `403 origin_mismatch`. The session cookie is `SameSite=Lax`,
  which still sends it on a POST from a sibling subdomain, so a page on another
  subdomain of the same site could create or delete sites and goals as the
  signed-in admin. A request is accepted when its `Origin` matches `APP_URL` or
  the request's own `Host`; requests with no `Origin` and no `Sec-Fetch-Site`
  (curl, scripts) work as before. If a reverse proxy rewrites `Host`, make sure
  `APP_URL` is the address the dashboard is opened at.

### Changed

- The rollup job's daily recompute reads a day's raw pageviews once instead of
  five times: one statement with `GROUPING SETS` writes the totals and the
  page, referrer, country and device breakdowns. The rows written are the same
  (a test compares it with the old five queries on fixtures); on 400k raw rows
  a day's recompute went from about 9 s to about 5 s on a local Postgres 16.
- `POST /api/collect` caches site lookups in memory for 10 seconds (at most
  10,000 ids, unknown ids included), so a flood of beacons is not a database
  query per request before the rate limit can refuse it. Creating or deleting a
  site through the API updates the cache at once; with several app processes,
  the others pick a change up within 10 seconds, and a beacon for a site
  deleted in that window gets `403 unknown_site`.

### Documentation

- README with setup, run, and test instructions, design-decision rationale, and
  reproducible ingest and rollup benchmarks.
- `SECURITY.md` (privacy invariants, scope, deployment assumptions),
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull-request templates.
- The local Postgres `docker run` in the README and `CONTRIBUTING.md` publishes
  port 5432 on 127.0.0.1 only, since the example password is public. The README
  now describes the per-client ingest limit and the `revoked_session` table.

### Infrastructure

- GitHub Actions CI running typecheck, lint, test, and build against a
  `postgres:16` service container; grouped monthly Dependabot updates.
