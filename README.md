# Victoria Court Rentals

Find available pickleball and tennis courts across City of Victoria parks, and
double-check specific ones directly against the real booking system.

## Pages

- **`/`** (`index.html` + `app.js`) — landing page. Pick one park and every
  court there gets checked live, a few at a time, against the City's real
  booking system.
- **`/browse.html`** (`browse.js`) — browse every court across all parks and
  dates at once, filterable by sport/park/time. Faster, but backed by the
  City's public availability feed, which can occasionally miss real bookings.
- **`/verify.html`** — spot-check one specific court's live availability,
  linked to from `/browse.html`.

Filter state (sport, time range, selected park/date) is kept in the URL on
every page, so any view is shareable via a plain link.

## Architecture

Static site, no build step, no frontend framework — plain HTML/CSS/JS served
by Netlify, with two serverless functions as a thin proxy/cache in front of
the City's own APIs:

- `netlify/functions/courts.js` — proxies and caches the City's public
  availability feed (`/api/courts`).
- `netlify/functions/verify.js` — looks up one court's real-time availability
  directly from the City's live booking widget (`/api/verify`). See
  [`PLAN_verify_live_availability.md`](PLAN_verify_live_availability.md) for
  how this endpoint was reverse-engineered.
- `netlify/functions/vcc.js` — live session availability for the Victoria
  Conference Centre's indoor courts (`/api/vcc`). It's a PerfectMind
  "classes" calendar rather than a facility, so it isn't in the City feed;
  the landing page adds its four courts itself (see `public/lib/vcc.js`).

Logic shared across pages (time/date math, the shared-court merge logic,
sport/time URL params, a small concurrency pool) lives in `public/lib/` as
plain scripts that are also `require()`-able from Node — that's what makes
them unit-testable without a browser.

## Development

```bash
npm install   # also wires up the pre-push test hook, see below
npm run dev   # netlify dev - serves the site + functions locally
```

## Testing

```bash
npm test                  # runs the full suite (node's built-in test runner)
npm run capture-fixtures  # re-captures real API responses used as test fixtures
```

Tests mock `fetch` using real data captured from the City's APIs (see
`test/fixtures/`) rather than hand-written fixtures. `npm install` configures
a `pre-push` git hook (`.githooks/pre-push`) that runs the suite before every
push.
