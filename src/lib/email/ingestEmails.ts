// src/lib/email/ingestEmails.ts
//
// Master Email Ingestion & Lifecycle Pipeline for LiveTimeData@gmail.com
//
// Strictly enforces the owner's processing order:
// 1. Tier 1: Verification & Double Opt-In Emails -> Safely auto-confirmed via HTTP GET (never clicking unsubscribe links),
//            archived to 'Newsletters' only when confirmation succeeds (else preserved in INBOX).
// 2. Tier 2: Yard Sale & Auction Aggregators -> Parsed with Cheerio ($0), exact start time or blank (NO DEFAULTS),
//            passed through publishEvent(origin: 'yardsale', kind: 'sale'), queued in sources as 'yardsale_aggregator',
//            archived to 'sale aggregators'.
// 3. Tier 3: Recognized Recurring Newsletters, Civic Bulletins, Venues & Libraries ->
//            - Pure retail/subscription promos archived directly without AI spend.
//            - Zero-cost deterministic extractor pulls embedded JSON-LD events (via publishEvent) and clean
//              event/calendar URLs (queued into `sources` for Vercel's $0 Spider Lifecycle crons).
//            - Optional Gemini inline-text extraction with circuit breaker on 402/429 (never spams a depleted key).
//            - Archived to 'Newsletters' (recent linkless local event emails preserved in INBOX if Gemini is unavailable).
// 4. Tier 4: Personal / Direct Event & Sale Submissions -> Non-promo inbound emails containing an actual event or
//            yard/garage/estate sale listing sent straight to publishEvent(origin: 'user_submission'),
//            archived to 'personal event emails'.
// 5. Tier 5: Safe Zone (Unmatched / Personal Conversation / Unconfigured) -> Left untouched in INBOX for owner review.

import { ImapFlow } from "imapflow";
// @ts-ignore
import { simpleParser } from "mailparser";
import * as cheerio from "cheerio";
import { GoogleGenAI } from "@google/genai";
import { sql } from "@vercel/postgres";
import { publishEvent } from "@/lib/events/intake/publishEvent";

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12"
};

const BANNED_SPIDER_DOMAINS = /bandsintown\.com|seated\.com|eventbrite\.com|ticketmaster\.com|livenation\.com|purplepass\.com|stubhub\.com|vividseats\.com|seatgeek\.com|feverup\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|tiktok\.com|linkedin\.com|pinterest\.com|constantcontact\.com|mailchi\.mp|list-manage\.com|cc\.rs6\.net|feedblitz\.com|sendgrid\.net|hubspotlinks\.com|mandrillapp\.com|google\.com|apple\.com|amazon\.com|mailto:|unsubscribe/i;

const GENERAL_NEWS_DOMAINS = [
  "hickoryrecord.com",
  "postandcourier.com",
  "jointheflyover.com",
  "flyovernorthcarolina.com"
];

