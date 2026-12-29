// src/lib/email/ingestEmails.ts
//
// Master Email Ingestion & Lifecycle Pipeline for LiveTimeData@gmail.com
//
// 100% $0 GOOGLE SPEND — ZERO Gemini / ZERO AI Studio credits required!
//
// Strictly enforces the owner's processing order:
// 1. Tier 1: Verification & Double Opt-In Emails -> Safely auto-confirmed via HTTP GET (never clicking unsubscribe links),
//            archived to 'Newsletters' only when confirmation succeeds (else preserved in INBOX).
// 2. Tier 2: Yard Sale & Auction Aggregators -> Parsed with Cheerio ($0), exact start time or blank (NO DEFAULTS),
//            passed through publishEvent(origin: 'yardsale', kind: 'sale'), queued in sources as 'yardsale_aggregator',
//            archived to 'sale aggregators'.
// 3. Tier 3: Recognized Recurring Newsletters, Civic Bulletins, Venues & Libraries ->
//            - Pure retail/subscription promos archived directly without extra work.
//            - Unwraps Constant Contact / Mailchimp / FeedBlitz click-trackers ($0 HEAD/GET) to queue clean
//              destination event/calendar URLs into `sources` for Vercel's $0 Spider Lifecycle crons.
//            - Extracts embedded JSON-LD, .ics attachments, Google Calendar links, and deterministic inline events
//              directly into publishEvent(origin: 'crawler', kind: 'event').
//            - Archives cleanly to 'Newsletters'.
// 4. Tier 4: Personal / Direct Event & Sale Submissions -> Non-promo inbound emails containing an actual event or
//            yard/garage/estate sale listing parsed deterministically ($0), sent straight to
//            publishEvent(origin: 'user_submission'), archived to 'personal event emails'.
// 5. Tier 5: Safe Zone (Unmatched / Personal Conversation / Unconfigured) -> Left untouched in INBOX for owner review.

import { ImapFlow } from "imapflow";
// @ts-ignore
import { simpleParser } from "mailparser";
import * as cheerio from "cheerio";
import { sql } from "@vercel/postgres";
import { publishEvent } from "@/lib/events/intake/publishEvent";
import {
  SINGLE_VENUE_SENDER_DOMAINS,
  extractSafeConfirmationLinks,
  extractCleanCalendarLinksWithUnwrap,
  extractJsonLdEvents,
  extractCalendarAttachmentsAndLinks,
  extractInlineEventDeterministic,
  type ZeroCostEventCandidate
} from "./zeroCostExtract";

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
};

const GENERAL_NEWS_DOMAINS = [
  "hickoryrecord.com",
  "postandcourier.com",
  "jointheflyover.com",
  "flyovernorthcarolina.com",
  "lkninsider.com",
  "lknscoop.com"
];

const KNOWN_NEWSLETTER_DOMAINS = [
  ...GENERAL_NEWS_DOMAINS,
  "feedblitz.com",
  "mytheatreland.com",
  "frostbankcenter.com",
  "govdelivery.com",
  "mshpa.org",
  "greaterstatesvillechamber",
  "iredellnc.com",
  "richmondregiontourism",
  "johnstoncountync.org",
  "wixemails.com",
  "tate.org.uk",
  "biermanautism.com",
  "basspro.com",
  "mooresvillencgov.ccsend.com",
  "catawbacountync.gov",
  "rainbowmagicalpacafarm.com",
  "mywatermark.org",
  "broadbranchdistillery.com",
  "wildapricot.org",
  "mycvagreensboro.org",
  "catawbascience.org",
  "fpatheatre.com",
  "narroway.net"
];

const SALES_AGGREGATOR_DOMAINS = [
  "estatesales.org",
  "estatesales.net",
  "yardsalesearch.com",
  "garagesalefinder.com",
  "snaplist.com"
];

