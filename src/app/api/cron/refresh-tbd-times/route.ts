// src/app/api/cron/refresh-tbd-times/route.ts
//
// Daily TBD / TBA Start-Time Refresh Cron (owner Option A policy, Dec 10 2026).
// Re-crawls all source URLs with upcoming blank/TBD start-time events (prioritizing soonest dates first,
// when tournament/TV/venue times are announced) and updates `start_time` as soon as an official time
// appears on the source page. No artificial caps (Rule 10); governed strictly by start/fetch deadlines
// (Rule 12) with 1 active request per host at a time. Never fabricates times; $0 Google spend.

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
  const startDeadline = started + 8 * 60_000;  // stop starting new crawls at 8 min (Rule 12)
  const fetchDeadline = started + 10 * 60_000; // stop in-flight fetches at 10 min
  const inFlightLimit = parseInt(process.env.SPIDER_IN_FLIGHT || "100", 10);

  const stats = {
    sourcesChecked: 0,
    sourcesFailed: 0,
    tbdEventsScanned: 0,
    timesFilled: 0,
    promotedLive: 0,
  };

  try {
    // 1. All upcoming blank/TBD-time source URLs (no row cap, no day-window cap),
    //    ordered soonest event_date first so imminent games/events are refreshed first.
    const { rows: rawGroups } = await sql.query<TbdSourceGroup>(`
      SELECT
        source AS source_url,
        MIN(event_date::date)::text AS soonest_date,
        COUNT(*)::int AS tbd_count
      FROM events
      WHERE status IN ('live', 'pending_review')
        AND listing_kind = 'event'
        AND event_date >= CURRENT_DATE
        AND source LIKE 'http%'
        AND (
          start_time IS NULL
          OR TRIM(start_time) = ''
          OR start_time ~* '\\m(tbd|tba|to be (announced|determined))\\M'
        )
      GROUP BY source
      ORDER BY MIN(event_date::date) ASC, COUNT(*) DESC
    `);

    if (rawGroups.length === 0) {
      return NextResponse.json({
        success: true,
        ...stats,
        queuedSources: 0,
        distinctHosts: 0,
        durationMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      });
    }

    // 2. Bucket URLs by host (preserving soonest-date order per host) and process hosts in parallel
    //    up to SPIDER_IN_FLIGHT (default 100), guaranteeing strictly 1 active request per host at a time.
    const hostQueues = new Map<string, TbdSourceGroup[]>();
    for (const g of rawGroups) {
      const h = hostKey(g.source_url);
      const list = hostQueues.get(h);
      if (list) list.push(g);
      else hostQueues.set(h, [g]);
    }

    // Round-robin across hosts by wave so soonest URL on every distinct host runs before a host's 2nd URL
    const hostEntries = [...hostQueues.values()];
    const activeHosts = new Set<number>();
    const cursors = new Array<number>(hostEntries.length).fill(0);
    let scanPtr = 0;

    const claimNextJob = (): { hostIdx: number; item: TbdSourceGroup } | null => {
      const n = hostEntries.length;
      for (let checked = 0; checked < n; checked++) {
        const idx = (scanPtr + checked) % n;
        if (activeHosts.has(idx)) continue;
        const pos = cursors[idx];
        if (pos < hostEntries[idx].length) {
          activeHosts.add(idx);
          cursors[idx] = pos + 1;
          scanPtr = (idx + 1) % n;
          return { hostIdx: idx, item: hostEntries[idx][pos] };
        }
      }
      return null;
    };

    const hasRemainingWork = () => cursors.some((pos, idx) => pos < hostEntries[idx].length);

    const workerCount = Math.min(inFlightLimit, hostEntries.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (Date.now() < startDeadline) {
        const job = claimNextJob();
        if (!job) {
          if (!hasRemainingWork()) break;
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        const { hostIdx, item } = job;
        try {
          const crawl = await crawlUrl(item.source_url, { deadline: fetchDeadline, horizonMonths: 12 });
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
               AND (
                 start_time IS NULL
                 OR TRIM(start_time) = ''
                 OR start_time ~* '\\m(tbd|tba|to be (announced|determined))\\M'
               )`,
            [item.source_url]
          );
          stats.tbdEventsScanned += dbEvents.length;
          if (!dbEvents.length) continue;

          // Group extracted events with confirmed times by ISO date for O(1) lookup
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
          activeHosts.delete(hostIdx);
        }
      }
    });

    await Promise.all(workers);

    return NextResponse.json({
      success: true,
      ...stats,
      queuedSources: rawGroups.length,
      distinctHosts: hostEntries.length,
      inFlightLimit: workerCount,
      durationMs: Date.now() - started,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("[CRON_REFRESH_TBD_ERROR]", error);
    return NextResponse.json({ success: false, error: error?.message || String(error) }, { status: 500 });
  }
}
