// src/lib/discovery/spider-lifecycle.ts
//
// Living Spider Lifecycle (Vercel cron, every 15 minutes). NEVER run on the owner's laptop.
//
// Each firing is a fresh generation of spiders:
//   - Unfinished pagination from earlier runs (crawl_frontier) is finished first (Rule 12).
//   - Then ONE due source at a time: discovery-phase sources (new / spawned) before monthly recrawls.
//   - Crawl it through the fetch layer (src/lib/events/crawl/fetch.ts); follow its own pagination.
//   - Ingest its events through publishEvent() (ingestCrawledEvents). Venues / performers / organizers named by
//     the page are recorded and spawned as new spiders WHATEVER the event's publish outcome (spider repair
//     2026-11-10: rejected events used to drop their venues, which starved the cascade).
//   - Same-site listing pages (hubs) are spawned; single-event detail pages are not (they are read for data).
//   - Owner rule: only pages that produced current/future events or venues spawn anything. Pages with neither
//     go to `spider_problem_queue` (status 'problem'); that queue decides pruning, not the crawler.
//   - No caps on events / emails / sub-pages (GEMINI.md Rule 10). No pruning for low yield.
//   - The spider dies; the next due source (often a freshly spawned one) is picked up next.
//   - A job that is started is always finished. No new job is started once the start window closes.
//
// Location: a crawl is called with the URL only. Events carry only the location their page states, or the
// venue's own stated address on its own site (owner decision 2026-11-10, verified by resolveLocation()).
// The source row's city/state is never passed down; spawned sources get city_name/state_name NULL.
//
// $0 Google: this engine NEVER calls Gemini or Google Search Grounding. Entities with no URL on the page are
// recorded in `spider_lookup_needed`.
//
// No hardcoded sites. Seeds live in the `sources` table.

import { sql } from "@vercel/postgres";
import { crawlUrl, ingestCrawledEvents, type UrlCrawlResult } from "@/lib/events/crawl";
import { canonicalUrl, isCombinatorialFilterUrl, pagingInfo } from "@/lib/events/crawl/discover";
import { isValidCalendarSourceUrl } from "@/lib/events/crawl/helpers";
import { spawnSource } from "@/lib/events/crawl/ingest";
import { looksLikeStreetAddress, type VenueVerifier } from "@/lib/events/crawl/venueLocation";
import { resolveLocation } from "@/lib/events/location/resolveLocation";
import { resolveCandidatesBatch, isResolvableEntity } from "./entity-resolver";

export type LifecycleStats = {
  sourcesCrawled: number;
  sourcesFailed: number;
  frontierPagesCrawled: number;
  eventsFound: number;
  eventsIngested: number;
  newEntities: number;
  /** Same-site hub pages registered as new sources. */
  subPagesSpawned: number;
  /** Venue / performer / organizer URLs registered as new sources by ingest. */
  entitySourcesSpawned: number;
  emailsIngested: number;
  lookupsNeeded: number;
  problemsQueued: number;
  /** publishEvent() outcomes: published / pending_review / rejected / duplicate / retry / error. */
  outcomes: Record<string, number>;
  /** publishEvent() outcomes per handler / strategy. */
  handlerOutcomes: Record<string, Record<string, number>>;
  fetchStatus: Record<string, number>;
  log: string[];
  hasMoreCascade?: boolean;
};

const DEFAULT_INTERVAL_DAYS = 30; // all new spiders run monthly unless otherwise directed
const MAX_FAILS = 5; // failed task rule: retry in 1h, drop after 5 failures
const HORIZON_MONTHS = 12; // owner: events calendar scale is 12 months ahead (all source types)

export async function ensureLifecycleSchema() {
  // Columns / tables are created by scripts/migrations/2026-11-10_spider_repair.sql. These guards keep an
  // un-migrated database from failing the cron outright.
  await sql.query(`ALTER TABLE sources ADD COLUMN IF NOT EXISTS fail_count INT NOT NULL DEFAULT 0`);
  await sql.query(`ALTER TABLE sources ADD COLUMN IF NOT EXISTS last_error TEXT`);
  await sql.query(`
    CREATE TABLE IF NOT EXISTS spider_lookup_needed (
      id SERIAL PRIMARY KEY,
      entity_name TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      city_name TEXT,
      state_name TEXT,
      found_on_source_id INT,
      found_on_url TEXT,
      sample_event_title TEXT,
      times_seen INT NOT NULL DEFAULT 1,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (entity_type, entity_name, city_name)
    )`);
}

type SourceRow = {
  id: number; url: string; name: string | null; scrape_interval_days: number | null; scrape_horizon_months: number | null; fail_count: number;
  parent_source_id: number | null; root_source_id: number | null; depth: number | null;
};

