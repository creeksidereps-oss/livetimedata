// src/app/api/cron/facts-research/route.ts
// Legacy route redirected to the zero-cost 25-source Fun Facts Waterfall (/api/cron/discover-fun-facts).
// Per owner policy (Dec 29 2026), on-demand per-city AI fact generation is permanently retired ($0 AI spend).

import { GET as runWaterfall } from "@/app/api/cron/discover-fun-facts/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request) {
  return runWaterfall(req);
}
