# Raincheck: build plan

A weather app whose main feature is fast time travel: the normal 10-day forecast, and with one swipe the same view for last week or last Christmas. Built as a static site on GitHub Pages that runs itself with no server.

The approved UI is `docs/mockup-v3.html` (Henrik approved v3 on 2026-11-28). Open it in a browser; it runs on made-up data. The real app must look and behave like it.

## What the app does

### Main screen (fits one phone screen; the day list scrolls)
- Place name on top, with the date span of the ten days shown and a relative label ("Prognos 10 dagar", "för 11 månader sedan").
- **The days are one continuous list that scrolls up and down** (Henrik, 2026-11-28: "jag måste kunna scrolla upp och ner på dagarna för finjusteringen"). Exactly ten rows are in view; scrolling snaps one row per day with native momentum. The top visible row is the first of the ten days: the header, the ribbon needle and the chips follow it live. Only the rows in view (plus a buffer) are rendered. The page itself never scrolls.
- Ten slim day rows in view: weekday (Idag / Imorgon / Mån…), date, weather icon, max and min temperature with a small colour bar, precipitation in mm, wind in m/s.
- Rows for past days (measured) have a purple left edge and tint; today has an accent edge. Holiday rows (julafton, nyårsafton, midsommarafton, valborg) get a purple dot and the name appears in the header.
- **Swipe on the list**: finger to the right goes back in time. Short swipe = 7 days. Long swipe (past 42 % of the width, or a fast fling) = previous julafton. Finger to the left goes forward: short = 7 days, long = back to today. A label follows the finger and says where release will land; a thin meter shows the threshold.
- Keyboard: ←/→ one week, Shift+←/→ the big jump, ↑/↓ one day.

### Date ribbon (docked at the bottom, always visible)
- Only dates: day ticks, the day number on Mondays, month names, a marker for today, dots for holidays. No weather data in it. No rectangle.
- The coarse control (about 3 px per day); scrolling the list is the fine one. A centre needle marks the first of the ten days. Dragging or flinging the ribbon updates the list live. It must feel instant: no smooth-scroll animations on programmatic moves, one render per animation frame.
- Quick chips below: Nu, Förra veckan, Förra julen, Midsommar, Ett år sedan.

### Day view (tap a row)
- A sheet over the list: back button, the date as title, prev/next day arrows.
- **Swipe sideways = one day** (Henrik, 2026-12-26): finger to the left opens the next day, to the right the previous one, the same direction as on the list. The content follows the finger; vertical scroll is unaffected.
- One summary line: Idag/Uppmätt/Prognos badge, condition, max/min, total precipitation, relative date.
- **A dense hourly table like yr.no, all 24 hours visible without scrolling on a normal phone**: Tid, Väder (icon), Temp. (red above 0, blue at or below 0), Nedb. mm (blank when 0), Vind (byar) m/s with a direction arrow.
- Below the table: "Is på sjön" (days in a row with daily mean below 0, plus a rough ice estimate h ≈ 2.4·√(freezing degree days) cm with the warning "Kontrollera alltid isen på plats"), snow depth ("Vit jul?" on julafton), and the difference from normal for the date.
- The date ribbon stays visible and scrubs the open day; the quick chips hide.

