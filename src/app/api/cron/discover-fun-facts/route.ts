// src/app/api/cron/discover-fun-facts/route.ts
//
// Zero-Cost 25-Source Fun Facts Waterfall Cron (owner policy, Dec 29 2026).
//   - $0 AI search spend (strictly open-data / public-domain / CC0 / CC BY-SA APIs).
//   - Rotates through all 25 registered sources via persistent cursors in `fun_fact_source_cursors`
//     (product origins, discoveries, world records, oddities, plaques, heritage sites, On This Day,
//     plus Tier 4 priority-city zero-AI radius check).
//   - Every candidate passes through publishFunFact() (5-Gate Auto-Approve Engine):
//       1. Hard Anti-Municipal Gate
//       2. Format & Substance Check
//       3. Verifiable Source Reference
//       4. Strict Location Integrity (resolveLocation, zero defaults)
//       5. Deduplication Gate
//   - Trusted structured items passing all 5 gates AUTO-APPROVE with zero human review.
//   - Purges expired declined records (> 6 months) on every run.
//   - Governed by a clean start deadline so every started source finishes cleanly (Rule 12).

import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { publishFunFact } from "@/lib/facts/factIntake";
import { FUN_FACT_SOURCES, FUN_FACT_SOURCE_MAP, type FunFactSourceDef } from "@/lib/facts/waterfallSources";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // 5 min budget

/** Ensure all 25 sources exist in fun_fact_source_cursors. */
async function syncSourceCatalog() {
  for (const s of FUN_FACT_SOURCES) {
    await sql`
      INSERT INTO fun_fact_source_cursors (source_id, name, tier, category, license, enabled)
      VALUES (${s.sourceId}, ${s.name}, ${s.tier}, ${s.category}, ${s.license}, TRUE)
      ON CONFLICT (source_id) DO UPDATE SET
        name = EXCLUDED.name,
        tier = EXCLUDED.tier,
        category = EXCLUDED.category,
        license = EXCLUDED.license,
        updated_at = NOW()
    `;
  }
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  const startDeadline = startedAt + 180_000; // Stop starting new sources after 3 min (Rule 12)

  try {
    const { searchParams } = new URL(req.url);
    const requestedSource = searchParams.get("source")?.trim() || "";
    const sourcesPerRun = Math.min(Math.max(parseInt(searchParams.get("sources") || "4", 10) || 4, 1), 10);
    const limitOverride = searchParams.get("limit") ? Math.min(Math.max(parseInt(searchParams.get("limit")!, 10) || 8, 1), 25) : null;

    // 1. Sync catalog of all 25 sources
    await syncSourceCatalog();

    // 2. Purge expired declined records (> 6 months retention)
    let purgedDeclined = 0;
    try {
      const purge = await sql`DELETE FROM city_fun_facts_declined WHERE expires_at <= NOW() RETURNING id`;
      purgedDeclined = purge.rows.length;
    } catch {}

    // 3. Select which sources to run in this waterfall cycle
    let selectedRows: Array<{ source_id: string; cursor_offset: number; cursor_meta: any }> = [];

    if (requestedSource) {
      if (!FUN_FACT_SOURCE_MAP.has(requestedSource)) {
        return NextResponse.json(
          { ok: false, error: `Unknown source '${requestedSource}'`, available: FUN_FACT_SOURCES.map((s) => s.sourceId) },
          { status: 400 }
        );
      }
      const { rows } = await sql`
        SELECT source_id, cursor_offset, cursor_meta
        FROM fun_fact_source_cursors
        WHERE source_id = ${requestedSource}
        LIMIT 1
      `;
      selectedRows = rows as any;
    } else {
      // Pick least-recently-run enabled sources across tiers (always rotating fairly across all 25!)
      const { rows } = await sql`
        SELECT source_id, cursor_offset, cursor_meta
        FROM fun_fact_source_cursors
        WHERE enabled = TRUE
          AND (consecutive_failures < 5 OR last_run_at IS NULL OR last_run_at < NOW() - INTERVAL '24 hours')
        ORDER BY last_run_at ASC NULLS FIRST, tier ASC, source_id ASC
        LIMIT ${sourcesPerRun}
      `;
      selectedRows = rows as any;
    }

    const summary = {
      sourcesAttempted: 0,
      candidatesFetched: 0,
      autoApproved: 0,
      duplicates: 0,
      rejected: 0,
      heldForCuration: 0,
      purgedDeclined,
      elapsedMs: 0,
      perSource: [] as any[],
    };

    for (const row of selectedRows) {
      if (Date.now() > startDeadline) break;
      const def: FunFactSourceDef | undefined = FUN_FACT_SOURCE_MAP.get(row.source_id);
      if (!def) continue;

      summary.sourcesAttempted++;
      const batchLimit = limitOverride ?? def.batchSize;
      const sourceReport = {
        sourceId: def.sourceId,
        name: def.name,
        tier: def.tier,
        offsetStart: row.cursor_offset || 0,
        fetched: 0,
        approved: 0,
        duplicates: 0,
        rejected: 0,
        rejectReasons: {} as Record<string, number>,
        sampleApproved: [] as string[],
        error: null as string | null,
      };

      try {
        const { candidates, nextOffset, nextMeta } = await def.fetchBatch(
          row.cursor_offset || 0,
          batchLimit,
          row.cursor_meta || {}
        );
        sourceReport.fetched = candidates.length;
        summary.candidatesFetched += candidates.length;

        for (const cand of candidates) {
          const res = await publishFunFact(cand);
          if (res.outcome === "approved") {
            sourceReport.approved++;
            summary.autoApproved++;
            if (sourceReport.sampleApproved.length < 3) {
              sourceReport.sampleApproved.push(`${cand.title} (${res.city}${res.state ? ", " + res.state : ""})`);
            }
          } else if (res.outcome === "duplicate") {
            sourceReport.duplicates++;
            summary.duplicates++;
          } else if (res.outcome === "needs_human_curation") {
            summary.heldForCuration++;
          } else {
            sourceReport.rejected++;
            summary.rejected++;
            sourceReport.rejectReasons[res.reason] = (sourceReport.rejectReasons[res.reason] || 0) + 1;
          }
        }

        await sql`
          UPDATE fun_fact_source_cursors
          SET cursor_offset = ${nextOffset},
              cursor_meta = ${JSON.stringify(nextMeta ?? row.cursor_meta ?? {})}::jsonb,
              last_run_at = NOW(),
              last_inserted = ${sourceReport.approved},
              total_inserted = total_inserted + ${sourceReport.approved},
              consecutive_failures = 0,
              last_error = NULL,
              updated_at = NOW()
          WHERE source_id = ${def.sourceId}
        `;
      } catch (err: any) {
        const errMsg = String(err?.message || err || "Unknown error");
        sourceReport.error = errMsg;
        await sql`
          UPDATE fun_fact_source_cursors
          SET last_run_at = NOW(),
              consecutive_failures = consecutive_failures + 1,
              last_error = ${errMsg.slice(0, 500)},
              updated_at = NOW()
          WHERE source_id = ${def.sourceId}
        `;
      }

      summary.perSource.push(sourceReport);
    }

    summary.elapsedMs = Date.now() - startedAt;

    return NextResponse.json({
      ok: true,
      catalogSize: FUN_FACT_SOURCES.length,
      ...summary,
    });
  } catch (err: any) {
    console.error("[discover-fun-facts] Cron error:", err);
    return NextResponse.json({ ok: false, error: err?.message || "Internal error" }, { status: 500 });
  }
}