const KNOWN_NEWSLETTER_DOMAINS = [
  ...GENERAL_NEWS_DOMAINS,
  "feedblitz.com",
  "mytheatreland.com",
  "frostbankcenter.com",
  "govdelivery.com",
  "mshpa.org",
  "greaterstatesvillechamber",
  "lknscoop.com",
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
    return /(\bwsj\b|wall street journal|\bsubscribe\b|\bsubscription\b|black friday|cyber monday|\$\d+|one year for|bundle|buy 1|2 for 1|save \d+%|flash sale|deal that lasts|local & national news|pass to local news|giveaway|holiday deal|gift subscription)/i.test(s);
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

/** Extract only genuine confirmation/opt-in URLs from a verification email (never unsubscribe/optout/tracking pixels). */
function extractSafeConfirmationLinks(html: string, text: string): string[] {
  const badLinkRe = /unsubscribe|opt[-_]?out|remove|privacy|terms|policy|preferences|manage|facebook\.com|twitter\.com|instagram\.com|linkedin\.com|youtube\.com|\.(png|jpg|jpeg|gif|svg|ico)(\?|$)|\/o\//i;
  const goodLinkRe = /confirm|verify|opt[-_]?in|subscribe|activate|validate|token|transactional/i;
  const goodAnchorRe = /confirm|verify|yes|opt[- ]?in|activate|subscribe/i;
  const badAnchorRe = /unsubscribe|opt[- ]?out|privacy|terms|view in browser/i;

  const candidates: string[] = [];

  if (html) {
    const $ = cheerio.load(html);
    $("a[href]").each((_, el) => {
      const href = ($(el).attr("href") || "").trim();
      const label = $(el).text().replace(/\s+/g, " ").trim();
      if (!/^https?:\/\//i.test(href)) return;
      if (badLinkRe.test(href) || badAnchorRe.test(label)) return;
      if (goodAnchorRe.test(label) || goodLinkRe.test(href)) {
        if (!candidates.includes(href)) candidates.push(href);
      }
    });
  }

  if (candidates.length === 0 && text) {
    const regex = /https?:\/\/[^\s"'<>)\]]+/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const url = match[0].replace(/[.,;]+$/, "");
      if (badLinkRe.test(url)) continue;
      if (goodLinkRe.test(url) && !candidates.includes(url)) {
        candidates.push(url);
      }
    }
  }

  return candidates.slice(0, 3);
}

/** Zero-cost ($0) extraction of clean event/calendar URLs from newsletter HTML & plain text. */
function extractCleanCalendarLinks(
  html: string,
  text: string,
  isGeneralNews: boolean
): Array<{ name: string; url: string }> {
  const results: Array<{ name: string; url: string }> = [];
  const seen = new Set<string>();
  const eventHintRe = /\b(event|events|calendar|festival|concert|show|shows|schedule|things-to-do|holiday|parade|market|theatre|theater|perform|tour|library|museum|exhib|workshop|fair|class)\b/i;
  const badPathRe = /unsubscribe|privacy|terms|policy|preferences|profile|login|account|subscribe|donate|advertise|careers|contact-us|about-us|shop|store|merch|cart|checkout|\.(png|jpg|jpeg|gif|svg|pdf|css|js|ico|xml|rss)(\?|$)|\/feed\/?$/i;

  const normalizeCandidate = (rawUrl: string): string | null => {
    let u = rawUrl.trim().replace(/[.,;)\]]+$/, "");
    // Unwrap FeedBlitz tracking links: https://p.feedblitz.com/t3/.../~www.domain.com/path
    const fbMatch = u.match(/feedblitz\.com\/.*\/~([^?\s]+)/i);
    if (fbMatch) {
      u = fbMatch[1].startsWith("http") ? fbMatch[1] : `https://${fbMatch[1]}`;
    }
    if (!/^https?:\/\//i.test(u)) return null;
    if (BANNED_SPIDER_DOMAINS.test(u) || badPathRe.test(u)) return null;
    try {
      const parsed = new URL(u);
      // Strip tracking params
      ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid", "mc_cid", "mc_eid"].forEach(k => parsed.searchParams.delete(k));
      return parsed.toString();
    } catch {
      return null;
    }
  };

  if (html) {
    const $ = cheerio.load(html);
    $("a[href]").each((_, el) => {
      const href = ($(el).attr("href") || "").trim();
      const label = $(el).text().replace(/\s+/g, " ").trim();
      if (/unsubscribe|privacy|view in browser|email to a friend|update profile|manage/i.test(label)) return;
      const clean = normalizeCandidate(href);
      if (!clean || seen.has(clean)) return;
      if (isGeneralNews && !eventHintRe.test(`${label} ${clean}`)) return;
      seen.add(clean);
      results.push({ name: (label && label.length > 2 ? label : new URL(clean).hostname).slice(0, 120), url: clean });
    });
  }

  if (text) {
    const urlRe = /https?:\/\/[^\s"'<>)\]]+/g;
    let m;
    while ((m = urlRe.exec(text)) !== null) {
      const clean = normalizeCandidate(m[0]);
      if (!clean || seen.has(clean)) continue;
      if (isGeneralNews && !eventHintRe.test(clean)) continue;
      seen.add(clean);
      try {
        results.push({ name: new URL(clean).hostname, url: clean });
      } catch {}
    }
  }

  return results.slice(0, 12);
}

/** Zero-cost ($0) extraction of embedded JSON-LD Schema.org Event blocks from email HTML. */
function extractJsonLdEvents(html: string): any[] {
  if (!html) return [];
  const $ = cheerio.load(html);
  const found: any[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).text() || "{}");
      const items = Array.isArray(data) ? data : (Array.isArray(data["@graph"]) ? data["@graph"] : [data]);
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const t = String(item["@type"] || "");
        if (/Event/i.test(t) && item.name && item.startDate) {
          found.push(item);
        }
      }
    } catch {}
  });
  return found;
}

