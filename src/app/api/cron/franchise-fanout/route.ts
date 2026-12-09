// src/app/api/cron/franchise-fanout/route.ts
import { NextResponse } from "next/server";
import { processFranchiseFanoutBatch } from "@/lib/events/franchise/fanout";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Drains one batch (default 150 stores) of any queued franchise fan-out job.
 * Also invoked automatically by the 3 staggered spider-lifecycle cron workers every 5 minutes.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  try {
    const url = new URL(request.url);
    const batchSize = Math.min(500, Math.max(10, Number(url.searchParams.get("batch") || 150)));
    const result = await processFranchiseFanoutBatch({ batchSize, maxDurationMs: 120_000 });
    return NextResponse.json({ success: true, ...result, timestamp: new Date().toISOString() });
  } catch (error: any) {
    console.error("Franchise fan-out cron error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
