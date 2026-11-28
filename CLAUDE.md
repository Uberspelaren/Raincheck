# Raincheck

Weather app with swipe-based time travel. Static site on GitHub Pages, no server, no API keys.

- `PLAN.md` is the spec: UI, data sources, the resilience/fallback chain and the security baseline. Read it first.
- `docs/mockup-v3.html` is the approved UI. Match it.
- `REVIEW.md` is what every pull request is reviewed against.
- `.claude/skills/security-audit/` is Cloudflare's security-audit skill (MIT, from github.com/cloudflare/security-audit-skill at c1c8a8c). The reviewer uses it in guidance mode.
- `DECISIONS.md`: add decisions and dead ends, never delete.

Henrik writes Swedish; the UI is Swedish. Code, comments and docs are English.

## Run

```bash
npx serve .            # or: python3 -m http.server 8000
npm test               # = node --test "test/*.test.mjs" (Node 22 does not run a bare directory)
```

Note: from the cloud sessions' shared IP, Open-Meteo can answer 429 (daily limit). Tests must use fixtures, never the live API.