interface ExtractionResult {
  ok: boolean;
  quotaOrBillingError: boolean;
  errorReason?: string;
  events: any[];
  sources: any[];
  entities: any[];
  facts: any[];
}

async function extractWithGeminiFallback(prompt: string): Promise<ExtractionResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, quotaOrBillingError: true, errorReason: "missing_api_key", events: [], sources: [], entities: [], facts: [] };
  const ai = new GoogleGenAI({ apiKey });
  const models = ["gemini-flash-latest", "gemini-2.5-flash", "gemini-3-flash-preview"];
  let lastBillingOrQuota = false;
  let lastReason = "";

  for (const model of models) {
    try {
      const res = await ai.models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: "application/json" }
      });
      const rawText = (res.text || "").trim();
      const parsed = JSON.parse(rawText || "{}");
      return {
        ok: true,
        quotaOrBillingError: false,
        events: Array.isArray(parsed.events) ? parsed.events : [],
        sources: Array.isArray(parsed.sources) ? parsed.sources : [],
        entities: Array.isArray(parsed.entities) ? parsed.entities : [],
        facts: Array.isArray(parsed.facts) ? parsed.facts : []
      };
    } catch (err: any) {
      const msg = String(err?.message || err);
      lastReason = msg.slice(0, 140);
      if (/402|prepayment credits are depleted|billing|403|API_KEY_INVALID/i.test(msg)) {
        // Account-level billing/credit issue applies across all models — fail fast!
        console.warn(`[GEMINI_CIRCUIT_BREAKER] Account billing/credits error (${msg.slice(0, 100)}). Switching to $0 link/HTML mode.`);
        return { ok: false, quotaOrBillingError: true, errorReason: lastReason, events: [], sources: [], entities: [], facts: [] };
      }
      if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
        lastBillingOrQuota = true;
      }
      console.warn(`[GEMINI_EXTRACT_WARN] Model ${model} failed (${msg.slice(0, 90)}). Retrying fallback...`);
    }
  }
  return { ok: false, quotaOrBillingError: lastBillingOrQuota, errorReason: lastReason, events: [], sources: [], entities: [], facts: [] };
}

export interface IngestionRunOptions {
  /** Stop starting new messages after this many milliseconds (useful for Vercel Cron timeout safety). */
  maxRunMs?: number;
  /** Skip Gemini completely and operate in pure $0 deterministic mode. */
  zeroCostOnly?: boolean;
}

export interface IngestionRunResult {
  success: boolean;
  stoppedEarlyForTimeBudget: boolean;
  geminiUnavailableReason: string | null;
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
  extractionFailuresPreserved: number;
  saleAggregatorsQueued: number;
  spiderSourcesQueued: number;
  entitiesRegistered: number;
  factsRegistered: number;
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
  let geminiAvailable = !options.zeroCostOnly && !!process.env.GEMINI_API_KEY;

