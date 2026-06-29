#!/usr/bin/env node
/**
 * Price & stock monitor — portfolio demo.
 *
 * Demonstrates the production shape of a real "competitor / price monitoring"
 * gig deliverable:
 *   - polite, resilient fetching (retry + exponential backoff, bounded concurrency,
 *     a real User-Agent, rate-limit pause between batches)
 *   - clean, normalised schema out (JSON + CSV)
 *   - change-detection: diffs this run against the previous snapshot and emits a
 *     human-readable "what changed" report (price moves, stock flips, new/removed items)
 *
 * Target: https://books.toscrape.com — a sandbox built *explicitly* for scraping
 * practice (no ToS/legal exposure). The same engine points at a real client target
 * by swapping the URL builder + the three CSS selectors in parsePage().
 *
 * Run it twice to see change-detection fire (edit data/catalog.json between runs to
 * simulate a price/stock change, or just re-run after the source updates).
 *
 * Zero config, one dependency (cheerio). Node 18+ (uses built-in fetch).
 */

import { load } from "cheerio";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");

const CONFIG = {
  baseUrl: "https://books.toscrape.com/catalogue/page-{n}.html",
  maxPages: 50,          // full catalogue is 50 pages (~1000 items)
  concurrency: 5,        // be a good citizen — small parallel batches
  pauseMsBetweenBatches: 400,
  maxRetries: 3,
  userAgent:
    "Mozilla/5.0 (compatible; PriceMonitorDemo/1.0; +https://github.com/Cobramass)",
  timeoutMs: 15000,
};

const STAR_WORDS = { One: 1, Two: 2, Three: 3, Four: 4, Five: 5 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch a URL with timeout, retry and exponential backoff. Returns HTML or throws. */
async function fetchWithRetry(url, attempt = 1) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": CONFIG.userAgent, Accept: "text/html" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    if (attempt >= CONFIG.maxRetries) {
      throw new Error(`Failed ${url} after ${attempt} attempts: ${err.message}`);
    }
    const backoff = 500 * 2 ** (attempt - 1);
    console.warn(`  retry ${attempt}/${CONFIG.maxRetries} for ${url} (${err.message}) — waiting ${backoff}ms`);
    await sleep(backoff);
    return fetchWithRetry(url, attempt + 1);
  } finally {
    clearTimeout(timer);
  }
}

/** Parse one catalogue page into normalised product records. */
function parsePage(html) {
  const $ = load(html);
  const items = [];
  $("article.product_pod").each((_, el) => {
    const $el = $(el);
    const title = $el.find("h3 a").attr("title")?.trim() || null;
    const href = $el.find("h3 a").attr("href") ?? "";
    // stable id so we can diff across runs even if titles repeat
    const slug = href.split("/").slice(-2, -1)[0] || null;
    const id = slug || title;
    if (!id) {
      // a record with no identity can't be diffed — drop it LOUDLY, never emit a null/colliding key
      console.warn("  skipped a product with no id or title (selector drift?)");
      return;
    }

    const priceText = $el.find(".price_color").text().trim(); // e.g. "£51.77"
    let price = null;
    if (priceText) {
      const n = Number(priceText.replace(/[^0-9.]/g, ""));
      if (Number.isFinite(n)) price = n;
      else console.warn(`  unparseable price "${priceText}" for ${id} — stored as null`);
    }

    const availability = $el.find(".instock.availability").text().trim();
    const inStock = availability ? /in stock/i.test(availability) : null; // empty = unknown, NOT false

    const ratingClass = $el.find("p.star-rating").attr("class") ?? "";
    const ratingWord = ratingClass.replace("star-rating", "").trim();

    items.push({
      id,
      title,
      price,
      currency: "GBP",
      inStock,
      rating: STAR_WORDS[ratingWord] ?? null,
      url: new URL(href.replace(/^(\.\.\/)+/, ""), "https://books.toscrape.com/catalogue/").href,
    });
  });
  return items;
}

/** Run async tasks with bounded concurrency + a polite pause between batches. */
async function runBatched(tasks, size, pauseMs) {
  const out = [];
  for (let i = 0; i < tasks.length; i += size) {
    const batch = tasks.slice(i, i + size);
    // allSettled so one un-caught task can't abort the whole batch — isolation is structural, not by convention
    const settled = await Promise.allSettled(batch.map((t) => t()));
    for (const s of settled) {
      if (s.status === "fulfilled") out.push(s.value);
      else { console.error(`  task error: ${s.reason?.message ?? s.reason}`); out.push(null); }
    }
    if (i + size < tasks.length) await sleep(pauseMs);
  }
  return out;
}