/** Claim a cohort of due sources for this generation (discovery first), strictly 1 spider per unique domain. */
async function claimDueSources(limit: number): Promise<SourceRow[]> {
  const { rows } = await sql.query(
    `WITH due_candidates AS (
       SELECT id,
              ROW_NUMBER() OVER (
                PARTITION BY regexp_replace(lower(substring(url from 'https?://([^/:]+)')), '^www\\.', '')
                ORDER BY (phase = 'priority') DESC NULLS LAST,
                         (phase = 'discovery') DESC NULLS LAST,
                         (last_scraped_at IS NULL) DESC,
                         next_scrape_due ASC NULLS FIRST
              ) AS domain_rn
       FROM sources
       WHERE status = 'active'
         AND url LIKE 'http%'
         AND (source_type IS NULL OR source_type != 'yardsale_aggregator')
         AND (next_scrape_due IS NULL OR next_scrape_due <= NOW())
         AND url NOT LIKE 'https://www.-%' AND url NOT LIKE 'http://www.-%'
         AND url NOT LIKE 'https://-%' AND url NOT LIKE 'http://-%'
     ),
     batch AS (
       SELECT id FROM due_candidates
       WHERE domain_rn = 1
       LIMIT $1
     )
     UPDATE sources s
     SET next_scrape_due = NOW() + interval '30 minutes', updated_at = NOW()
     FROM batch
     WHERE s.id = batch.id
       AND (s.next_scrape_due IS NULL OR s.next_scrape_due <= NOW())
     RETURNING s.id, s.url, s.name, s.scrape_interval_days, s.scrape_horizon_months, s.fail_count, s.parent_source_id, s.root_source_id, s.depth`,
    [limit]
  );
  return rows as SourceRow[];
}

/** Claim unfinished pagination pages left over by earlier runs (index-bounded via crawl_frontier_pending_idx). */
async function claimFrontierPages(limit: number): Promise<{ id: number; source_id: number; url: string; attempts: number }[]> {
  // Fast bounded recovery for any rows stranded in 'running' from a crashed worker (>30 min old).
  await sql.query(
    `UPDATE crawl_frontier
     SET status = 'pending', updated_at = NOW()
     WHERE id IN (
       SELECT id FROM crawl_frontier
       WHERE status = 'running' AND updated_at < NOW() - interval '30 minutes'
       LIMIT 100
     )`
  );

  // Pull a bounded slice of newest pending rows using the (status, created_at) btree index so this
  // stays <100ms even if crawl_frontier grows large, then deduplicate 1 active page per domain.
  const scanWindow = Math.max(limit * 200, 15000);
  const { rows } = await sql.query(
    `WITH raw_pending AS (
       SELECT id, url, created_at, attempts
       FROM crawl_frontier
       WHERE status = 'pending'
       ORDER BY created_at DESC
       LIMIT $3
     ),
     candidates AS (
       SELECT id,
              ROW_NUMBER() OVER (
                PARTITION BY regexp_replace(lower(substring(url from 'https?://([^/:]+)')), '^www\\.', '')
                ORDER BY created_at DESC
              ) AS domain_rn
       FROM raw_pending
       WHERE attempts < $1
     ),
     batch AS (
       SELECT id FROM candidates WHERE domain_rn = 1 LIMIT $2
     )
     UPDATE crawl_frontier f
     SET status = 'running', attempts = attempts + 1, updated_at = NOW()
     FROM batch
     WHERE f.id = batch.id
       AND f.status = 'pending'
     RETURNING f.id, f.source_id, f.url, f.attempts`,
    [MAX_FAILS, limit, scanWindow]
  );
  return rows as any;
}

/** Claim 30-day maintenance recrawl sources (strictly phase = 'recrawl'). */
async function claimDueRecrawls(limit: number): Promise<SourceRow[]> {
  const { rows } = await sql.query(
    `WITH due_candidates AS (
       SELECT id,
              ROW_NUMBER() OVER (
                PARTITION BY regexp_replace(lower(substring(url from 'https?://([^/:]+)')), '^www\\.', '')
                ORDER BY next_scrape_due ASC NULLS FIRST
              ) AS domain_rn
       FROM sources
       WHERE status = 'active'
         AND phase = 'recrawl'
         AND url LIKE 'http%'
         AND (source_type IS NULL OR source_type != 'yardsale_aggregator')
         AND (next_scrape_due IS NULL OR next_scrape_due <= NOW())
         AND url NOT LIKE 'https://www.-%' AND url NOT LIKE 'http://www.-%'
         AND url NOT LIKE 'https://-%' AND url NOT LIKE 'http://-%'
     ),
     batch AS (
       SELECT id FROM due_candidates
       WHERE domain_rn = 1
       LIMIT $1
     )
     UPDATE sources s
     SET next_scrape_due = NOW() + interval '30 days', updated_at = NOW()
     FROM batch
     WHERE s.id = batch.id
       AND (s.next_scrape_due IS NULL OR s.next_scrape_due <= NOW())
     RETURNING s.id, s.url, s.name, s.scrape_interval_days, s.scrape_horizon_months, s.fail_count, s.parent_source_id, s.root_source_id, s.depth`,
    [limit]
  );
  return rows as SourceRow[];
}

async function recordLookupNeeded(name: string | undefined | null, type: string, ev: any, src: { id: number; url: string }): Promise<boolean> {
  const n = (name || "").trim();
  if (!n || n.length < 2) return false;
  // city_name is the page-stated city or '' (never the parent source's city).
  const r = await sql.query(
    `INSERT INTO spider_lookup_needed (entity_name, entity_type, city_name, state_name, found_on_source_id, found_on_url, sample_event_title, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
     ON CONFLICT (entity_type, entity_name, city_name)
     DO UPDATE SET times_seen = spider_lookup_needed.times_seen + 1, last_seen_at = NOW()
     RETURNING (xmax = 0) AS inserted`,
    [n, type, ev.city || "", ev.region || null, src.id, src.url, ev.title || null]
  );
  return Boolean(r.rows[0]?.inserted);
}

