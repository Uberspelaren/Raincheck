# Review checklist

The reviewer goes through every point for each pull request and reports pass / fail with file and line. A fail on Security or Resilience blocks the merge.

## 1. Matches the approved UI (`docs/mockup-v3.html`)
- Ten day rows fit at 390 × 720 with the dock, no page scroll.
- The day list scrolls vertically: exactly ten rows in view, one row = one day (snapped, native momentum), the top row is the anchor and the header, needle and chips follow; virtual rendering; programmatic jumps are instant.
- The ribbon is the coarse control (about 3 px per day) and moves the list live.
- Short swipe = 7 days, long swipe = previous julafton, left swipe forward; drag label and meter shown.
- Date ribbon shows only dates, no rectangle, follows instantly.
- Day view: all 24 hourly rows visible before scrolling at 390 × 720; columns Tid, Väder, Temp., Nedb. mm, Vind (byar) m/s with arrow. A sideways swipe moves one day; vertical scroll still works.
- Swedish text, light and dark themes.
- `npm run test:visual` passes: no overlap or clipping at 360/390/430 px phones, iPad portrait and landscape, and desktop, with extreme data. Look at the screenshots in `test-results/visual/` for anything the check cannot judge (balance, alignment).

## 2. Resilience (Henrik's requirement, see PLAN.md)
- Renders from the IndexedDB cache before the network answers.
- Each provider handles 500, 429, timeout, invalid JSON and network error, and the chain falls through to the next layer: Open-Meteo → MET Norway → snapshot → cached data.
- Tests prove each of those paths.
- The UI says when it shows saved or fallback data, and never shows an empty screen or a raw error.
- No retry loops on 429; every fetch has a timeout.
- The service worker serves the app shell offline.
- The snapshot Action keeps the previous snapshot when a source fails and never breaks the deploy.

## 3. Security (Cloudflare security-audit skill, guidance mode)
- Load `.claude/skills/security-audit/SKILL.md` and apply `CLIENT-SIDE.md`, `SUPPLY-CHAIN-AND-RELEASE.md` and `CLOUD-AND-DEPLOYMENT.md` to the diff.
- CSP present and tight; no unescaped external text in `innerHTML`; no `eval`/`new Function`.
- API data validated and clamped before use.
- Workflows: minimal permissions, actions pinned by SHA, no secrets, no `pull_request_target`, committed JSON validated.
- No secrets or personal data in the repo.
- Diagnostics (`js/diag.js`, `worker/diag/`): nothing collected or sent before a yes; no id, place, favourite, coordinate or screen text in a report; a new field is added to the text under Plats and to `docs/diagnostics.md`.

## 4. Correctness
- Dates are handled in the place's time zone (use the API's `timezone=auto` and `utc_offset_seconds`), including around DST changes and the new year.
- Midsommarafton is the Friday between 19 and 25 June.
- Unit tests and the Playwright smoke test pass.