/** Diff two snapshots keyed by id → {added, removed, priceChanges, stockChanges}. */
function diffSnapshots(prev, curr) {
  const prevById = new Map(prev.map((p) => [p.id, p]));
  const currById = new Map(curr.map((p) => [p.id, p]));

  const added = curr.filter((c) => !prevById.has(c.id)).map((c) => ({ id: c.id, title: c.title, price: c.price }));
  const removed = prev.filter((p) => !currById.has(p.id)).map((p) => ({ id: p.id, title: p.title }));

  const priceChanges = [];
  const stockChanges = [];
  for (const c of curr) {
    const p = prevById.get(c.id);
    if (!p) continue;
    if (Number.isFinite(p.price) && Number.isFinite(c.price) && p.price !== c.price) {
      priceChanges.push({
        id: c.id, title: c.title,
        from: p.price, to: c.price,
        deltaPct: Number((((c.price - p.price) / p.price) * 100).toFixed(2)),
      });
    }
    // only report a stock flip when BOTH states are known booleans — never on unknown (null)
    if (typeof p.inStock === "boolean" && typeof c.inStock === "boolean" && p.inStock !== c.inStock) {
      stockChanges.push({ id: c.id, title: c.title, from: p.inStock ? "in_stock" : "out_of_stock", to: c.inStock ? "in_stock" : "out_of_stock" });
    }
  }
  return { added, removed, priceChanges, stockChanges };
}

function toCsv(rows) {
  if (!rows.length) return "";
  const cols = ["id", "title", "price", "currency", "inStock", "rating", "url"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`[price-monitor] scan started ${startedAt}`);
  await mkdir(DATA_DIR, { recursive: true });

  const pageTasks = [];
  for (let n = 1; n <= CONFIG.maxPages; n++) {
    const url = CONFIG.baseUrl.replace("{n}", String(n));
    pageTasks.push(async () => {
      try {
        const html = await fetchWithRetry(url);
        const items = parsePage(html);
        process.stdout.write(`  page ${n}: ${items.length} items\r`);
        return items;
      } catch (err) {
        // Loud, not silent: a failed page is reported, not swallowed as "0 items".
        console.error(`\n  PAGE ${n} FAILED: ${err.message}`);
        return null; // sentinel — filtered + counted below
      }
    });
  }

  const pageResults = await runBatched(pageTasks, CONFIG.concurrency, CONFIG.pauseMsBetweenBatches);
  const failedPages = pageResults.filter((r) => r === null).length;
  const catalog = pageResults.filter(Boolean).flat();

  // Guard rail: refuse to emit a "clean" snapshot if coverage is partial — that would
  // silently corrupt the change-detection on the next run (phantom "removed" items).
  if (failedPages > 0) {
    console.error(`\n[price-monitor] PARTIAL COVERAGE: ${failedPages}/${CONFIG.maxPages} pages failed — snapshot NOT saved (would poison the diff). Re-run.`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n[price-monitor] scraped ${catalog.length} products across ${CONFIG.maxPages} pages`);

  // Change-detection vs previous snapshot
  const snapshotPath = path.join(DATA_DIR, "catalog.json");
  if (existsSync(snapshotPath)) {
    try {
      const prev = JSON.parse(await readFile(snapshotPath, "utf8"));
      const changes = diffSnapshots(prev.products ?? prev, catalog);
      const summary = `${changes.priceChanges.length} price · ${changes.stockChanges.length} stock · ${changes.added.length} new · ${changes.removed.length} removed`;
      await writeFile(path.join(DATA_DIR, "changes.json"), JSON.stringify({ comparedAt: startedAt, summary, ...changes }, null, 2));
      console.log(`[price-monitor] changes vs last run: ${summary}  ->  data/changes.json`);
    } catch (err) {
      console.error(`[price-monitor] could not diff previous snapshot: ${err.message}`);
      // the diff IS the product on a scheduled run — make a swallowed diff detectable downstream (cron/n8n)
      await writeFile(
        path.join(DATA_DIR, "changes.json"),
        JSON.stringify({ comparedAt: startedAt, error: `previous snapshot unreadable, diff skipped: ${err.message}` }, null, 2)
      );
      process.exitCode = 1;
    }
  } else {
    console.log("[price-monitor] no previous snapshot — this run is the baseline.");
  }

  // Persist clean outputs
  await writeFile(snapshotPath, JSON.stringify({ scrapedAt: startedAt, count: catalog.length, products: catalog }, null, 2));
  await writeFile(path.join(DATA_DIR, "catalog.csv"), toCsv(catalog));
  console.log(`[price-monitor] wrote data/catalog.json + data/catalog.csv  (done)`);
}

main().catch((err) => {
  console.error(`[price-monitor] fatal: ${err.message}`);
  process.exitCode = 1;
});