/** Pure retail / subscription-pitch promos from known senders that never contain local event calendars. */
function isPurePromoNewsletter(fromAddr: string, subject: string): boolean {
  const f = fromAddr.toLowerCase();
  const s = subject.toLowerCase();
  if (f.includes("basspro.com")) {
    return !/\b(event|class|workshop|seminar|santa|wonderland|fishing|kids|clinic)\b/i.test(s);
  }
  if (f.includes("hickoryrecord.com")) {
    return /(\bwsj\b|wall street journal|\bsubscribe\b|\bsubscription\b|black friday|cyber monday|\$\d+|one year for|bundle|buy 1|2 for 1|save \d+%|flash sale|deal that lasts|local & national news|pass to local news|giveaway|holiday deal|gift subscription|gift of local news|6 mos\. or 1 yr|closer connection to home)/i.test(s);
  }
  if (f.includes("jointheflyover.com") || f.includes("flyovernorthcarolina.com")) {
    return /(car insurance|aging well|sponsor|partner|special offer|save \d+%)/i.test(s);
  }
  if (f.includes("tate.org.uk")) {
    return /(perfect gift|shop|black friday|cyber monday|merch|gift guide|save \d+%)/i.test(s);
  }
  if (f.includes("mytheatreland.com")) {
    return /(black friday|cyber monday|final curtain call|gift voucher|save \d+%)/i.test(s) && !/\b(show|concert|comedy|musical|tour|night out)\b/i.test(s);
  }
  if (f.includes("biermanautism.com") && /(giveaway|enter our)/i.test(s)) {
    return true;
  }
  if (f.includes("wildapricot.org") && s.includes("subscription confirmation")) {
    return true;
  }
  if (/(thank you for subscribing|thank you for joining our mailing list|welcome to )/i.test(s)) {
    return true;
  }
  return false;
}

