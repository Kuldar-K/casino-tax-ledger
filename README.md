# Casino Tax Ledger — MVP

Free, 100% client-side tool that turns a Stake / Stake.us bet archive (or any CSV) into an IRS-style win/loss statement, a 2026 90% gambling-loss-cap estimate, and a Koinly-ready CSV. Target route: `https://cryptogambling.best/tools/casino-tax-ledger/`.

## Layout

```
dist/                 the whole deployable site (upload these 5 files as-is)
  index.html          markup, on-page SEO copy, JSON-LD (SoftwareApplication + FAQPage + HowTo)
  styles.css          dark/light theme, responsive, print stylesheet
  parsers.js          shared parser + tax engine + sample generator (browser <script>, worker, Node)
  worker.js           Web Worker: decompress + parse (importScripts('parsers.js'))
  app.js              UI controller, state, IndexedDB, exports, print
test/
  gen.mjs             deterministic 52,000-row fixture generator (.json, .json.gz, 3 zips, CSVs)
  run-tests.mjs       automated verification (142 assertions)
  test-output.txt     last full test run
package.json          npm test / npm run gen / npm run serve
LICENSE               MIT
```

Generated fixtures (`test/data/`) and QA artefacts are git-ignored and rebuilt by `npm test`.

## Run locally

```
npm test                 # regenerates fixtures and runs 142 assertions
npm run serve            # http://127.0.0.1:8765/
```

## Deploy (when approved)

Copy the contents of `dist/` to the route directory. No build step, no env vars, no server code.
Recommended CSP (the page is compatible with it):

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
connect-src 'self'; worker-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

No external fonts, no analytics, no inline event handlers. The only inline `<script>` is `type="application/ld+json"` (data, not executed).

## Data the tool reads

- Stake / Stake.us Game Archive: array of `{ id, store_id, user_id, data: { id, gameName, amount, payout, createdAt, currency } }`
- Rainbet CSV export (`rainbet.com/bets` -> Export as CSV) and any CSV whose headers include date, wager/bet amount and payout
- `.json.gz` via native `DecompressionStream('gzip')`; `.zip` via a built-in reader (stored + deflate, using `DecompressionStream('deflate-raw')` with a pure-JS fallback); `.zip` may contain `.json` and `.json.gz` entries

## Guarantees enforced in code and tests

- Strict dedupe on bet id across files and across separate uploads
- Every figure grouped by `(calendar year, currency)`; currencies are never summed
- Stake.us `GC` excluded by default (toggle); `SC` kept
- Session method (30 / 60 min / daily UTC, never crossing a year) and per-bet method, both always computed
- 2026: deductible = min(0.90 x gross losses, gross winnings); 2025: min(losses, winnings); phantom-tax flag when net <= 0 and 2026 taxable > 0
- Exports: Koinly Universal CSV (headers verified against Koinly's live template; standard mode tags every row `realized gain`, which Koinly maps to Realized P&L; tax-free mode tags losses `lost` and leaves wins untagged), session/per-bet detail CSV, printable statement, plain-text summary
- Zero network requests after page load (fetch/XHR patched and counted; shown in the UI)

## License

MIT (c) 2026 Kuldar-K — see [LICENSE](LICENSE).