  const result: IngestionRunResult = {
    success: true,
    stoppedEarlyForTimeBudget: false,
    geminiUnavailableReason: null,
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
    extractionFailuresPreserved: 0,
    saleAggregatorsQueued: 0,
    spiderSourcesQueued: 0,
    entitiesRegistered: 0,
    factsRegistered: 0,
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
    console.log(`[EMAIL_INGEST] Total messages in INBOX: ${messages.length}`);

    const todayStr = new Date().toISOString().slice(0, 10);
    const threeDaysAgoMs = Date.now() - 3 * 24 * 60 * 60 * 1000;

    // 3. Process each message according to owner's strict tier sequence
    for (const item of messages) {
      if (maxRunMs > 0 && Date.now() - startedAt > maxRunMs) {
        console.log(`[EMAIL_INGEST] Time budget reached (${Math.round((Date.now() - startedAt) / 1000)}s). Leaving remaining messages for next run.`);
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

          // Pattern B: EstateSales.org / EstateSales.NET TD card pattern
          $("td").each((_, el) => {
            const text = $(el).text().replace(/\s+/g, " ").trim();
            if ((text.includes("Sale starts") || text.includes("Bidding starts") || text.includes("starts to close")) && text.length > 50 && text.length < 500) {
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
      // TIER 3: RECOGNIZED RECURRING NEWSLETTERS, CIVIC BULLETINS & VENUES
      // ----------------------------------------------------------------------
      const isKnownNewsletter = KNOWN_NEWSLETTER_DOMAINS.some(d => fLower.includes(d));

      if (isKnownNewsletter) {
        // Fast-path skip for pure retail / subscription promos (saves Gemini quota & cron time)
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
        console.log(`[TIER 3 - NEWSLETTER] UID ${item.uid}: "${item.subject.slice(0, 55)}"...`);

        const readLock = await client.getMailboxLock("INBOX");
        let emailText = "";
        let emailHtml = "";
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            emailHtml = parsed.html || "";
            emailText = parsed.text || emailHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "";
          }
        } finally {
          readLock.release();
        }

        // 3A. Zero-cost ($0) JSON-LD extraction from email HTML
        let deterministicHits = 0;
        const jsonLdEvents = extractJsonLdEvents(emailHtml);
        for (const je of jsonLdEvents) {
          const addr = je.location?.address;
          const city = typeof addr === "object" ? addr.addressLocality : null;
          const region = typeof addr === "object" ? addr.addressRegion : null;
          const country = typeof addr === "object" ? addr.addressCountry : null;
          const street = typeof addr === "object" ? addr.streetAddress : (typeof addr === "string" ? addr : null);
          if (!city) continue;
          const outcome = await publishEvent({
            origin: "crawler",
            kind: "event",
            title: String(je.name),
            venue: je.location?.name || null,
            venueAddress: street || null,
            startTime: null,
            eventDate: String(je.startDate),
            details: je.description ? String(je.description).slice(0, 600) : null,
            officialInfoUrl: je.url || null,
            source: item.subject,
            sourceUrl: je.url || "https://www.livetimedata.com",
            location: { city, region, country, address: street }
          });
          if (outcome.outcome === "published") {
            result.newslettersPublishedLive++;
            deterministicHits++;
          } else if (outcome.outcome === "pending_review") {
            result.newslettersPendingReview++;
            deterministicHits++;
          } else if (outcome.outcome === "duplicate") {
            result.newslettersDuplicates++;
          }
        }

        // 3B. Zero-cost ($0) direct calendar/event URL discovery -> Spider Lifecycle (`sources`)
        const discoveredLinks = extractCleanCalendarLinks(emailHtml, emailText, isGeneralNews);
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
            deterministicHits++;
          } catch {}
        }

        // 3C. Optional Gemini inline-text extraction (skipped automatically if circuit breaker tripped on 402/429)
        let shouldArchive = true;
        const isRecentEmail = item.internalDate.getTime() >= threeDaysAgoMs;

        if (geminiAvailable && emailText.length >= 80) {
          const prompt = `Extract physical upcoming events, direct calendar URLs, local venues/entities, and local facts from this newsletter.
Reference date: Today is ${todayStr}.
Strict Rules:
1. ONLY current/future physical in-person events (${todayStr} or later). Discard past events and discard online/virtual webinars.
2. Accurate geography ONLY as stated by the newsletter (never default a city/state/country; use ISO-2 country_code like "US" or "GB").
3. Verified start times (e.g. "7:30 PM", "10:00 AM", or "All Day" for festivals/exhibits). If unconfirmed, leave start_time as null (do NOT invent a time).
4. Only provide venue_address if a real street address is stated in the email; otherwise leave venue_address null.
5. Direct venue/festival/municipal calendar URLs only for sources (NO Bandsintown, Eventbrite, Ticketmaster, or social media links).

Sender: ${item.fromName} <${item.fromAddr}>
Subject: ${item.subject}
Content:
${emailText.slice(0, 32000)}

Respond ONLY in valid JSON:
{
  "events": [
    {
      "title": "", "city_name": "", "state_name": "", "country_code": "",
      "category": "Community | Music & Concerts | Festivals & Fairs | Theatre & Performing Arts | Sports & Recreation | Arts & Culture | Food & Drink | Kids & Family",
      "venue": "", "venue_address": null, "start_time": null, "event_date": "YYYY-MM-DD HH:mm:ss", "details": "", "official_info_url": null
    }
  ],
  "sources": [{"name": "", "url": "", "city": "", "state": ""}],
  "entities": [{"name": "", "entity_type": "venue | business | organization | civic", "city_name": "", "state_name": "", "website_url": null}],
  "facts": [{"city_name": "", "state_name": "", "title": "", "description": "", "category": "history | trivia | landmark"}]
}`;

          const extracted = await extractWithGeminiFallback(prompt);

          if (!extracted.ok) {
            if (extracted.quotaOrBillingError) {
              geminiAvailable = false;
              result.geminiUnavailableReason = extracted.errorReason || "quota_or_billing_error";
            }
            // Only hold recent linkless local event newsletters in INBOX when Gemini is down;
            // older digests or newsletters whose links were already queued into Spider Lifecycle can be archived cleanly.
            if (!isGeneralNews && isRecentEmail && deterministicHits === 0) {
              shouldArchive = false;
              result.extractionFailuresPreserved++;
              console.log(`  ~ [Preserved in INBOX] Recent linkless local event UID ${item.uid} (Gemini unavailable).`);
            }
          } else {
            for (const ev of extracted.events) {
              if (!ev.title || !ev.city_name || !ev.event_date) continue;
              const outcome = await publishEvent({
                origin: "crawler",
                kind: "event",
                title: ev.title,
                venue: ev.venue || null,
                venueAddress: ev.venue_address || null,
                startTime: ev.start_time || null,
                eventDate: ev.event_date,
                details: ev.details || null,
                category: ev.category || "Community",
                officialInfoUrl: ev.official_info_url || null,
                source: item.subject,
                sourceUrl: ev.official_info_url || "https://www.livetimedata.com",
                location: {
                  city: ev.city_name,
                  region: ev.state_name || null,
                  country: ev.country_code || null,
                  address: ev.venue_address || null
                }
              });

              if (outcome.outcome === "published") {
                result.newslettersPublishedLive++;
                console.log(`    + [Live Event ${outcome.id}] ${ev.title} (${ev.city_name})`);
              } else if (outcome.outcome === "pending_review") {
                result.newslettersPendingReview++;
              } else if (outcome.outcome === "duplicate") {
                result.newslettersDuplicates++;
              } else {
                result.newslettersRejected++;
              }
            }

            for (const src of extracted.sources) {
              if (!src.url || !src.url.startsWith("http") || BANNED_SPIDER_DOMAINS.test(src.url)) continue;
              try {
                await sql`
                  INSERT INTO sources (
                    name, url, city_name, state_name, source_type, status, phase, next_scrape_due, scrape_interval_days, created_at, updated_at
                  ) VALUES (
                    ${src.name || "Discovered Calendar"}, ${src.url}, ${src.city || null}, ${src.state || null}, 'html_calendar', 'active', 'discovery', NOW(), 30, NOW(), NOW()
                  )
                  ON CONFLICT (url) DO UPDATE SET
                    status = 'active',
                    next_scrape_due = LEAST(sources.next_scrape_due, NOW()),
                    updated_at = NOW();
                `;
                result.spiderSourcesQueued++;
              } catch {}
            }

            for (const ent of extracted.entities) {
              if (!ent.name || !ent.city_name) continue;
              try {
                const norm = ent.name.toLowerCase().replace(/[^a-z0-9]/g, "");
                const check = await sql`
                  SELECT id FROM entities 
                  WHERE (normalized_name = ${norm} OR LOWER(name) = LOWER(${ent.name}))
                    AND LOWER(city_name) = LOWER(${ent.city_name})
                  LIMIT 1;
                `;
                if (check.rows.length === 0) {
                  await sql`
                    INSERT INTO entities (
                      name, normalized_name, entity_type, subtype, city_name, state_name,
                      country_code, website_url, verification_status
                    ) VALUES (
                      ${ent.name}, ${norm}, ${ent.entity_type || "venue"}, 'general',
                      ${ent.city_name}, ${ent.state_name || ""}, null,
                      ${ent.website_url || null}, 'verified'
                    );
                  `;
                  result.entitiesRegistered++;
                }
              } catch {}
            }

            for (const f of extracted.facts) {
              if (!f.title || !f.city_name) continue;
              try {
                const check = await sql`
                  SELECT id FROM city_fun_facts 
                  WHERE LOWER(city_name) = LOWER(${f.city_name}) 
                    AND LOWER(title) = LOWER(${f.title})
                  LIMIT 1;
                `;
                if (check.rows.length === 0) {
                  await sql`
                    INSERT INTO city_fun_facts (
                      city_name, state_name, country_name, title, description, category, scope,
                      source_attribution, contributed_by, is_approved, status
                    ) VALUES (
                      ${f.city_name}, ${f.state_name || ""}, null,
                      ${f.title}, ${f.description}, ${f.category || "history"}, 'city',
                      ${item.subject}, 'LiveTimeData Newsletter Miner', true, 'approved'
                    );
                  `;
                  result.factsRegistered++;
                }
              } catch {}
            }
          }
        } else if (!geminiAvailable && !isGeneralNews && isRecentEmail && deterministicHits === 0) {
          shouldArchive = false;
          result.extractionFailuresPreserved++;
          console.log(`  ~ [Preserved in INBOX] Recent linkless local event UID ${item.uid} (Gemini unavailable).`);
        }

        if (shouldArchive) {
          const moveLock = await client.getMailboxLock("INBOX");
          try {
            await client.messageMove(item.uid.toString(), "Newsletters", { uid: true });
            result.emailsArchivedNewsletters++;
          } finally {
            moveLock.release();
          }
        }
        continue;
      }

      // ----------------------------------------------------------------------
      // TIER 4: PERSONAL / DIRECT EVENT & SALE SUBMISSIONS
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

      if (looksLikePersonalEventOrSale && geminiAvailable) {
        console.log(`[TIER 4 - PERSONAL SUBMISSION] Processing UID ${item.uid}: "${item.subject}"...`);
        const readLock = await client.getMailboxLock("INBOX");
        let bodyText = "";
        try {
          const msg = await client.fetchOne(item.uid.toString(), { source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source);
            bodyText = parsed.text || parsed.html?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "";
          }
        } finally {
          readLock.release();
        }

        let publishedAny = false;
        if (bodyText.length >= 40) {
          const prompt = `Extract physical in-person event or yard/garage/estate sale details from this direct email submission.
Reference date: Today is ${todayStr}.
Rules:
1. Only extract real physical events or sales with a date on or after ${todayStr}.
2. For sales, leave start_time null if unstated (NEVER invent a time).
3. Only include city/state/country/address actually stated in the email.

Subject: ${item.subject}
From: ${item.fromName} <${item.fromAddr}>
Body:
${bodyText.slice(0, 10000)}

Respond ONLY in valid JSON:
{
  "events": [
    {
      "title": "", "city_name": "", "state_name": "", "country_code": "", "venue": "", "venue_address": null,
      "start_time": null, "event_date": "YYYY-MM-DD HH:mm:ss", "details": "", "category": "Yard & Estate Sales | Community | Music & Concerts | Festivals & Fairs",
      "kind": "sale or event"
    }
  ]
}`;
          const extracted = await extractWithGeminiFallback(prompt);
          if (!extracted.ok && extracted.quotaOrBillingError) {
            geminiAvailable = false;
            result.geminiUnavailableReason = extracted.errorReason || "quota_or_billing_error";
          } else if (extracted.ok) {
            for (const ev of extracted.events) {
              if (!ev.title || !ev.city_name || !ev.event_date) continue;
              const outcome = await publishEvent({
                origin: "user_submission",
                kind: ev.kind === "sale" ? "sale" : "event",
                title: ev.title,
                venue: ev.venue || null,
                venueAddress: ev.venue_address || null,
                startTime: ev.start_time || null,
                eventDate: ev.event_date,
                details: ev.details || null,
                category: ev.category || (ev.kind === "sale" ? "Yard & Estate Sales" : "Community"),
                userEmail: item.fromAddr,
                userName: item.fromName || null,
                source: `Direct Email from ${item.fromAddr}`,
                location: {
                  city: ev.city_name,
                  region: ev.state_name || null,
                  country: ev.country_code || null,
                  address: ev.venue_address || null
                }
              });

              if (outcome.outcome === "published" || outcome.outcome === "duplicate") {
                publishedAny = true;
                if (outcome.outcome === "published") {
                  result.personalPublishedLive++;
                  console.log(`    + [Live Personal Event ${outcome.id}] ${ev.title} (${ev.city_name})`);
                }
              }
            }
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
