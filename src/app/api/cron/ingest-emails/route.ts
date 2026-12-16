// src/app/api/cron/ingest-emails/route.ts
import { NextResponse } from "next/server";
import { runEmailIngestion } from "@/lib/email/ingestEmails";

export const dynamic = "force-dynamic";
export const maxDuration = 800; // Vercel Pro execution window (~13 min)

/**
 * Scheduled Email Intake Worker (100% $0 Google Spend — ZERO Gemini / AI credits)
 * Triggered at 6:00 AM, 10:00 AM, 1:00 PM, and 5:00 PM EST via Vercel Cron (11, 15, 18, 22 UTC).
 *
 * Rules:
 *  - Single Intake Gate: All events flow through publishEvent().
 *  - Auto-accepts newsletter confirmation/verification emails safely (never clicking unsubscribe links).
 *  - Archives yard sale aggregators to 'sale aggregators' and queues into sources.
 *  - Unwraps Constant Contact / Mailchimp / FeedBlitz links into Spider Lifecycle sources and extracts
 *    JSON-LD / .ics / deterministic inline events at $0, then archives recognized newsletters to 'Newsletters'.
 *  - Archives direct personal event/sale submissions to 'personal event emails' and publishes via publishEvent().
 *  - Preserves unmatched/new inbound emails in INBOX for review.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Stop starting new emails at 10 min so the current email always finishes cleanly before 800s maxDuration
    const stats = await runEmailIngestion({ maxRunMs: 10 * 60_000 });
    return NextResponse.json({
      ...stats,
      timestamp: new Date().toISOString()
    });
  } catch (error: any) {
    console.error("[CRON_INGEST_EMAILS_ERROR]", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
