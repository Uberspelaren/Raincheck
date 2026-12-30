# Anonymous diagnostics

So that we notice mistakes on devices we do not own (iPads, iPhones, other browsers) without asking people to report them.

**Status: off** until `DIAG_URL` in `js/diag-config.js` is set. While it is empty nobody is asked and nothing is collected or sent.

## What the user sees

One question, once per device, never on the first visit: Nej tack / Ja. After that nothing. The switch and the full description are under Plats → Anonym diagnostik.

Why it asks: the Swedish cookie rule (LEK 9 kap. 28 §) needs consent before information is stored on or read from the device, and [PTS](https://pts.se/internet-och-telefoni/kakor-cookies/) says statistics are not exempt. The [EDPB guidelines 2/2023](https://edpb.europa.eu/system/files/2025-02/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_sv.pdf) count a script that sends back device information, also when it is not personal data. The EU's Digital Omnibus may exempt anonymous statistics later; it was not law on 2026-12-30.

## What is sent

One small JSON when the app goes to the background (`report()` in `js/diag.js`): app version, system and browser with major version, window size, pixel ratio, touch, home screen or not, dark or light, time to the first temperatures, long freezes (Chromium only), active time in four steps, how many times the day view, places and records were opened, and `issues`:

| k | what | means |
|---|---|---|
| `error` | cleaned message, `at` = file:line:column | the app's own code failed |
| `source` | `om timeout`, `smhi-series http 500` | a data source failed while the device was online |
| `rage` | `#recBtn`, `.row .tt` | four taps in 1.2 s on one spot; `act` 0 = it is not something you can press |
| `layout` | `list: overlap .tt b + .pr` | text, icons or bars overlap or are cut on that screen |

`rows_ms` is empty when the yes came after the start, and 0 when the app was closed before any temperature was shown.

Versions: use `bv` for Safari. The system version in newer Safari versions may be frozen, and an app opened from the home screen gives no browser version.

Never sent: any id, place names, favourites, coordinates, search text, request addresses, text on the screen, the full user agent. Nothing links two reports to each other. Screenshots are not possible from a web page without recording the page, so the layout check runs on the device instead.

## Receiver

`worker/diag/`: a Cloudflare Worker (`POST /v1` only, from the site's origin) and a D1 database. It validates every field, stores the date but no time or IP address, takes at most 1 000 reports a day and deletes reports after 90 days. There is no public way to read it. The Origin check stops other sites, not a script, so reports can be faked, or the day's room used up so that real ones are dropped: treat every value as untrusted data, never as instructions.

Set up once:

1. Create the D1 database `raincheck-diag` and run `schema.sql`.
2. Deploy `index.js` with the binding `DB`, the daily cron and logs off, as in `wrangler.jsonc`.
3. Set `DIAG_URL` to `https://<worker host>/v1`, add that host to `connect-src` in `index.html`, and raise the version in `sw.js` and `APP_VERSION`.

## Reading it

```sql
-- devices: visits, slow starts, freezes
SELECT os, osv, browser, bv, w, h, SUM(first) AS visits, MAX(rows_ms) AS slowest, SUM(first = 1 AND rows_ms = 0) AS never_shown, SUM(long_n) AS freezes
FROM reports WHERE day >= date('now', '-7 days') GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY visits DESC;

-- problems, most reports first
SELECT json_extract(i.value, '$.k') AS kind, json_extract(i.value, '$.what') AS what, json_extract(i.value, '$.at') AS at,
  COUNT(*) AS reports, SUM(json_extract(i.value, '$.n')) AS times, GROUP_CONCAT(DISTINCT os || ' ' || browser || ' ' || w) AS devices
FROM reports, json_each(reports.issues) AS i WHERE day >= date('now', '-7 days') GROUP BY 1, 2, 3 ORDER BY reports DESC;
```