async function queueProblem(src: { id: number; url: string; name: string | null }, reason: string, detail: string | null): Promise<void> {
  await sql.query(
    `INSERT INTO spider_problem_queue (source_id, url, name, reason, detail)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (source_id, reason) DO UPDATE SET times_seen = spider_problem_queue.times_seen + 1, last_seen_at = NOW(), detail = EXCLUDED.detail`,
    [src.id, src.url, src.name, reason, detail]
  );
}

/** Venue-stated address check: must resolve to a verified city AND be street-level (or carry coordinates). */
const verifyVenue: VenueVerifier = async (c) => {
  const hasCoords = c.lat !== undefined && c.lon !== undefined;
  if (!looksLikeStreetAddress(c.street || c.address) && !hasCoords) return null;
  const r = await resolveLocation({ city: c.city ?? null, region: c.region ?? null, country: c.country ?? null, address: c.address, lat: c.lat ?? null, lon: c.lon ?? null, sourceUrl: c.evidenceUrl });
  return r.ok ? { citySlug: r.location.citySlug, cityName: r.location.cityName } : null;
};

function prettyName(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`.slice(0, 200);
  } catch {
    return url.slice(0, 200);
  }
}

/** Ingest a crawl result for a source (shared by sources and frontier pages). */
async function ingestCrawl(crawl: UrlCrawlResult, src: SourceRow, stats: LifecycleStats, deadline?: number) {
  const lineage = { parentSourceId: src.id, rootSourceId: src.root_source_id ?? src.id, depth: src.depth ?? 0 };
  let ingested = 0, retryNeeded = false, outcomeSummary = "", entitySpawned = 0;
  if (crawl.events.length > 0 || crawl.extractedEmails.length > 0 || crawl.entities.some((e) => e.url)) {
    const r = await ingestCrawledEvents(crawl.events, crawl.extractedEmails, { origin: "crawler", sourceUrl: src.url, entities: crawl.entities, ...lineage });
    ingested = r.ingested;
    retryNeeded = r.retryNeeded;
    entitySpawned = r.sourcesSpawned;
    stats.eventsIngested += r.ingested;
    stats.newEntities += r.newEntities;
    stats.emailsIngested += r.emailsIngested;
    stats.entitySourcesSpawned += r.sourcesSpawned;
    for (const [k, v] of Object.entries(r.outcomes)) stats.outcomes[k] = (stats.outcomes[k] || 0) + v;
    for (const [h, o] of Object.entries(r.handlerOutcomes)) {
      const t = (stats.handlerOutcomes[h] ||= {});
      for (const [k, v] of Object.entries(o)) t[k] = (t[k] || 0) + v;
    }
    outcomeSummary = Object.entries(r.outcomes).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(" ");
  }

  // Entities the page names without any URL:
  // Deduplicate within this crawl and log quickly to spider_lookup_needed (async batch resolution happens in
  // drainSpiderLookupNeeded so a large event calendar never blocks a worker wave past the Vercel timeout).
  const seenLookups = new Set<string>();
  const queueLookup = async (name: string | undefined | null, type: string, ev: any) => {
    const n = (name || "").trim();
    if (!isResolvableEntity(n)) return;
    const key = `${type}|${n.toLowerCase()}|${(ev.city || "").toLowerCase()}`;
    if (seenLookups.has(key)) return;
    seenLookups.add(key);
    if (await recordLookupNeeded(n, type, ev, src)) stats.lookupsNeeded++;
  };
  for (const ev of crawl.events) {
    if (ev.venue && !ev.venueUrl) await queueLookup(ev.venue, "venue", ev);
    if (ev.performerName && !ev.performerUrl) await queueLookup(ev.performerName, "performer", ev);
    if (ev.organizerName && ev.organizerName !== ev.venue && !ev.organizerUrl) await queueLookup(ev.organizerName, "organization", ev);
  }
  for (const ent of crawl.entities) {
    if (!ent.url && (ent.type === "performer" || ent.type === "venue")) {
      await queueLookup(ent.name, ent.type, { city: "", region: null, title: crawl.pageTitle || null });
    }
  }

  // Same-site hubs (already filtered by the events-or-venues rule and the listing-shape rule). No cap.
  let hubsSpawned = 0;
  for (const hub of crawl.subUrls) hubsSpawned += await spawnSource(hub, prettyName(hub), "calendar_hub", HORIZON_MONTHS, lineage);
  stats.subPagesSpawned += hubsSpawned;

  // Pagination not reached inside this run: canonicalize, strip combinatorial/shortcode filter traps,
  // deduplicate globally (UNIQUE (url) on crawl_frontier), and batch-insert in chunks of 2,500 with a
  // deadline guard so huge sitemaps never exceed Vercel's 800s maxDuration.
  if (crawl.paginationUrls.length > 0) {
    const uniquePages = [
      ...new Set(
        crawl.paginationUrls
          .map((u) => canonicalUrl(u) || u)
          .filter((u) => !isCombinatorialFilterUrl(u))
      ),
    ];
    const insertDeadline = deadline ? deadline + 45_000 : undefined;
    for (let i = 0; i < uniquePages.length; i += 2500) {
      if (insertDeadline && Date.now() > insertDeadline) break;
      const chunk = uniquePages.slice(i, i + 2500);
      await sql.query(
        `INSERT INTO crawl_frontier (source_id, url, kind)
         SELECT $1, u, 'pagination' FROM UNNEST($2::text[]) AS u
         ON CONFLICT DO NOTHING`,
        [src.id, chunk]
      );
    }
  }
  return { ingested, retryNeeded, outcomeSummary, hubsSpawned, entitySpawned };
}

async function crawlOneSource(src: SourceRow, stats: LifecycleStats, deadline: number, log: (m: string) => void) {
  try {
    // URL only: the source row's city/state is never handed to the crawler.
    const crawl = await crawlUrl(src.url, { deadline, verifyVenue, horizonMonths: src.scrape_horizon_months ?? HORIZON_MONTHS });
    stats.fetchStatus[crawl.fetchStatus] = (stats.fetchStatus[crawl.fetchStatus] || 0) + 1;
    const venueCount = crawl.entities.filter((e) => e.type === "venue").length + (crawl.siteVenues?.length || 0);

    // Fetch failed and no data API answered: failed-task rule (retry in 1h, drop after 5) + reason recorded.
    if (!crawl.events.length && crawl.fetchStatus !== "ok" && crawl.fetchStatus !== "js_shell") {
      stats.sourcesFailed++;
      const msg = `${crawl.fetchStatus}: ${crawl.fetchDetail || ""}`.slice(0, 1000);
      const { rows } = await sql.query(
        `UPDATE sources SET fail_count = fail_count + 1, last_error = $2, last_fetch_status = $4, last_scraped_at = NOW(),
           handler_queue = COALESCE($5, handler_queue),
           status = CASE WHEN fail_count + 1 >= $3 THEN 'failed' ELSE status END,
           next_scrape_due = NOW() + interval '1 hour', updated_at = NOW() WHERE id = $1
         RETURNING status`,
        [src.id, msg, MAX_FAILS, crawl.fetchStatus, crawl.handlerQueue || null]
      );
      if (rows[0]?.status === "failed") { await queueProblem(src, crawl.fetchStatus, msg); stats.problemsQueued++; }
      log(`#${src.id} ${src.name || src.url}: FAILED (${src.fail_count + 1}/${MAX_FAILS}) ${msg}`);
      return;
    }

    stats.eventsFound += crawl.events.length;
    const r = await ingestCrawl(crawl, src, stats, deadline);

    // What happens to this source next, by page class:
    //   hub / facility (has events or a venue) -> monthly recrawl
    //   detail (spawned single-event page)     -> 'detail_page' (its parent hub re-reads it)
    //   no events and no venues                -> 'problem' + spider_problem_queue (that queue decides pruning)
    let status = "active";
    let problem: string | null = null;
    if (!crawl.events.length && crawl.pageClass !== "facility" && !crawl.subUrls.length) {
      status = "problem";
      problem = crawl.pageClass === "js_shell" ? "js_shell" : crawl.pageClass === "article" ? "article" : "empty";
    } else if (crawl.pageClass === "detail" && src.parent_source_id) {
      status = "detail_page";
    }
    if (problem) { await queueProblem(src, problem, `${crawl.pageTitle || ""} [${crawl.fetchStatus}]`.trim()); stats.problemsQueued++; }

    await sql.query(
      `UPDATE sources SET last_scraped_at = NOW(), fail_count = 0, last_error = NULL,
         last_fetch_status = $4, page_class = $5, handler_queue = $6, status = $7,
         venue_location = COALESCE($8::jsonb, venue_location), venue_location_status = COALESCE($9, venue_location_status),
         name = CASE WHEN parent_source_id IS NOT NULL AND $10::text IS NOT NULL THEN $10 ELSE name END,
          phase = 'recrawl',
          next_scrape_due = CASE WHEN $3::boolean THEN NOW() + interval '4 hours' ELSE NOW() + make_interval(days => $2::int) END,
          updated_at = NOW() WHERE id = $1`,
       [src.id, src.scrape_interval_days || DEFAULT_INTERVAL_DAYS, r.retryNeeded, crawl.fetchStatus, crawl.pageClass, crawl.handlerQueue || null, status,
        crawl.siteVenues?.length ? JSON.stringify({ venues: crawl.siteVenues, checkedAt: new Date().toISOString() }) : null,
        crawl.venueLocationStatus || null, crawl.pageTitle ? crawl.pageTitle.slice(0, 200) : null]
     );
     stats.sourcesCrawled++;
     log(`#${src.id} ${src.name || src.url}: ${crawl.events.length} found [${crawl.strategies.join(",") || "none"}] class=${crawl.pageClass}` +
       `${crawl.venueLocationStatus ? ` venue_loc=${crawl.venueLocationStatus}` : ""}, ${r.ingested} new${r.outcomeSummary ? ` (${r.outcomeSummary})` : ""}, ` +
       `${venueCount} venues, ${r.entitySpawned} entity + ${r.hubsSpawned} hub spiders spawned${crawl.paginationUrls.length ? `, ${crawl.paginationUrls.length} pages to frontier` : ""}` +
       `${problem ? `, -> problem queue (${problem})` : ""}${r.retryNeeded ? ", geocoder unavailable -> retry in 4h" : ""}`);
  } catch (err: any) {
    stats.sourcesFailed++;
    const msg = String(err?.message || err).slice(0, 1000);
    await sql.query(
      `UPDATE sources SET fail_count = fail_count + 1, last_error = $2, last_scraped_at = NOW(),
         status = CASE WHEN fail_count + 1 >= $3 THEN 'failed' ELSE status END,
         next_scrape_due = NOW() + interval '1 hour', updated_at = NOW() WHERE id = $1`,
      [src.id, msg, MAX_FAILS]
    );
    log(`#${src.id} ${src.name || src.url}: ERROR (${src.fail_count + 1}/${MAX_FAILS}) ${msg}`);
  }
}