function parseAddress(raw?: string | null): { street: string; city: string; state: string; zip: string } | null {
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, " ").trim();

  const m = clean.match(/^(?:Tba\s+)?([0-9]+[^,]+|[A-Za-z0-9#\s.]+),\s*([A-Za-z\s.]+),\s*([A-Z]{2})\s*([0-9]{5})?$/i);
  if (m) {
    return {
      street: m[1].trim(),
      city: m[2].trim(),
      state: m[3].trim().toUpperCase(),
      zip: m[4] || ""
    };
  }

  const m2 = clean.match(/^([0-9]+\s+[A-Za-z0-9#\s.]+)\s+([A-Za-z\s]+),\s*([A-Z]{2})\s*([0-9]{5})?$/i);
  if (m2) {
    return {
      street: m2[1].trim(),
      city: m2[2].trim(),
      state: m2[3].trim().toUpperCase(),
      zip: m2[4] || ""
    };
  }

  return null;
}

function parseDateAndStartTime(raw?: string | null, refDate: Date = new Date()): { eventDate: string | null; startTime: string | null } {
  if (!raw) return { eventDate: null, startTime: null };
  const clean = raw.replace(/\./g, "").trim();

  const m = clean.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+([0-9]{1,2})(?:[,\s]+([0-9]{4}))?/i);
  if (!m) return { eventDate: null, startTime: null };

  const mon = MONTHS[m[1].toLowerCase().slice(0, 3)];
  if (!mon) return { eventDate: null, startTime: null };

  const day = m[2].padStart(2, "0");
  let yrNum = m[3] ? parseInt(m[3], 10) : refDate.getFullYear();

  // Year rollover protection: e.g., if refDate is Dec 2026 and listing says "Jan 5" with no year -> 2027
  if (!m[3]) {
    const refMonth = refDate.getMonth() + 1;
    const targetMonth = parseInt(mon, 10);
    if (refMonth >= 11 && targetMonth <= 2) {
      yrNum += 1;
    }
  }

  // Exact start time only; NO DEFAULTS for sales!
  const tm = clean.match(/([0-9]{1,2}):([0-9]{2})\s*(AM|PM)?/i);
  let startTime: string | null = null;
  let timeStr = "00:00:00";
  if (tm) {
    let hr = parseInt(tm[1], 10);
    const min = tm[2];
    const ampm = (tm[3] || "AM").toUpperCase();
    startTime = `${hr}:${min} ${ampm}`;
    if (ampm === "PM" && hr < 12) hr += 12;
    if (ampm === "AM" && hr === 12) hr = 0;
    timeStr = `${String(hr).padStart(2, "0")}:${min}:00`;
  }

  return {
    eventDate: `${yrNum}-${mon}-${day} ${timeStr}`,
    startTime
  };
}

export interface IngestionRunOptions {
  /** Stop starting new messages after this many milliseconds (useful for Vercel Cron timeout safety). */
  maxRunMs?: number;
}

export interface IngestionRunResult {
  success: boolean;
  mode: "zero_cost_deterministic";
  stoppedEarlyForTimeBudget: boolean;
  totalFound: number;
  processedCount: number;
  verificationsAutoAccepted: number;
  verificationsFailedPreserved: number;
  salesPublishedLive: number;
  salesDuplicates: number;
  salesRejected: number;
  personalPublishedLive: number;
  newslettersPublishedLive: number;
  newslettersPendingReview: number;
  newslettersDuplicates: number;
  newslettersRejected: number;
  promosSkippedArchive: number;
  saleAggregatorsQueued: number;
  spiderSourcesQueued: number;
  emailsArchivedSales: number;
  emailsArchivedNewsletters: number;
  emailsArchivedPersonal: number;
  unmatchedPreservedInInbox: number;
  details: string[];
}

export async function runEmailIngestion(options: IngestionRunOptions = {}): Promise<IngestionRunResult> {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;

  if (!user || !pass) {
    throw new Error("Missing GMAIL_USER or GMAIL_APP_PASSWORD in environment.");
  }

  const startedAt = Date.now();
  const maxRunMs = options.maxRunMs ?? 0;

  const result: IngestionRunResult = {
    success: true,
    mode: "zero_cost_deterministic",
    stoppedEarlyForTimeBudget: false,
    totalFound: 0,
    processedCount: 0,
    verificationsAutoAccepted: 0,
    verificationsFailedPreserved: 0,
    salesPublishedLive: 0,
    salesDuplicates: 0,
    salesRejected: 0,
    personalPublishedLive: 0,
    newslettersPublishedLive: 0,
    newslettersPendingReview: 0,
    newslettersDuplicates: 0,
    newslettersRejected: 0,
    promosSkippedArchive: 0,
    saleAggregatorsQueued: 0,
    spiderSourcesQueued: 0,
    emailsArchivedSales: 0,
    emailsArchivedNewsletters: 0,
    emailsArchivedPersonal: 0,
    unmatchedPreservedInInbox: 0,
    details: []
  };

  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();

  try {
    // 1. Ensure required mailboxes exist
    const mailboxes = await client.list();
    const existingFolders = new Set(mailboxes.map(m => m.path));
    if (!existingFolders.has("sale aggregators")) await client.mailboxCreate("sale aggregators");
    if (!existingFolders.has("Newsletters")) await client.mailboxCreate("Newsletters");
    if (!existingFolders.has("personal event emails")) await client.mailboxCreate("personal event emails");

    // 2. Fetch all messages in INBOX
    const inboxLock = await client.getMailboxLock("INBOX");
    const messages: Array<{ uid: number; subject: string; fromAddr: string; fromName: string; internalDate: Date }> = [];
    try {
      const status = await client.status("INBOX", { messages: true });
      if (status.messages && status.messages > 0) {
        for await (const m of client.fetch("1:*", { envelope: true, internalDate: true, uid: true })) {
          messages.push({
            uid: m.uid,
            subject: (m.envelope?.subject || "").trim(),
            fromAddr: (m.envelope?.from?.[0]?.address || "").toLowerCase(),
            fromName: (m.envelope?.from?.[0]?.name || "").trim(),
            internalDate: m.internalDate ? new Date(m.internalDate) : new Date()
          });
        }
      }
    } finally {
      inboxLock.release();
    }

    result.totalFound = messages.length;
    console.log(`[EMAIL_INGEST $0] Total messages in INBOX: ${messages.length}`);

    // 3. Process each message according to owner's strict tier sequence
    for (const item of messages) {
      if (maxRunMs > 0 && Date.now() - startedAt > maxRunMs) {
        console.log(`[EMAIL_INGEST $0] Time budget reached (${Math.round((Date.now() - startedAt) / 1000)}s). Leaving remaining messages for next run.`);
        result.stoppedEarlyForTimeBudget = true;
        break;
      }

      result.processedCount++;
      const sLower = item.subject.toLowerCase();
      const fLower = item.fromAddr.toLowerCase();

      // ----------------------------------------------------------------------
      // TIER 1: VERIFICATION & DOUBLE OPT-IN CONFIRMATION (AUTO-ACCEPT IMMEDIATELY)
      // ----------------------------------------------------------------------
      const isVerification = (
        !sLower.includes("subscription confirmation from") && (
          sLower.includes("confirm email") ||
          sLower.includes("confirm your email") ||
          sLower.includes("confirm subscription") ||
          sLower.includes("confirm your subscription") ||
          sLower.includes("verify your email") ||
          sLower.includes("verify email") ||
          sLower.includes("not yet confirmed") ||
          sLower.includes("activate your subscription") ||
          sLower.includes("please confirm") ||
          (fLower.includes("transactional.estatesales.net") && (sLower.includes("confirm") || sLower.includes("not yet confirmed"))) ||
          (fLower.includes("spothopperapp") && sLower.includes("confirm"))
        )
      );

      if (isVerification) {
        console.log(`[TIER 1 - VERIFY] Auto-accepting UID ${item.uid}: "${item.subject.slice(0, 70)}"...`);
        const readLock = await client.getMailboxLock("INBOX");
        let links: string[] = [];
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            links = extractSafeConfirmationLinks(parsed.html || "", parsed.text || "");
          }
        } finally {
          readLock.release();
        }

        let confirmedOk = false;
        for (const link of links) {
          try {
            const res = await fetch(link, {
              headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" },
              redirect: "follow",
              signal: AbortSignal.timeout(10000)
            });
            console.log(`  ✓ Auto-confirmed (${res.status}): ${link.slice(0, 80)}`);
            if (res.status >= 200 && res.status < 400) {
              confirmedOk = true;
              result.verificationsAutoAccepted++;
            }
          } catch (err: any) {
            console.warn(`  ! Could not trigger confirm link: ${err.message}`);
          }
        }

        if (confirmedOk) {
          const moveLock = await client.getMailboxLock("INBOX");
          try {
            await client.messageMove(item.uid.toString(), "Newsletters", { uid: true });
            result.emailsArchivedNewsletters++;
            result.details.push(`Auto-confirmed & archived UID ${item.uid}: ${item.subject.slice(0, 60)}`);
          } finally {
            moveLock.release();
          }
        } else {
          console.warn(`  ! No confirmation link succeeded for UID ${item.uid}. Preserving in INBOX.`);
          result.verificationsFailedPreserved++;
          result.details.push(`Verification preserved in INBOX UID ${item.uid}: ${item.subject.slice(0, 60)}`);
        }
        continue;
      }

      // ----------------------------------------------------------------------
      // TIER 2: YARD SALE & AUCTION AGGREGATORS -> publishEvent() & 'sale aggregators'
      // ----------------------------------------------------------------------
      const isSalesAggregator = SALES_AGGREGATOR_DOMAINS.some(d => fLower.includes(d));

      if (isSalesAggregator) {
        console.log(`[TIER 2 - SALE AGGREGATOR] UID ${item.uid}: "${item.subject.slice(0, 55)}"...`);
        const readLock = await client.getMailboxLock("INBOX");
        let rawHtml = "";
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            rawHtml = parsed.html || "";
          }
        } finally {
          readLock.release();
        }

        const sourceName = fLower.includes("estatesales.net") ? "EstateSales.NET Alert" :
                           fLower.includes("estatesales") ? "EstateSales.org Alert" :
                           fLower.includes("yardsalesearch") ? "YardSaleSearch.com" :
                           fLower.includes("garagesalefinder") ? "GarageSaleFinder.com" : "Snaplist";

        const salesFound: Array<{ title: string; street: string; city: string; state: string; zip: string; eventDate: string; startTime: string | null; details: string; officialUrl: string }> = [];

        if (rawHtml) {
          const $ = cheerio.load(rawHtml);
          $("script, style").remove();

          // Pattern A: GarageSaleFinder / YardSaleSearch
          $("h3").each((_, el) => {
            const titleLink = $(el).find("a");
            const title = titleLink.text().replace(/\s+/g, " ").trim();
            const link = titleLink.attr("href") || "";
            if (!title || title.length < 3 || title.includes("TIAS.com") || title.includes("Change location")) return;

            const parentTable = $(el).closest("table");
            const cardText = parentTable.length > 0 ? parentTable.text().replace(/\s+/g, " ").trim() : $(el).parent().text().replace(/\s+/g, " ").trim();
            const postTitle = cardText.replace(title, "");

            const addrMatch = postTitle.match(/([0-9]+[^,\n]+,\s*[A-Za-z\s]+,\s*[A-Z]{2}\s*[0-9]{5}|[A-Za-z\s]+,\s*[A-Z]{2}\s*[0-9]{5})/i);
            const dateMatch = postTitle.match(/(?:Starts\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+[0-9]{1,2}(?:\s*(?:to|-)\s*(?:[A-Za-z]+\s+)?[0-9]{1,2})?(?:[,\s]+[0-9]{4})?/i);

            if (addrMatch) {
              const parsedAddr = parseAddress(addrMatch[1]);
              if (parsedAddr && parsedAddr.city && parsedAddr.street && /^\d+\s+/.test(parsedAddr.street)) {
                const { eventDate, startTime } = parseDateAndStartTime(dateMatch ? dateMatch[0] : null, item.internalDate);
                if (eventDate) {
                  salesFound.push({
                    title,
                    street: parsedAddr.street,
                    city: parsedAddr.city,
                    state: parsedAddr.state,
                    zip: parsedAddr.zip,
                    eventDate,
                    startTime, // EXACT or null! NO DEFAULTS.
                    details: postTitle.slice(0, 300).trim(),
                    officialUrl: link
                  });
                }
              }
            }
          });

          // Pattern B: EstateSales.org / EstateSales.NET TD card pattern (physical in-person sales ONLY; skip online-only/shipping auctions)
          $("td").each((_, el) => {
            const text = $(el).text().replace(/\s+/g, " ").trim();
            if ((text.includes("Sale starts") || text.includes("Bidding starts") || text.includes("starts to close")) && text.length > 50 && text.length < 500) {
              if (/\b(online(\s+\w+){0,2}\s+auction|online[- ]only|ships!|shipping available only|in-house shipping)\b/i.test(text)) return;
              const link = $(el).find("a").attr("href") || "";
              const addrMatch = text.match(/([0-9]+\s+[A-Za-z0-9#\s.]+,\s*[A-Za-z\s]+,\s*[A-Z]{2}\s*[0-9]{5}|[0-9]+\s+[A-Za-z0-9#\s.]+\s+[A-Za-z\s]+,\s*[A-Z]{2}\s*[0-9]{5})/i);
              const dateMatch = text.match(/(?:Sale starts|Bidding starts to close|Bidding starts|Starts)\s*([A-Za-z]+[.,]?\s+[A-Za-z]+\s+[0-9]{1,2}(?:\s*at\s*[0-9]{1,2}:[0-9]{2}\s*(?:AM|PM)?)?)/i);

              let title = text.split(/(?:starts|[0-9]+\s+[A-Za-z0-9#\s.]+,\s*[A-Za-z\s]+,\s*[A-Z]{2})/i)[0].trim();
              if (title.length > 80) title = title.slice(0, 80).trim();

              if (addrMatch) {
                const parsedAddr = parseAddress(addrMatch[1]);
                if (parsedAddr && parsedAddr.city && parsedAddr.street && /^\d+\s+/.test(parsedAddr.street)) {
                  const { eventDate, startTime } = parseDateAndStartTime(dateMatch ? dateMatch[1] : null, item.internalDate);
                  if (eventDate) {
                    salesFound.push({
                      title: title || `Estate Sale in ${parsedAddr.city}`,
                      street: parsedAddr.street,
                      city: parsedAddr.city,
                      state: parsedAddr.state,
                      zip: parsedAddr.zip,
                      eventDate,
                      startTime, // EXACT or null! NO DEFAULTS.
                      details: text.slice(0, 300).trim(),
                      officialUrl: link
                    });
                  }
                }
              }
            }
          });
        }

        // Ingest each sale strictly via publishEvent()
        for (const s of salesFound) {
          const fullAddress = `${s.street}, ${s.city}, ${s.state}${s.zip ? ` ${s.zip}` : ""}`;
          try {
            const outcome = await publishEvent({
              origin: "yardsale",
              kind: "sale",
              title: s.title,
              venue: s.street,
              venueAddress: fullAddress,
              startTime: s.startTime || null, // Truth only! Never fabricate a default.
              eventDate: s.eventDate,
              details: s.details,
              officialInfoUrl: s.officialUrl || null,
              source: sourceName,
              sourceUrl: s.officialUrl || "https://www.estatesales.org",
              location: {
                city: s.city,
                region: s.state,
                country: "US",
                address: fullAddress
              }
            });

            if (outcome.outcome === "published") {
              result.salesPublishedLive++;
              console.log(`    + [Live Sale ${outcome.id}] ${s.title} (${s.city}, ${s.state})`);
            } else if (outcome.outcome === "duplicate") {
              result.salesDuplicates++;
            } else {
              result.salesRejected++;
            }
          } catch (pubErr: any) {
            console.warn(`    ! publishEvent error for sale "${s.title}": ${pubErr?.message || pubErr}`);
            result.salesRejected++;
          }

          // Register in sources as yardsale_aggregator (owner policy)
          if (s.officialUrl && s.officialUrl.startsWith("http")) {
            try {
              await sql`
                INSERT INTO sources (
                  name, url, city_name, state_name, source_type, status, phase, next_scrape_due, scrape_interval_days, created_at, updated_at
                ) VALUES (
                  ${sourceName}, ${s.officialUrl}, ${s.city}, ${s.state}, 'yardsale_aggregator', 'active', 'discovery', NOW(), 1, NOW(), NOW()
                )
                ON CONFLICT (url) DO UPDATE SET
                  status = 'active',
                  next_scrape_due = LEAST(sources.next_scrape_due, NOW()),
                  updated_at = NOW();
              `;
              result.saleAggregatorsQueued++;
            } catch {}
          }
        }

        // Archive to 'sale aggregators'
        const moveLock = await client.getMailboxLock("INBOX");
        try {
          await client.messageMove(item.uid.toString(), "sale aggregators", { uid: true });
          result.emailsArchivedSales++;
        } finally {
          moveLock.release();
        }
        continue;
      }

      // ----------------------------------------------------------------------
      // TIER 3: RECOGNIZED RECURRING NEWSLETTERS, CIVIC BULLETINS & VENUES ($0)
      // ----------------------------------------------------------------------
      const isKnownNewsletter = KNOWN_NEWSLETTER_DOMAINS.some(d => fLower.includes(d));

      if (isKnownNewsletter) {
        if (isPurePromoNewsletter(fLower, item.subject)) {
          const moveLock = await client.getMailboxLock("INBOX");
          try {
            await client.messageMove(item.uid.toString(), "Newsletters", { uid: true });
            result.promosSkippedArchive++;
            result.emailsArchivedNewsletters++;
          } finally {
            moveLock.release();
          }
          continue;
        }

        const isGeneralNews = GENERAL_NEWS_DOMAINS.some(d => fLower.includes(d));
        const isSingleVenueOrg = SINGLE_VENUE_SENDER_DOMAINS.some(d => fLower.includes(d));
        console.log(`[TIER 3 - NEWSLETTER $0] UID ${item.uid}: "${item.subject.slice(0, 55)}"...`);

        const readLock = await client.getMailboxLock("INBOX");
        let emailText = "";
        let emailHtml = "";
        let attachments: Array<{ filename?: string; contentType?: string; content?: Buffer }> = [];
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            emailHtml = parsed.html || "";
            emailText = parsed.text || emailHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "";
            attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
          }
        } finally {
          readLock.release();
        }

        // 3A. Unwrap newsletter click-trackers (Constant Contact / Mailchimp / FeedBlitz) & queue clean URLs to Spider Lifecycle ($0)
        const discoveredLinks = await extractCleanCalendarLinksWithUnwrap(emailHtml, emailText, isGeneralNews, isGeneralNews ? 3 : 6);
        for (const link of discoveredLinks) {
          try {
            await sql`
              INSERT INTO sources (
                name, url, city_name, state_name, source_type, status, phase, next_scrape_due, scrape_interval_days, created_at, updated_at
              ) VALUES (
                ${link.name}, ${link.url}, null, null, 'html_calendar', 'active', 'discovery', NOW(), 30, NOW(), NOW()
              )
              ON CONFLICT (url) DO UPDATE SET
                status = 'active',
                next_scrape_due = LEAST(sources.next_scrape_due, NOW()),
                updated_at = NOW();
            `;
            result.spiderSourcesQueued++;
          } catch {}
        }

        // 3B. Deterministic $0 Event Extraction (JSON-LD + .ics / Google Calendar + Inline Text/Address)
        const candidates: ZeroCostEventCandidate[] = [
          ...extractJsonLdEvents(emailHtml),
          ...extractCalendarAttachmentsAndLinks(attachments, emailHtml, emailText),
          ...extractInlineEventDeterministic({
            subject: item.subject,
            fromAddr: item.fromAddr,
            fromName: item.fromName,
            text: emailText,
            html: emailHtml,
            internalDate: item.internalDate,
            fallbackOfficialUrl: discoveredLinks[0]?.url || null,
            allowFooterAddress: isSingleVenueOrg
          })
        ];

        for (const ev of candidates) {
          if (!ev.title || !ev.eventDate || !ev.city) continue;
          try {
            const outcome = await publishEvent({
              origin: "crawler",
              kind: ev.kind,
              title: ev.title,
              venue: ev.venue,
              venueAddress: ev.venueAddress,
              startTime: ev.startTime,
              eventDate: ev.eventDate,
              details: ev.details,
              category: ev.category,
              officialInfoUrl: ev.officialInfoUrl,
              source: item.subject,
              sourceUrl: ev.officialInfoUrl || discoveredLinks[0]?.url || "https://www.livetimedata.com",
              location: {
                city: ev.city,
                region: ev.region,
                country: ev.country,
                address: ev.venueAddress
              }
            });

            if (outcome.outcome === "published") {
              result.newslettersPublishedLive++;
              console.log(`    + [Live Event $0 ${outcome.id}] ${ev.title} (${ev.city}, ${ev.region || ""})`);
            } else if (outcome.outcome === "pending_review") {
              result.newslettersPendingReview++;
            } else if (outcome.outcome === "duplicate") {
              result.newslettersDuplicates++;
            } else {
              result.newslettersRejected++;
            }
          } catch (pubErr: any) {
            console.warn(`    ! publishEvent error for newsletter event "${ev.title}": ${pubErr?.message || pubErr}`);
            result.newslettersRejected++;
          }
        }

        // Archive cleanly to 'Newsletters'
        const moveLock = await client.getMailboxLock("INBOX");
        try {
          await client.messageMove(item.uid.toString(), "Newsletters", { uid: true });
          result.emailsArchivedNewsletters++;
        } finally {
          moveLock.release();
        }
        continue;
      }

      // ----------------------------------------------------------------------
      // TIER 4: PERSONAL / DIRECT EVENT & SALE SUBMISSIONS ($0)
      // ----------------------------------------------------------------------
      const isRetailOrSystem = (
        fLower.includes("google.com") ||
        fLower.includes("noreply") ||
        fLower.includes("no-reply") ||
        fLower.includes("merch") ||
        fLower.includes("umusic") ||
        /(\d+%\s*off|black friday|cyber monday|merch|discount|coupon)/i.test(sLower)
      );

      const looksLikePersonalEventOrSale = (
        !isRetailOrSystem &&
        /\b(yard sale|garage sale|estate sale|moving sale|rummage sale|tag sale|flea market|auction|community event|festival|concert|benefit|fundraiser|ribbon cutting|open house|workshop|car show|farmers market)\b/i.test(sLower)
      );

      if (looksLikePersonalEventOrSale) {
        console.log(`[TIER 4 - PERSONAL SUBMISSION $0] Processing UID ${item.uid}: "${item.subject}"...`);
        const readLock = await client.getMailboxLock("INBOX");
        let bodyText = "";
        let bodyHtml = "";
        let attachments: Array<{ filename?: string; contentType?: string; content?: Buffer }> = [];
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            bodyHtml = parsed.html || "";
            bodyText = parsed.text || bodyHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "";
            attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
          }
        } finally {
          readLock.release();
        }

        const personalCandidates: ZeroCostEventCandidate[] = [
          ...extractCalendarAttachmentsAndLinks(attachments, bodyHtml, bodyText),
          ...extractInlineEventDeterministic({
            subject: item.subject,
            fromAddr: item.fromAddr,
            fromName: item.fromName,
            text: bodyText,
            html: bodyHtml,
            internalDate: item.internalDate,
            fallbackOfficialUrl: null,
            allowFooterAddress: false
          })
        ];

        let publishedAny = false;
        for (const ev of personalCandidates) {
          if (!ev.title || !ev.eventDate || !ev.city) continue;
          try {
            const outcome = await publishEvent({
              origin: "user_submission",
              kind: ev.kind,
              title: ev.title,
              venue: ev.venue,
              venueAddress: ev.venueAddress,
              startTime: ev.startTime,
              eventDate: ev.eventDate,
              details: ev.details,
              category: ev.category,
              userEmail: item.fromAddr,
              userName: item.fromName || null,
              source: `Direct Email from ${item.fromAddr}`,
              location: {
                city: ev.city,
                region: ev.region,
                country: ev.country,
                address: ev.venueAddress
              }
            });

            if (outcome.outcome === "published" || outcome.outcome === "duplicate") {
              publishedAny = true;
              if (outcome.outcome === "published") {
                result.personalPublishedLive++;
                console.log(`    + [Live Personal Event $0 ${outcome.id}] ${ev.title} (${ev.city})`);
              }
            }
          } catch (pubErr: any) {
            console.warn(`    ! publishEvent error for personal event "${ev.title}": ${pubErr?.message || pubErr}`);
          }
        }

        if (publishedAny) {
          const moveLock = await client.getMailboxLock("INBOX");
          try {
            await client.messageMove(item.uid.toString(), "personal event emails", { uid: true });
            result.emailsArchivedPersonal++;
          } finally {
            moveLock.release();
          }
          continue;
        }
        // If no valid event/sale could be extracted deterministically, fall through to Safe Zone so nothing is lost!
      }

      // ----------------------------------------------------------------------
      // TIER 5: SAFE ZONE (UNMATCHED / PERSONAL CONVERSATIONS / NEW SENDERS)
      // ----------------------------------------------------------------------
      console.log(`[SAFE ZONE - INBOX] Preserving UID ${item.uid}: ${item.fromName} <${item.fromAddr}> | "${item.subject.slice(0, 60)}"`);
      result.unmatchedPreservedInInbox++;
    }

  } finally {
    await client.logout();
  }

  return result;
}
