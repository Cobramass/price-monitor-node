# Price & Stock Monitor — demo

A small, production-shaped **price / competitor monitoring** tool: it scrapes a product
catalogue on a schedule, delivers clean structured data (JSON + CSV), and — the part that
actually matters to a client — **tells you what changed since last time**: price moves,
stock flips, new and removed products.

This is a portfolio demo run against [`books.toscrape.com`](https://books.toscrape.com), a
sandbox built specifically for scraping practice (no terms-of-service or legal issues). The
same engine points at a real target by changing the URL builder and three CSS selectors in
`parsePage()`.

## What it demonstrates

The boring things that separate a one-off script from a deliverable you can charge monthly for:

| Concern | How it's handled |
|---|---|
| **Reliability** | Retry with exponential backoff, per-request timeout, real `User-Agent` |
| **Politeness** | Bounded concurrency (5 at a time) + a pause between batches — doesn't hammer the source |
| **Clean output** | Normalised schema → `data/catalog.json` and `data/catalog.csv` |
| **The actual product** | Change-detection diff between runs → `data/changes.json` (price/stock/new/removed) |
| **No silent failure** | A failed page is reported loudly; if coverage is partial the snapshot is **refused** rather than saved (a partial snapshot would poison the next diff with phantom "removed" items) |

## Run it

```bash
npm install
npm run scan      # run once = baseline; run again = change report vs the baseline
```

Output lands in `data/`:
- `catalog.json` — full clean snapshot (`{ scrapedAt, count, products[] }`)
- `catalog.csv` — same data, spreadsheet-ready
- `changes.json` — what moved since the previous run

### Example change report

```json
{
  "summary": "2 price · 1 stock · 1 new · 0 removed",
  "priceChanges": [
    { "title": "A Light in the Attic", "from": 56.77, "to": 51.77, "deltaPct": -8.81 }
  ],
  "stockChanges": [
    { "title": "Soumission", "from": "out_of_stock", "to": "in_stock" }
  ]
}
```

## Sample record

```json
{
  "id": "a-light-in-the-attic_1000",
  "title": "A Light in the Attic",
  "price": 51.77,
  "currency": "GBP",
  "inStock": true,
  "rating": 3,
  "url": "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html"
}
```

## Applying this to a real target

For a paying job the only things that change are:
1. **The target** — URL pattern + the 3 selectors (title / price / availability).
2. **Anti-bot handling** — if the real site blocks scrapers, swap `fetch` for a residential-proxy
   client or a headless browser. The retry/concurrency/diff scaffolding stays the same.
3. **Delivery** — JSON/CSV today; just as easily a Google Sheet, a webhook, an emailed report,
   or a tiny API endpoint, on a cron/n8n schedule.

Built by Matthew Daly — web-scraping & data-feed work, delivered done-for-you and async.