async function crawlFrontierPage(page: { id: number; source_id: number; url: string; attempts: number }, stats: LifecycleStats, deadline: number, log: (m: string) => void) {
  // Drop legacy combinatorial/shortcode filter-trap URLs immediately instead of spending minutes re-crawling them.
  if (isCombinatorialFilterUrl(page.url)) {
    await sql.query(`UPDATE crawl_frontier SET status = 'done', updated_at = NOW() WHERE id = $1`, [page.id]);
    return;
  }
  const { rows } = await sql.query(`SELECT id, url, name, scrape_interval_days, scrape_horizon_months, fail_count, parent_source_id, root_source_id, depth FROM sources WHERE id = $1`, [page.source_id]);
  const src = rows[0] as SourceRow | undefined;
  if (!src) { await sql.query(`UPDATE crawl_frontier SET status = 'done', updated_at = NOW() WHERE id = $1`, [page.id]); return; }
  try {
    // Bound each single frontier page crawl to at most 90s so one pathological page cannot stall an entire wave.
    const pageDeadline = Math.min(deadline, Date.now() + 90_000);
    const crawl = await crawlUrl(page.url, { deadline: pageDeadline, verifyVenue, horizonMonths: src.scrape_horizon_months ?? HORIZON_MONTHS });
    stats.fetchStatus[crawl.fetchStatus] = (stats.fetchStatus[crawl.fetchStatus] || 0) + 1;
    if (!crawl.events.length && crawl.fetchStatus !== "ok" && crawl.fetchStatus !== "js_shell") {
      await sql.query(`UPDATE crawl_frontier SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'pending' END, last_error = $3, updated_at = NOW() WHERE id = $1`,
        [page.id, MAX_FAILS, `${crawl.fetchStatus}: ${crawl.fetchDetail || ""}`.slice(0, 500)]);
      return;
    }
    stats.eventsFound += crawl.events.length;
    const r = await ingestCrawl(crawl, src, stats, deadline);
    await sql.query(`UPDATE crawl_frontier SET status = 'done', updated_at = NOW() WHERE id = $1`, [page.id]);
    stats.frontierPagesCrawled++;
    log(`frontier #${page.id} (source #${src.id}) ${page.url}: ${crawl.events.length} found, ${r.ingested} new${r.outcomeSummary ? ` (${r.outcomeSummary})` : ""}`);
  } catch (err: any) {
    await sql.query(`UPDATE crawl_frontier SET status = 'pending', last_error = $2, updated_at = NOW() WHERE id = $1`, [page.id, String(err?.message || err).slice(0, 500)]);
  }
}

