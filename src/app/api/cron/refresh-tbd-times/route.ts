// src/app/api/cron/refresh-tbd-times/route.ts
//
// Daily TBD / TBA Start-Time Refresh Cron (owner Option A policy, Dec 10 2026).
// Re-crawls source URLs that have upcoming events with unconfirmed/blank start times (prioritizing soonest
// dates first, when tournament/TV/venue times are announced) and updates `start_time` as soon as an official
// time appears on the source page. Never fabricates or guesses times; $0 Google spend.

import { NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { crawlUrl } from "@/lib/events/crawl";
import { areEventsDuplicates } from "@/lib/events/dedup";
import { startTimeProblem } from "@/lib/events/intake/publishEvent";

export const dynamic = "force-dynamic";
export const maxDuration = 800; // Vercel Pro max (~13 min)

interface TbdSourceGroup {
  source_url: string;
  soonest_date: string;
  tbd_count: number;
}

interface TbdEventRow {
  id: number;
  title: string;
  venue: string | null;
  venue_address: string | null;
  start_time: string | null;
  event_date: string;
  details: string | null;
  category: string | null;
  source: string | null;
  status: string;
  rejection_reason: string | null;
}

function hostKey(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  const startDeadline = started + 8 * 60_000;  // stop starting new URLs at 8 min
  const fetchDeadline = started + 10 * 60_000; // stop in-flight page fetches at 10 min

  const stats = {
    sourcesChecked: 0,
    sourcesFailed: 0,
    tbdEventsScanned: 0,
    timesFilled: 0,
    promotedLive: 0,
  };

  try {
    // 1. Prioritize upcoming TBD / blank-time source URLs by soonest event_date first (next 60 days).
    //    Deduplicate to at most 2 URLs per host per daily run so no single site is hammered.
    const { rows: rawGroups } = await sql.query<TbdSourceGroup>(`
      WITH tbd_sources AS (
        SELECT
          source AS source_url,
          MIN(event_date::date)::text AS soonest_date,
          COUNT(*)::int AS tbd_count
        FROM events
        WHERE status IN ('live', 'pending_review')
          AND listing_kind = 'event'
          AND event_date >= CURRENT_DATE
          AND event_date <= CURRENT_DATE + INTERVAL '60 days'
          AND source LIKE 'http%'
          AND (
            start_time IS NULL
            OR TRIM(start_time) = ''
            OR start_time ~* '\\m(tbd|tba|to be (announced|determined))\\M'
          )
        GROUP BY source
      ),
      ranked AS (
        SELECT
          source_url,
          soonest_date,
          tbd_count,
          ROW_NUMBER() OVER (
            PARTITION BY regexp_replace(lower(substring(source_url from 'https?://([^/:]+)')), '^www\\.', '')
            ORDER BY soonest_date ASC, tbd_count DESC
          ) AS host_rn
        FROM tbd_sources
      )
      SELECT source_url, soonest_date, tbd_count
      FROM ranked
      WHERE host_rn <= 2
      ORDER BY soonest_date ASC, tbd_count DESC
      LIMIT 400
    `);

    if (rawGroups.length === 0) {
      return NextResponse.json({ success: true, ...stats, durationMs: Date.now() - started, timestamp: new Date().toISOString() });
    }

    // 2. Crawl with bounded concurrency (10 workers), ensuring at most 1 active request per host at a time.
    const activeHosts = new Set<string>();
    const queue = [...rawGroups];
    const workerCount = Math.min(10, queue.length);

    const pickNext = (): TbdSourceGroup | null => {
      for (let i = 0; i < queue.length; i++) {
        const h = hostKey(queue[i].source_url);
        if (!activeHosts.has(h)) {
          activeHosts.add(h);
          return queue.splice(i, 1)[0];
        }
      }
      return null;
    };

    const workers = Array.from({ length: workerCount }, async () => {
      while (Date.now() < startDeadline && queue.length > 0) {
        const item = pickNext();
        if (!item) {
          // Remaining items share a currently active host; wait briefly and re-check
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        const h = hostKey(item.source_url);
        try {
          const crawl = await crawlUrl(item.source_url, { deadline: fetchDeadline, horizonMonths: 3 });
          stats.sourcesChecked++;

          // Only keep extracted events that now carry a confirmed, valid startTime
          const withTimes = crawl.events.filter((e) => e.startTime && !startTimeProblem(e.startTime));
          if (!withTimes.length) continue;

          const { rows: dbEvents } = await sql.query<TbdEventRow>(
            `SELECT id, title, venue, venue_address, start_time, event_date::date::text AS event_date,
                    details, category, source, status, rejection_reason
             FROM events
             WHERE source = $1
               AND status IN ('live', 'pending_review')
               AND listing_kind = 'event'
               AND event_date >= CURRENT_DATE
               AND event_date <= CURRENT_DATE + INTERVAL '60 days'
               AND (
                 start_time IS NULL
                 OR TRIM(start_time) = ''
                 OR start_time ~* '\\m(tbd|tba|to be (announced|determined))\\M'
               )
             LIMIT 300`,
            [item.source_url]
          );
          stats.tbdEventsScanned += dbEvents.length;
          if (!dbEvents.length) continue;

          // Group extracted events with confirmed times by ISO date for fast O(1) lookup
          const byDate = new Map<string, typeof withTimes>();
          for (const ev of withTimes) {
            const list = byDate.get(ev.eventDate) || [];
            list.push(ev);
            byDate.set(ev.eventDate, list);
          }

          for (const row of dbEvents) {
            const cands = byDate.get(row.event_date);
            if (!cands || !cands.length) continue;
            const match = cands.find((ev) =>
              areEventsDuplicates(row, {
                title: ev.title,
                venue: ev.venue,
                venue_address: ev.address || null,
                start_time: ev.startTime,
                event_date: ev.eventDate,
                details: ev.details,
                category: ev.category || null,
                source: ev.sourceUrl,
              }).isDuplicate
            );
            if (!match || !match.startTime) continue;

            // Remove start_time_unconfirmed from rejection_reason if present; promote to live if no other soft reasons remain.
            const remainingReasons = (row.rejection_reason || "")
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s && s !== "start_time_unconfirmed");
            const shouldPromote = row.status === "pending_review" && remainingReasons.length === 0;

            await sql.query(
              `UPDATE events
               SET start_time = $2,
                   status = CASE WHEN $3::boolean THEN 'live' ELSE status END,
                   rejection_reason = CASE WHEN $3::boolean THEN NULL ELSE NULLIF($4, '') END,
                   updated_at = NOW()
               WHERE id = $1`,
              [row.id, match.startTime, shouldPromote, remainingReasons.join(",")]
            );
            stats.timesFilled++;
            if (shouldPromote) stats.promotedLive++;
          }
        } catch (err: any) {
          stats.sourcesFailed++;
          console.error(`[REFRESH_TBD_ERROR] ${item.source_url}: ${err?.message || err}`);
        } finally {
          activeHosts.delete(h);
        }
      }
    });

    await Promise.all(workers);

    return NextResponse.json({
      success: true,
      ...stats,
      queuedSources: rawGroups.length,
      durationMs: Date.now() - started,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("[CRON_REFRESH_TBD_ERROR]", error);
    return NextResponse.json({ success: false, error: error?.message || String(error) }, { status: 500 });
  }
}
