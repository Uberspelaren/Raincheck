# Raincheck

Tio dagars väder – och med ett svep samma vy för förra veckan eller förra julen.

## Så använder du den

- **Huvudsidan** visar orten och tio smala dagrader: veckodag, datum, väder, max/min, nederbörd och vind.
- **Svep åt höger** på listan för att gå bakåt i tiden: kort svep = en vecka, långt svep = förra julafton.
  **Svep åt vänster** för att gå framåt: kort = en vecka, långt = tillbaka till idag. På datorn: ←/→ och Shift+←/→.
- **Tidslinjen** längst ner visar bara datum. Dra i den för att bläddra; listan följer direkt.
  Snabbknapparna: Nu, Förra veckan, Förra julen, Midsommar, Ett år sedan.
- **Tryck på en dag** för timme-för-timme (alla 24 timmar), is på sjön, snödjup ("Vit jul?") och skillnad mot det normala.
- **Den lilla pokalen ovanför listan, till höger,** visar rekord för orten sedan 1940: varmaste, kallaste, regnigaste, snöigaste och blåsigaste dagen och vitaste julafton. Tryck på en rad för att resa till den dagen.
- **Tryck på ortnamnet** för att söka ort, spara favoriter och ge dem egna namn (Hemma, Jobbet), använda din position eller byta tema.

Om en datakälla är nere fortsätter appen med nästa: Open-Meteo → MET Norway → sparad ögonblicksbild → det som finns sparat i telefonen. En liten rad överst säger när du ser reserv- eller sparad data.

Isuppskattningen är grov. Kontrollera alltid isen på plats.

---

## Developer notes (English)

Static site, no build step, no runtime dependencies. Deployed to GitHub Pages from `main`.

```bash
python3 -m http.server 8000         # or: npx serve .   then open http://localhost:8000/
npm test                            # unit tests + Playwright smoke test (node --test "test/*.test.mjs")
npm run test:unit                   # without the browser
npm run test:visual                 # every screen size with extreme data; screenshots in test-results/visual/
node scripts/snapshot.mjs           # build data/snapshots/*.json locally (needs network)
```

The smoke test needs Playwright with Chromium (`require("playwright")` must resolve); without it, it skips
itself. It never touches the network: every data request is answered from `test/fixtures/`, and the clock
is fixed at 2026-11-28 12:00 Stockholm time to match them. Screenshots land in `test-results/` (gitignored).
Never point tests at the live APIs: from shared cloud IPs Open-Meteo answers 429 (daily limit).

### Layout

| Path | What |
|---|---|
| `index.html`, `css/app.css` | the page; CSS taken from the approved `docs/mockup-v3.html` |
| `js/model.js` | pure: dates, landmarks, navigation, insights, ice, normals, validation, merge rules |
| `js/net.js` | fetch with 8 s timeout, one retry with backoff, no retry on 429 (15 min cool-down per host) |
| `js/providers/*.js` | Open-Meteo (forecast, archive, normals, geocoding), MET Norway, snapshot; all return the same day shape |
| `js/records.js` | pure: records chunks, top lists (one entry per event), validation of stored lists |
| `js/data.js` | the fallback chain and stale-while-revalidate; lays SMHI station values over past days |
| `js/stations.js`, `js/providers/smhi.js` | SMHI station data: station list, "just nu", per-station history (lazy, cached forever) |
| `js/pace.js` | runs long background work in short slices so the page never freezes |
| `js/cache.js` | IndexedDB (memory fallback when blocked) |
| `js/ui/*.js` | list, ribbon, day sheet, place panel, records sheet |
| `js/diag.js`, `js/ui/consent.js`, `worker/diag/` | anonymous diagnostics after a yes, and their receiver; see `docs/diagnostics.md` |
| `sw.js` | app shell offline, network first |
| `scripts/snapshot.mjs` | the scheduled snapshot job; reuses the app's providers and validator |
| `scripts/smhi-stations.mjs` | builds `data/smhi-stations.json` (all SMHI stations with their periods of record) |
| `places.json` | places the snapshot job covers (Stockholm by default) |

### Data sources and their terms

- **Open-Meteo** (primary): free for **non-commercial use only**, roughly 10 000 calls a day per IP, data
  CC BY 4.0 (attribution is in the place panel). A commercial use of this app needs an Open-Meteo API plan.
  Long archive ranges count as several calls; the app fetches history one month at a time, only for what is
  on screen, and keeps it forever in IndexedDB. The records sheet is the heaviest user: 18 five-year daily
  requests (up to about 2 300 counted calls) the first time it is opened for a place, then only the open
  five-year block once a week.
- **MET Norway** (fallback forecast): their [terms](https://api.met.no/doc/TermsOfService) require an
  identifying `User-Agent`. **A browser cannot set that header**, so requests from the app carry the
  browser's own User-Agent. To stay a good citizen the app only calls MET when Open-Meteo fails, and caches
  the result like any other forecast. The snapshot job (Node) does send
  `raincheck-snapshot/1.0 (+https://github.com/Uberspelaren/raincheck)`. If MET ever blocks browser traffic,
  the fallback still has the snapshot and the cache.
- **Snapshot**: `.github/workflows/snapshot.yml` runs every 3 hours, writes `data/snapshots/<slug>.json`
  (13 months daily + 10 days hourly + normals) and commits only when it changed, then redeploys Pages.
  When every source fails it keeps the previous file and exits 0.

- **SMHI metobs** (measured values, Sweden): open data, CC BY 4.0, no key, CORS open. Calls the app makes:
  - *Just nu* (today's day view): 4 `latest-hour` requests (temperature, wind, gust, direction for all
    stations, ~230 stations each), at most once per 10 minutes, shared by all places.
  - *Past days*: per parameter the nearest station within 30 km that reported it on that day (the next
    one, up to three, when the nearest has no value that day); per station and parameter one
    `latest-months` JSON for days up to ~140 days back (refreshed after 6 h) and, for days older than 100
    days, one `corrected-archive` CSV (daily parameters only, ~1–3 MB each, kept in IndexedDB, fetched
    again after 30 days or when a day after its last date is wanted). The hourly-temperature archive
    (~7 MB) is never fetched: older days show model hours. A 404 is stored as an empty series.
  - *Station list*: a same-origin file, `data/smhi-stations.json` (~290 KB), cached 24 h. SMHI's own
    parameter metadata is 0.7–1.7 MB per parameter, so the snapshot workflow rebuilds the file when it is
    older than 20 h (so about once a day, whatever hour the runs start).
  - The first failed SMHI request stops station fetching for that round, and that series (or the station
    list) is not asked for again for 10 minutes; the model values stay on screen.

### Setup once in GitHub

Settings → Pages → Source: **GitHub Actions**. The deploy workflow cannot switch this on with its own token.
To add a place to the snapshot, add `{ "slug", "name", "lat", "lon", "timezone" }` to `places.json`.