async function runWithPacer<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      try {
        await fn(current);
      } catch (err) {
        console.error("[SPIDER_EXECUTION_ERROR]", err);
      }
    }
  });
  await Promise.all(workers);
}

/**
 * Automatically drain a batch of distinct pending entities from spider_lookup_needed ($0 Google spend).
 * Deduplicates by (entity_type, LOWER(TRIM(entity_name))), runs MusicBrainz/Wikidata/DuckDuckGo + batched
 * Gemini Parametric Memory + parallel Option A HTTP 200 verification, marks all sibling rows in one shot,
 * and inserts ONLY genuinely new calendar URLs (ON CONFLICT DO NOTHING so existing/problem sources never loop).
 */
async function drainSpiderLookupNeeded(
  limit: number = 50,
  stats: LifecycleStats,
  log: (m: string) => void,
  deadline?: number,
  concurrency: number = 15
): Promise<{ claimed: number; resolved: number; spawned: number }> {
  let claimed = 0, resolved = 0, spawned = 0;
  try {
    const { rows } = await sql.query(
      `WITH picked AS (
         SELECT DISTINCT ON (entity_type, LOWER(TRIM(entity_name)))
                id, entity_name, entity_type, city_name, state_name, sample_event_title, found_on_source_id, times_seen
         FROM spider_lookup_needed
         WHERE status = 'pending'
            OR (status = 'resolving' AND last_seen_at < NOW() - interval '30 minutes')
         ORDER BY entity_type, LOWER(TRIM(entity_name)), times_seen DESC, id ASC
       ),
       batch AS (
         SELECT id FROM picked
         ORDER BY times_seen DESC, id ASC
         LIMIT $1
       )
       UPDATE spider_lookup_needed sln
       SET status = 'resolving', last_seen_at = NOW()
       FROM batch
       WHERE sln.id = batch.id
         AND (sln.status = 'pending' OR (sln.status = 'resolving' AND sln.last_seen_at < NOW() - interval '30 minutes'))
       RETURNING sln.id, sln.entity_name, sln.entity_type, sln.city_name, sln.state_name, sln.sample_event_title, sln.found_on_source_id`,
      [limit]
    );

    claimed = rows.length;
    if (rows.length === 0) return { claimed: 0, resolved: 0, spawned: 0 };

    const resolvable: any[] = [];
    for (const row of rows) {
      if (!isResolvableEntity(row.entity_name)) {
        await sql.query(
          `UPDATE spider_lookup_needed
           SET status = 'skipped_generic', last_seen_at = NOW()
           WHERE entity_type = $1 AND LOWER(TRIM(entity_name)) = LOWER(TRIM($2)) AND status IN ('pending', 'resolving')`,
          [row.entity_type, row.entity_name]
        );
      } else {
        resolvable.push(row);
      }
    }

    if (resolvable.length === 0) return { claimed, resolved: 0, spawned: 0 };

    const batchResults = await resolveCandidatesBatch(
      resolvable.map((row) => ({
        id: row.id,
        name: row.entity_name,
        type: row.entity_type,
        city: row.city_name || null,
        state: row.state_name || null,
        sampleEventTitle: row.sample_event_title || null,
      })),
      { concurrency, deadline }
    );

    const unreachedIds: number[] = [];
    for (const row of resolvable) {
      const res = batchResults.get(row.id);
      if (!res) {
        unreachedIds.push(row.id);
        continue;
      }

      const cleanUrl = res.ok && res.calendarUrl ? canonicalUrl(res.calendarUrl) : null;
      const validUrl = cleanUrl && isValidCalendarSourceUrl(cleanUrl) && !pagingInfo(cleanUrl).paged ? cleanUrl : null;

      if (validUrl) {
        resolved++;
        const ins = await sql.query(
          `INSERT INTO sources (url, name, source_type, city_name, state_name, status, scrape_interval_days, scrape_horizon_months,
                                next_scrape_due, phase, parent_source_id, created_at, updated_at)
           VALUES ($1, $2, $3, NULL, NULL, 'active', 30, 12, NOW(), 'discovery', $4, NOW(), NOW())
           ON CONFLICT (url) DO NOTHING`,
          [validUrl, row.entity_name.slice(0, 200), row.entity_type, row.found_on_source_id || null]
        );

        await sql.query(
          `UPDATE spider_lookup_needed
           SET status = 'resolved', resolved_url = $1, resolved_at = NOW(), resolve_method = $2
           WHERE entity_type = $3 AND LOWER(TRIM(entity_name)) = LOWER(TRIM($4)) AND status IN ('pending', 'resolving')`,
          [validUrl, res.method || "auto_resolver", row.entity_type, row.entity_name]
        );

        const isNew = (ins.rowCount ?? 0) > 0;
        if (isNew) {
          spawned++;
          stats.entitySourcesSpawned++;
          log(`[auto-resolver] Spawned ${row.entity_name} (${row.entity_type}) via ${res.method} -> ${validUrl}`);
        }
      } else {
        await sql.query(
          `UPDATE spider_lookup_needed
           SET status = 'unresolved', last_seen_at = NOW()
           WHERE entity_type = $1 AND LOWER(TRIM(entity_name)) = LOWER(TRIM($2)) AND status IN ('pending', 'resolving')`,
          [row.entity_type, row.entity_name]
        );
      }
    }

    if (unreachedIds.length > 0) {
      await sql.query(
        `UPDATE spider_lookup_needed SET status = 'pending' WHERE id = ANY($1::int[]) AND status = 'resolving'`,
        [unreachedIds]
      );
    }

    if (claimed > 0) {
      log(`[auto-resolver] batch: ${claimed} distinct entities checked, ${resolved} verified, ${spawned} new spiders spawned${unreachedIds.length ? `, ${unreachedIds.length} returned to pending` : ""}`);
    }
  } catch (err: any) {
    log(`[auto-resolver] Warning: ${err?.message || err}`);
  }
  return { claimed, resolved, spawned };
}

