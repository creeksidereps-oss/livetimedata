// src/app/api/cron/event-retention/route.ts
import { NextResponse } from "next/server";
import { sql } from "@vercel/postgres";

export const dynamic = "force-dynamic";

/**
 * Daily Event Retention & Spider Hygiene Worker.
 *
 * 1. Event Retention policy (see GEMINI.md → Event Retention Policy):
 *    - Sale-type listings (yard / garage / car boot / rummage / tag / moving / estate sales,
 *      flea markets, auctions): deleted 7 days after the event date.
 *    - All other events: kept for 18 months after the event date, then deleted.
 *
 * 2. crawl_frontier Auto-Pruning:
 *    - Deletes completed/failed frontier rows older than 7 days and stale pending rows older than 14 days
 *      so crawl_frontier stays lean permanently.
 *
 * 3. Daily Spawn-Anomaly Detection (Early Warning, Zero Artificial Caps — GEMINI.md Rule 10):
 *    - Flags any single domain that spawned >= 250 new sources in the last 24h with < 5% new-event yield
 *      (or <= 3 distinct base paths) into `spider_problem_queue` (reason = 'spawn_anomaly') for review,
 *      without auto-disabling or capping legitimate sources.
 *
 * Pass ?dryRun=1 to only report counts without deleting or writing alerts.
 * If CRON_SECRET is set, requires `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends this automatically).
 */
const SALE_CATEGORY_RE = "(yard|garage|boot sale|car boot|rummage|tag sale|moving sale|estate sale|flea|auction)";
const SALE_TITLE_RE = "(yard sale|garage sale|car boot|boot sale|rummage sale|tag sale|moving sale|estate sale|flea market|auction)";
const SPAWN_ANOMALY_THRESHOLD = 250;
const SPAWN_ANOMALY_MAX_YIELD = 0.05;

export const maxDuration = 300;

interface SpawnAnomaly {
  domain: string;
  repSourceId: number;
  sampleUrl: string;
  spawned24h: number;
  distinctPaths: number;
  crawled24h: number;
  newEvents24h: number;
  yieldPct: number;
}