### Records ("Rekord", Henrik 2026-11-28)
- Henrik: "en liten symbol då man kan se typ en topplista, varmaste/kallaste dagen. Snöigaste dagen regnigaste. Vitaste julen etc … man kan klicka och åka till det datumet … viktigt att dessa grejer ligger lite 'under' det man möter först."
- A small, quiet trophy button at the right end of the status line (between the header and the list; the header itself is unchanged) opens a sheet over everything (like the place panel). Nothing else on the main screen changes.
- Seven compact lists, five entries each: Varmaste dagen (daily max), Kallaste dagen (daily min), Regnigaste dagen (rain), Snöigaste dagen (new snow), Djupaste snön (snow depth, Henrik 2026-11-29), Vitaste julafton (snow depth on 24 Dec), Blåsigaste dagen (gusts). One entry per weather event: entries in a list are at least 7 days apart, and for Djupaste snön 120 days (one entry per winter).
- Snow depth in the records follows the day view's rule: the SMHI station value where a station within 30 km measured that day (same station choice, same quality rule), else ERA5. So a record and its day view show the same number.
- Rows are a little taller than the hourly table's: rank, value, date, "N år sedan". A tap closes the sheet, puts that day on top of the list and opens its day view.
- Range: 1940 (ERA5's first year) to about a week ago, from the Open-Meteo archive (daily values; see *Data*). The sheet says which years it covers and that it is model data.

### Place
- Default: the first time the app is opened each day it starts on the current position; a place picked by hand stays for the rest of that day. If geolocation is refused it is not asked for again (except from "Min position"); if refused or unavailable, use the last place, else Stockholm. Search by name with the Open-Meteo geocoding API. Remember the last place and a few favourites in localStorage. A favourite can be given an own name ("Hemma"), shown everywhere instead of the place name; its real name moves to the small line.

### Anonymous diagnostics (Henrik 2026-12-30)
- Henrik: "bara något som jag inte kan se men sen om du får diagnostiken så ser du liksom att oj här har vi gjort en miss", above all for iPads, iPhones and browsers he does not have.
- Asked once per device, off until a yes, a switch under Plats. Sends device type, browser, screen size, load time, errors, failed sources, rapid repeated taps and text that does not fit. Never an id, a place, a favourite or text from the screen. Receiver: a Cloudflare Worker with D1. The feature is off until its address is set. Everything about it is in `docs/diagnostics.md`.

### Language and look
- Swedish UI text. Fonts, colours, light/dark themes and layout as in the mockup.
- Mobile first (390 × ~700 px must fit the ten rows and the dock), works on desktop.

## Data

| Need | Primary source | Notes |
|---|---|---|
| Forecast, today and next 10 days, hourly + daily | `api.open-meteo.com/v1/forecast` | `past_days=92` also gives the last three months of recent history in the same call |
| History older than ~3 months | `archive-api.open-meteo.com/v1/archive` | ERA5-based, about 5 days behind; fetch by month, lazily, as the user travels |
| Place search | `geocoding-api.open-meteo.com/v1/search` | |
| Snow depth, wind gusts, direction | both APIs (`snow_depth`, `wind_gusts_10m`, `wind_direction_10m`) | |
| Measured values, Sweden (past days and "just nu") | SMHI metobs `opendata-download-metobs.smhi.se/api/version/1.0` | Nearest station within 30 km per parameter (daily max 20, min 19, precipitation 5, snow depth 8, mean 2; hourly values from `smhi.HOURLY`: temperature 1, precipitation 7, wind 4, gusts 21, direction 3, each from the nearest station that measures it, replacing the model's value hour by hour; precipitation needs the whole day and then also gives the day's total). "Just nu" from `latest-hour` of all stations (params 1, 4, 21, 3), only if < 2 h old. History per station: `latest-months` JSON (~4 months), older days from `corrected-archive` CSV. Station list: same-origin `data/smhi-stations.json`, rebuilt daily by the snapshot job. Outside Sweden, no station nearby or SMHI down: the Open-Meteo / ERA5 model values stay |
| Records (top lists) | `archive-api.open-meteo.com/v1/archive`, daily `temperature_2m_max/min`, `rain_sum`, `snowfall_sum`, `snow_depth_max`, `wind_gusts_10m_max`, 1940 → today − 6 | In the background a few seconds after the app has its forecast (and when the sheet opens). Five-year requests (about 80 kB, under the 8 s timeout), newest first, 20 s apart and at most 24 an hour and 36 a day across places (Open-Meteo allows about 600 counted calls a minute, 5 000 an hour, 10 000 a day per IP), and they go on after the sheet is closed; the sheet shows which years are still coming; each is reduced to short top lists and only those are stored. Finished five-year blocks are never fetched again; the open one is topped up weekly with only the days after its stored last day. In all up to about 2 300 counted Open-Meteo calls once per place. A failure stops the run and keeps the years already fetched |
| "Normal" for a date | mean of the same calendar day over the last 30 years from the archive, fetched once per place and cached | |

No API key. CORS is open (`access-control-allow-origin: *`, checked 2026-11-28 for Open-Meteo and SMHI metobs). The free tier is for non-commercial use and is limited per IP (about 10 000 calls a day), so batch requests and cache hard.

## Resilience: the app keeps working when a source fails (Henrik's requirement)

The app must never show an empty screen or a raw error because a data source is down, slow, rate-limited (429) or returns bad data. In order:

1. **Local cache first (IndexedDB).** Every fetched day is stored per place. Past days never change, so measured history is kept forever and never fetched twice. The forecast is cached with a timestamp and refreshed when older than 1 hour. The screen renders from cache immediately, then updates when fresh data arrives (stale-while-revalidate).
2. **Second forecast source: MET Norway** (`api.met.no/weatherapi/locationforecast/2.0/compact`, CORS open, checked 2026-11-28). Used when Open-Meteo forecast fails. Map its symbols, temperature, precipitation and wind to the same internal model. Their terms ask for an identifying User-Agent, which a browser cannot set; keep usage low (cache, fallback only) and note it in the README.
3. **Snapshot published with the site.** A scheduled GitHub Action (every 3 hours) fetches forecast and recent history for the places in `places.json` (Henrik's places, Stockholm by default) and commits `data/snapshots/<place>.json` with the last 13 months daily and the next 10 days hourly. The app reads it when both live sources fail. This is also how the app "collects data itself". The Action must not fail the deploy when a source is down; it keeps the previous snapshot.
4. **History fallback: SMHI open data** (`opendata-download-metobs.smhi.se`), daily temperature and precipitation from the nearest station, Sweden only. Optional, after 1–3 work; skip if CORS is not open.
5. **Degraded states in the UI**, in Swedish, never blocking: a small line such as "Visar sparad data från 14:20" or "Prognos från MET Norway", rows without data shown as "–" rather than missing, a retry when back online. The service worker caches the app shell so the app opens offline.
6. **Timeouts**: every fetch has a timeout (8 s) and at most one retry with backoff; a 429 is never retried in a loop.

Tests must cover each failure (500, 429, timeout, invalid JSON, network error) for each provider, and show that the screen still renders from the next layer.

## Architecture

- Plain HTML, CSS and JavaScript modules. No framework, no build step, no runtime dependencies. Dev-only: Node's built-in test runner and Playwright for one smoke test.
- `index.html`, `css/app.css`, `js/main.js` (wiring), `js/model.js` (pure: dates, landmarks, insights, ice, normals; no DOM, no fetch), `js/providers/*.js` (one per source, each returns the same internal shape), `js/data.js` (the fallback chain and cache), `js/cache.js` (IndexedDB), `js/ui/*.js` (list, ribbon, day sheet), `sw.js`, `manifest.webmanifest`.
- `.github/workflows/pages.yml`: deploy to GitHub Pages on push to `main`.
- `.github/workflows/snapshot.yml`: the scheduled snapshot job.
- `test/`: unit tests for `model.js` and the fallback chain with mocked `fetch`; Playwright smoke test against fixtures with no network, at 390 × 720.

## Security baseline (checked by the reviewer)

- A strict Content-Security-Policy meta tag: scripts and styles from self (and Google Fonts if used), `connect-src` limited to the data hosts above.
- Never put text from an API or from the user into `innerHTML` unescaped (place names come from geocoding). Prefer `textContent`.
- No secrets anywhere; none are needed.
- GitHub Actions: minimal `permissions`, third-party actions pinned to a commit SHA, no `pull_request_target`, the snapshot job validates the JSON it commits.
- Validate and clamp all API numbers before rendering; treat API responses as untrusted.

## Way of working

- A builder agent implements on a branch and opens a pull request. A reviewer agent reviews it with the Cloudflare security-audit skill in `.claude/skills/security-audit` (guidance mode, not the full audit workflow) plus `REVIEW.md`. The builder fixes, the reviewer re-checks, then Henrik merges.
- Keep `PLAN.md` the source of truth; record decisions in `DECISIONS.md`.