/** Fast, non-blocking spider_runs insert (uses pg_class estimate for massive crawl_frontier table). */
async function recordSpiderRun(started: number, stats: LifecycleStats, log: (m: string) => void, workerTag: string) {
  try {
    let queue: { due?: number; discovery?: number; next_due?: string | null } = {};
    let frontierEst: number | null = null;
    try {
      const q = await sql.query(
        `SELECT
           COUNT(*) FILTER (WHERE next_scrape_due IS NULL OR next_scrape_due <= NOW())::int AS due,
           COUNT(*) FILTER (WHERE phase = 'discovery')::int AS discovery,
           MIN(next_scrape_due) FILTER (WHERE next_scrape_due > NOW()) AS next_due
         FROM sources WHERE status = 'active' AND url LIKE 'http%' AND (source_type IS NULL OR source_type != 'yardsale_aggregator')`
      );
      queue = q.rows[0] || {};
      const f = await sql.query(`SELECT GREATEST(0, reltuples::bigint)::int AS n FROM pg_class WHERE relname = 'crawl_frontier'`);
      frontierEst = f.rows[0]?.n ?? null;
      log(`[worker=${workerTag}] queue: ${queue.due ?? 0} due now, ${queue.discovery ?? 0} in discovery, ~${frontierEst ?? 0} frontier rows, next due ${queue.next_due ? new Date(queue.next_due).toISOString() : "none"}`);
      stats.hasMoreCascade = (queue.discovery ?? 0) > 0 || (queue.due ?? 0) > 0;
    } catch { /* non-fatal queue snapshot */ }

    await sql.query(
      `INSERT INTO spider_runs (started_at, finished_at, duration_ms, sources_crawled, sources_failed, events_found, events_ingested,
         new_entities, sub_pages_spawned, emails_ingested, lookups_needed, log,
         queue_due, queue_discovery, frontier_pending, next_due_at, entity_sources_spawned, problems_queued, fetch_status, outcomes, handler_outcomes)
       VALUES (to_timestamp($1 / 1000.0), NOW(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20::jsonb)`,
      [started, Date.now() - started, stats.sourcesCrawled, stats.sourcesFailed, stats.eventsFound, stats.eventsIngested,
       stats.newEntities, stats.subPagesSpawned, stats.emailsIngested, stats.lookupsNeeded, stats.log.join("\n"),
       queue.due ?? null, queue.discovery ?? null, frontierEst, queue.next_due ?? null, stats.entitySourcesSpawned, stats.problemsQueued,
       JSON.stringify(stats.fetchStatus), JSON.stringify(stats.outcomes), JSON.stringify(stats.handlerOutcomes)]
    );
  } catch (err: any) {
    console.error(`[SPIDER_RUNS_LOG_ERROR:${workerTag}]`, err?.message || err);
  }
}