async function detectSpawnAnomalies(dryRun: boolean): Promise<SpawnAnomaly[]> {
  const { rows: heavyDomains } = await sql.query(
    `SELECT
       regexp_replace(lower(substring(url from 'https?://([^/:]+)')), '^www\\.', '') AS domain,
       MIN(id)::int AS rep_source_id,
       MIN(url) AS sample_url,
       COUNT(*)::int AS spawned_24h,
       COUNT(DISTINCT split_part(url, '?', 1))::int AS distinct_paths,
       COUNT(*) FILTER (WHERE last_scraped_at IS NOT NULL)::int AS crawled_24h
     FROM sources
     WHERE created_at >= NOW() - INTERVAL '24 hours'
       AND url LIKE 'http%'
       AND (source_type IS NULL OR source_type != 'yardsale_aggregator')
     GROUP BY 1
     HAVING COUNT(*) >= $1
     ORDER BY 4 DESC
     LIMIT 25`,
    [SPAWN_ANOMALY_THRESHOLD]
  );

  const anomalies: SpawnAnomaly[] = [];
  for (const row of heavyDomains) {
    const domain = String(row.domain || "").trim();
    if (!domain) continue;
    const spawned = Number(row.spawned_24h) || 0;
    const distinctPaths = Number(row.distinct_paths) || 0;
    const crawled = Number(row.crawled_24h) || 0;

    // Count net-new upcoming events ingested from this domain in the last 24h
    const { rows: evRows } = await sql.query(
      `SELECT COUNT(*)::int AS cnt
       FROM events
       WHERE event_date >= CURRENT_DATE
         AND created_at >= NOW() - INTERVAL '24 hours'
         AND (
           source ILIKE $1
           OR source ILIKE $2
           OR official_info_url ILIKE $1
           OR official_info_url ILIKE $2
         )`,
      [`%//${domain}/%`, `%//www.${domain}/%`]
    );
    const newEvents = Number(evRows[0]?.cnt) || 0;
    const yieldRatio = spawned > 0 ? newEvents / spawned : 0;

    if (yieldRatio < SPAWN_ANOMALY_MAX_YIELD || distinctPaths <= 3) {
      const anomaly: SpawnAnomaly = {
        domain,
        repSourceId: Number(row.rep_source_id),
        sampleUrl: String(row.sample_url || ""),
        spawned24h: spawned,
        distinctPaths,
        crawled24h: crawled,
        newEvents24h: newEvents,
        yieldPct: Math.round(yieldRatio * 1000) / 10,
      };
      anomalies.push(anomaly);

      const detail = `${spawned} sources spawned in 24h across ${distinctPaths} base path(s), ${crawled} crawled, ${newEvents} new events (${anomaly.yieldPct}% yield). Sample: ${anomaly.sampleUrl.slice(0, 300)}`;
      console.warn(`[SPAWN_ANOMALY] ${domain}: ${detail}`);

      if (!dryRun) {
        await sql.query(
          `INSERT INTO spider_problem_queue (source_id, url, name, reason, detail)
           VALUES ($1, $2, $3, 'spawn_anomaly', $4)
           ON CONFLICT (source_id, reason)
           DO UPDATE SET times_seen = spider_problem_queue.times_seen + 1, last_seen_at = NOW(), detail = EXCLUDED.detail`,
          [anomaly.repSourceId, anomaly.sampleUrl, domain, detail]
        );
      }
    }
  }
  return anomalies;
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = new URL(request.url).searchParams.get("dryRun") === "1";

  try {
    if (dryRun) {
      const { rows } = await sql.query(
        `SELECT
           COUNT(*) FILTER (WHERE event_date < NOW() - INTERVAL '7 days'
             AND (category ~* $1 OR title ~* $2)) AS sales_expired,
           COUNT(*) FILTER (WHERE event_date < NOW() - INTERVAL '18 months') AS events_expired
         FROM events`,
        [SALE_CATEGORY_RE, SALE_TITLE_RE]
      );
      const { rows: fRows } = await sql.query(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('done', 'failed') AND updated_at < NOW() - INTERVAL '7 days')::int AS frontier_finished_expired,
           COUNT(*) FILTER (WHERE status = 'pending' AND created_at < NOW() - INTERVAL '14 days')::int AS frontier_pending_expired
         FROM crawl_frontier`
      );
      const spawnAnomalies = await detectSpawnAnomalies(true);
      return NextResponse.json({
        success: true,
        dryRun: true,
        ...rows[0],
        ...(fRows[0] || {}),
        spawnAnomalies,
      });
    }

    const sales = await sql.query(
      `DELETE FROM events
       WHERE event_date < NOW() - INTERVAL '7 days'
         AND (category ~* $1 OR title ~* $2)`,
      [SALE_CATEGORY_RE, SALE_TITLE_RE]
    );
    const old = await sql.query(
      `DELETE FROM events WHERE event_date < NOW() - INTERVAL '18 months'`
    );

    // Prune completed/failed crawl_frontier rows > 7 days old and stale pending rows > 14 days old
    const frontierFinished = await sql.query(
      `DELETE FROM crawl_frontier
       WHERE status IN ('done', 'failed')
         AND updated_at < NOW() - INTERVAL '7 days'`
    );
    const frontierStalePending = await sql.query(
      `DELETE FROM crawl_frontier
       WHERE status = 'pending'
         AND created_at < NOW() - INTERVAL '14 days'`
    );

    // Daily single-domain spawn-anomaly detector (logs to spider_problem_queue, zero artificial caps)
    const spawnAnomalies = await detectSpawnAnomalies(false);

    return NextResponse.json({
      success: true,
      salesDeleted: sales.rowCount ?? 0,
      eventsDeleted: old.rowCount ?? 0,
      frontierFinishedDeleted: frontierFinished.rowCount ?? 0,
      frontierStalePendingDeleted: frontierStalePending.rowCount ?? 0,
      spawnAnomaliesCount: spawnAnomalies.length,
      spawnAnomalies,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("Event retention error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
