# Decisions

- 2026-11-28: Static GitHub Pages site, no server (Henrik). Cloudflare Worker only if static fails.
- 2026-11-28: Open-Meteo is the primary source; MET Norway, a committed snapshot and the local cache are the fallbacks (Henrik asked for a fallback plan).
- 2026-11-28: UI approved as docs/mockup-v3.html (Henrik).
- 2026-11-28: Self-hosted fonts (Familjen Grotesk, IBM Plex Mono, OFL, in `fonts/`) instead of Google Fonts: the CSP can stay `'self'` only, no visitor IP goes to Google, and the fonts work offline.
- 2026-11-28: A day is a place-local calendar date held as a UTC day number; the place's IANA time zone (Open-Meteo `timezone=auto`, else geocoding, else the browser) only decides which date and hour it is "now". Fixed `utc_offset_seconds` is the fallback when the zone is unknown.
- 2026-11-28: Normals come from the snapshot when the place has one, else from one 30-year archive request (`temperature_2m_mean`, smoothed ±3 days) per place, cached forever. That request is heavy in Open-Meteo's call weighting, so it is made once per place and only when the day view is opened.
- 2026-11-28: Merge rule for a day from several sources: for past days archive > forecast > snapshot > MET, newer wins on a tie; for today and the future the newest fetch wins. An empty day never replaces data.
- 2026-11-28: History is fetched by calendar month only for days older than today − 90 (the forecast's `past_days=92` covers the rest). A month whose last day is older than the ERA5 lag is marked done and never fetched again.
- 2026-11-28: A 429 starts a 15-minute cool-down for that host in `net.js`; nothing retries a 429. Timeouts, network errors and 5xx get one retry with backoff; invalid JSON and other 4xx none.
- 2026-11-28: MET Norway compact has no gusts; the day view shows wind without "(byar)" and the source line says so. MET's 6-hour steps after ~2.5 days leave other hours as "–".
- 2026-11-28: The ribbon draws only the visible window onto a viewport-wide sticky canvas, so it can reach back to 1940 (ERA5 start) without a huge canvas.
- 2026-11-28: Wind arrows point where the wind blows to (like yr.no), `rotate(dir + 180°)`; the mockup rotated by `dir`. The arrow's label says where it comes from ("från SV").
- 2026-11-28: Snapshot commits are made with GITHUB_TOKEN, which does not trigger other workflows, so `snapshot.yml` calls `pages.yml` (workflow_call) when it committed.
- 2026-11-28: The snapshot file currently committed was built from MET Norway only (Open-Meteo answered 429 from the build machine). The first scheduled run fills in history and normals.
- 2026-11-28: SMHI (optional step 4 in PLAN.md) is not built. The archive and the snapshot cover history; revisit if both prove unreliable.
- 2026-11-28 (dead end): `node --test test/` does not run a directory on Node 22; use `npm test` (`node --test "test/*.test.mjs"`).