/**
 * One generation of the lifecycle (Vercel Cron, every 15 minutes).
 * Launches up to 1,000 independent spiders per generation.
 * Each spider executes its 1 assigned entity/task, spawns what it discovered, and dies.
 * Spiders do not loop back to the queue.
 */
export async function runLifecycleRound(opts: {
  cohortSize?: number;
  inFlightLimit?: number;
  fetchDeadlineMs?: number;
  startWindowMs?: number;
} = {}): Promise<LifecycleStats> {
  const started = Date.now();
  const startDeadline = started + (opts.startWindowMs ?? 7 * 60_000);
  const deadline = started + (opts.fetchDeadlineMs ?? 10 * 60_000);
  const cohortSize = opts.cohortSize ?? parseInt(process.env.SPIDER_COHORT_SIZE || "1000", 10);
  const inFlightLimit = opts.inFlightLimit ?? parseInt(process.env.SPIDER_IN_FLIGHT || "100", 10);

  const stats: LifecycleStats = {
    sourcesCrawled: 0, sourcesFailed: 0, frontierPagesCrawled: 0, eventsFound: 0, eventsIngested: 0,
    newEntities: 0, subPagesSpawned: 0, entitySourcesSpawned: 0, emailsIngested: 0, lookupsNeeded: 0, problemsQueued: 0,
    outcomes: {}, handlerOutcomes: {}, fetchStatus: {}, log: [],
  };
  const log = (m: string) => {
    if (stats.log.length < 500) {
      stats.log.push(`[${new Date().toISOString()}] ${m}`);
    } else if (stats.log.length === 500) {
      stats.log.push(`[${new Date().toISOString()}] ... log summary truncated for brevity ...`);
    }
  };

  await ensureLifecycleSchema();

  try {
    // Up-front batch from spider_lookup_needed (parallel x15, batched Gemini parametric, $0 Google Search)
    // so new venues & performers continuously enter discovery even during heavy crawl waves.
    await drainSpiderLookupNeeded(50, stats, log, Math.min(startDeadline, started + 45_000), 15);

    // CONTINUOUS CASCADE LOOP:
    // Stop starting new waves at startDeadline (7 min) so in-flight crawls always finish before Vercel's 800s timeout.
    let wave = 0;
    const maxWaves = 50;

    while (Date.now() < startDeadline && wave < maxWaves && stats.sourcesCrawled < cohortSize) {
      wave++;
      // Claim next batch of due sources (discovery phase prioritized at top of queue, strictly 1 spider per unique domain)
      const batchToClaim = Math.min(inFlightLimit, cohortSize - stats.sourcesCrawled);
      const dueSources = await claimDueSources(batchToClaim);

      if (dueSources.length > 0) {
        log(`cascade wave #${wave}: running ${dueSources.length} spiders on ${dueSources.length} distinct domains (in-flight: ${inFlightLimit})`);
        const executedSourceIds = new Set<number>();
        await runWithPacer(dueSources, inFlightLimit, async (src) => {
          if (Date.now() > deadline) return;
          executedSourceIds.add(src.id);
          await crawlOneSource(src, stats, deadline, log);
        });

        // Starvation Guard: If any claimed sources were not reached before deadline,
        // immediately revert their next_scrape_due so they can be picked up right away
        const unexecuted = dueSources.filter((s) => !executedSourceIds.has(s.id)).map((s) => s.id);
        if (unexecuted.length > 0) {
          await sql.query(
            `UPDATE sources SET next_scrape_due = NOW(), updated_at = NOW() WHERE id = ANY($1::int[])`,
            [unexecuted]
          );
        }

        // If this wave was thin (<15 due domains), proactively refill discovery from spider_lookup_needed
        // so the waterfall expands instead of stalling on 1-2 leftover domains.
        if (dueSources.length < 15 && Date.now() < startDeadline - 45_000) {
          await drainSpiderLookupNeeded(60, stats, log, Math.min(startDeadline, Date.now() + 35_000), 15);
        }
      }

      // If no entity sources were due in this wave, first feed the waterfall from spider_lookup_needed;
      // only fall through to frontier pages once the pending lookup backlog is drained.
      if (dueSources.length === 0) {
        const refill = await drainSpiderLookupNeeded(80, stats, log, Math.min(startDeadline, Date.now() + 60_000), 15);
        if (refill.claimed > 0) {
          continue;
        }
        const frontierPages = await claimFrontierPages(inFlightLimit);
        if (frontierPages.length > 0 && Date.now() < startDeadline) {
          await runWithPacer(frontierPages, inFlightLimit, async (page) => {
            if (Date.now() > deadline) return;
            await crawlFrontierPage(page, stats, deadline, log);
          });
        } else {
          // Queue is completely caught up for now!
          break;
        }
      }
    }
  } finally {
    await recordSpiderRun(started, stats, log, "lifecycle");
  }
  return stats;
}

