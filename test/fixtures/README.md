# Fixtures

Real responses, fetched once on 2026-11-28 around 15:00 Stockholm time (the smoke test fixes the clock there):

- `openmeteo-forecast.json` – `/v1/forecast` for Stockholm with the app's exact parameters (`past_days=92`, `forecast_days=11`, `timezone=auto`).
- `openmeteo-archive-2025-11.json`, `openmeteo-archive-2025-12.json` – `/v1/archive`, one month each, hourly + daily.
- `openmeteo-geocoding-uppsala.json` – `/v1/search?name=Uppsala`.
- `met-compact.json` – MET Norway `locationforecast/2.0/compact`.
- `openmeteo-429.json` – the body Open-Meteo sends with a 429.

- `openmeteo-records-stockholm.json` – `/v1/archive` daily values for the records (`temperature_2m_max/min`, `rain_sum`, `snowfall_sum`, `snow_depth_max`, `wind_gusts_10m_max`, `wind_speed_unit=ms`), Stockholm 1940-01-01..2026-11-21, fetched 2026-11-28 and cut to the top 12 of each category, every 24 Dec, 31 Dec and 1 Jul, and the last day. Sliced per five-year request like the months.

Built by hand in the same shape (Open-Meteo answered 429 by then):

- `openmeteo-archive-2026-01.json` – January 2026, plausible synthetic values.
- `openmeteo-normals.json` – three years of `temperature_2m_mean` (a real normals request covers 30).
- `snapshot-stockholm.json` – output of `buildSnapshot()` in `scripts/snapshot.mjs` run over the fixtures above.

`test/helpers/fixtures.mjs` maps any data URL to these files and slices archive responses to the requested dates.

Derived:

- `openmeteo-forecast-no-future.json` – the forecast fixture with every value from 2026-11-28 on set to `null`: a 200 that has history but no forecast.

## smhi/

Real SMHI metobs answers, fetched 2026-11-28 (unless noted):

- `latest-hour-{1,3,4,21}.json`: all stations, latest hour (15:00 UTC). Tests that use them set the clock to 2026-11-28 15:20 UTC.
- `98230-<p>-latest-months.json`: Stockholm-Observatoriekullen A, parameters 1, 2, 5, 8, 19, 20.
- `98230-<p>-corrected-archive.csv`: the same station, daily parameters, cut to the header, the first 4 data rows and 2025-10-01..2026-07-31.
- `98210-8-corrected-archive.csv`: Stockholm-Observatoriekullen (the older station at the same place), snow depth, fetched 2026-11-29 and cut to the header and Feb 1979, Dec 1981, Dec 2010 and Dec 2012–Jan 2013 (2012-12-24: 0.40 m, G; 1979 and 1981: Y, so not used).
- `parameter-<p>.json`: parameter metadata trimmed to stations near Stockholm; `stations.json` is the station list built from them by `scripts/smhi-stations.mjs`.

Any other station id answers 404.