/**
 * Dedicated Pagination & Frontier Worker (Worker #4).
 * Crawls deep pagination and detail pages left over from listing hubs.
 * Birthed performers and venues are spawned into sources with phase = 'discovery'.
 */
export async function runFrontierRound(opts: {
  cohortSize?: number;
  inFlightLimit?: number;
  fetchDeadlineMs?: number;
  startWindowMs?: number;
} = {}): Promise<LifecycleStats> {
  const started = Date.now();
  const startDeadline = started + (opts.startWindowMs ?? 7 * 60_000);
  const deadline = started + (opts.fetchDeadlineMs ?? 10 * 60_000);
  const cohortSize = opts.cohortSize ?? parseInt(process.env.SPIDER_COHORT_SIZE || "1000", 10);
  const inFlightLimit = opts.inFlightLimit ?? parseInt(process.env.SPIDER_IN_FLIGHT || "100", 10);

  const stats: LifecycleStats = {
    sourcesCrawled: 0, sourcesFailed: 0, frontierPagesCrawled: 0, eventsFound: 0, eventsIngested: 0,
    newEntities: 0, subPagesSpawned: 0, entitySourcesSpawned: 0, emailsIngested: 0, lookupsNeeded: 0, problemsQueued: 0,
    outcomes: {}, handlerOutcomes: {}, fetchStatus: {}, log: [],
  };
  const log = (m: string) => {
    if (stats.log.length < 500) {
      stats.log.push(`[${new Date().toISOString()}] ${m}`);
    }
  };

  await ensureLifecycleSchema();

  try {
    let wave = 0;
    const maxWaves = 50;
    while (Date.now() < startDeadline && wave < maxWaves && stats.frontierPagesCrawled < cohortSize) {
      wave++;
      const batchToClaim = Math.min(inFlightLimit, cohortSize - stats.frontierPagesCrawled);
      const pages = await claimFrontierPages(batchToClaim);
      if (!pages.length) break;

      log(`frontier wave #${wave}: running ${pages.length} deep pages on ${pages.length} distinct domains`);
      await runWithPacer(pages, inFlightLimit, async (page) => {
        if (Date.now() > deadline) return;
        await crawlFrontierPage(page, stats, deadline, log);
      });
    }
  } finally {
    await recordSpiderRun(started, stats, log, "frontier");
  }

  return stats;
}

/**
 * Dedicated 30-Day Recrawl Worker (Worker #5).
 * Crawls established venues and schedules to check for updated seasons and shows.
 * Reschedules sources by 30 days and feeds birthed performers/venues to discovery workers.
 */
export async function runRecrawlRound(opts: {
  cohortSize?: number;
  inFlightLimit?: number;
  fetchDeadlineMs?: number;
  startWindowMs?: number;
} = {}): Promise<LifecycleStats> {
  const started = Date.now();
  const startDeadline = started + (opts.startWindowMs ?? 7 * 60_000);
  const deadline = started + (opts.fetchDeadlineMs ?? 10 * 60_000);
  const cohortSize = opts.cohortSize ?? parseInt(process.env.SPIDER_COHORT_SIZE || "1000", 10);
  const inFlightLimit = opts.inFlightLimit ?? parseInt(process.env.SPIDER_IN_FLIGHT || "100", 10);

  const stats: LifecycleStats = {
    sourcesCrawled: 0, sourcesFailed: 0, frontierPagesCrawled: 0, eventsFound: 0, eventsIngested: 0,
    newEntities: 0, subPagesSpawned: 0, entitySourcesSpawned: 0, emailsIngested: 0, lookupsNeeded: 0, problemsQueued: 0,
    outcomes: {}, handlerOutcomes: {}, fetchStatus: {}, log: [],
  };
  const log = (m: string) => {
    if (stats.log.length < 500) {
      stats.log.push(`[${new Date().toISOString()}] ${m}`);
    }
  };

  await ensureLifecycleSchema();

  try {
    let wave = 0;
    const maxWaves = 50;
    while (Date.now() < startDeadline && wave < maxWaves && stats.sourcesCrawled < cohortSize) {
      wave++;
      const batchToClaim = Math.min(inFlightLimit, cohortSize - stats.sourcesCrawled);
      const dueSources = await claimDueRecrawls(batchToClaim);
      if (!dueSources.length) break;

      log(`recrawl wave #${wave}: running ${dueSources.length} venues on ${dueSources.length} distinct domains`);
      await runWithPacer(dueSources, inFlightLimit, async (src) => {
        if (Date.now() > deadline) return;
        await crawlOneSource(src, stats, deadline, log);
      });
    }
  } finally {
    await recordSpiderRun(started, stats, log, "recrawl");
  }

  return stats;
}
