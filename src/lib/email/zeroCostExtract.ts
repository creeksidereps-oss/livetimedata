// src/lib/email/zeroCostExtract.ts
//
// 100% $0 Deterministic Email Extractor (ZERO Gemini / ZERO AI credits).
//
// Provides:
//   1. Safe opt-in confirmation link extraction (never clicks unsubscribe/opt-out/tracking pixels).
//   2. Newsletter tracker redirect unwrapping (Constant Contact cc.rs6.net, Mailchimp list-manage.com,
//      FeedBlitz /~domain/, SendGrid, Mandrill) to uncover real venue/calendar URLs for Spider Lifecycle.
//   3. Embedded JSON-LD Schema.org Event extraction.
//   4. .ics (iCalendar) attachment & Google Calendar link extraction.
//   5. Deterministic inline plain-text / HTML event & personal sale extraction (dates, explicit times,
//      street addresses, single-venue CAN-SPAM footer addresses) with ZERO location/time fabrication.

import * as cheerio from "cheerio";
import { isNonEventTitle } from "@/lib/events/crawl/helpers";
import { extractGoogleCalendarIds } from "@/lib/discovery/library-adapters";

const MONTHS: Record<string, string> = {
  jan: "01", january: "01",
  feb: "02", february: "02",
  mar: "03", march: "03",
  apr: "04", april: "04",
  may: "05",
  jun: "06", june: "06",
  jul: "07", july: "07",
  aug: "08", august: "08",
  sep: "09", sept: "09", september: "09",
  oct: "10", october: "10",
  nov: "11", november: "11",
  dec: "12", december: "12"
};

export const BANNED_SPIDER_DOMAINS = /bandsintown\.com|seated\.com|eventbrite\.com|ticketmaster\.com|livenation\.com|purplepass\.com|stubhub\.com|vividseats\.com|seatgeek\.com|feverup\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|tiktok\.com|linkedin\.com|pinterest\.com|constantcontact\.com|mailchi\.mp|list-manage\.com|cc\.rs6\.net|r20\.rs6\.net|feedblitz\.com|sendgrid\.net|hubspotlinks\.com|mandrillapp\.com|google\.com|apple\.com|amazon\.com|vimeo\.com|spotify\.com|mailto:|unsubscribe|(^|\/\/)(?:elink[a-z0-9]*\.|links?-\d+\.govdelivery\.com|link\.email\.|link\.i\.|email\.editor\.|email\.mail\.|e\.marketing\.|sendmail\.|click\.|track\.)|\/e3t\/Ctc\//i;

const TRACKER_WRAPPER_RE = /cc\.rs6\.net\/tn\.jsp|r20\.rs6\.net\/tn\.jsp|list-manage\.com\/track\/click|us\d*\.list-manage\.com\/|sendgrid\.net\/ls\/click|mandrillapp\.com\/track\/click|ctrk\.klclick|trk\.klclick|(?:^|\/\/)(?:elink[a-z0-9]*\.|links?-\d+\.govdelivery\.com|link\.email\.|link\.i\.|email\.editor\.|email\.mail\.|e\.marketing\.|sendmail\.|marketing\.|go\.[a-z0-9-]+\.[a-z]+\/e3t\/)|\/e3t\/Ctc\//i;

const BAD_PATH_RE = /unsubscribe|opt[-_]?out|privacy|terms|policy|preferences|profile|login|account|subscribe|donate|advertise|careers|contact-us|about-us|shop|store|merch|cart|checkout|gift-?card|\.(png|jpg|jpeg|gif|svg|pdf|css|js|ico|xml|rss)(\?|$)|\/feed\/?$/i;

const EVENT_HINT_RE = /\b(event|events|calendar|festival|concert|show|shows|schedule|things-to-do|holiday|parade|market|theatre|theater|perform|tour|library|museum|exhib|workshop|fair|class|open-?house|release|santa|winter|christmas|lights)\b/i;

const TRACKING_PARAMS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "fbclid", "gclid", "mc_cid", "mc_eid", "ct", "e", "_hsenc", "_hsmi", "trk"
];

/** Single-venue / single-organization senders whose CAN-SPAM footer address IS their physical venue address. */
export const SINGLE_VENUE_SENDER_DOMAINS = [
  "broadbranchdistillery.com",
  "rainbowmagicalpacafarm.com",
  "mywatermark.org",
  "frostbankcenter.com",
  "mshpa.org",
  "catawbascience.org",
  "mycvagreensboro.org",
  "wildapricot.org",
  "fpatheatre.com",
  "narroway.net",
  "wixemails.com",
  "tate.org.uk"
];

export interface ParsedAddress {
  street: string;
  city: string;
  state: string;
  zip: string;
  full: string;
}

export interface ZeroCostEventCandidate {
  title: string;
  eventDate: string; // YYYY-MM-DD or YYYY-MM-DD HH:mm:ss
  startTime: string | null; // Explicit time only; null if unstated
  venue: string | null;
  venueAddress: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  details: string | null;
  officialInfoUrl: string | null;
  category: string;
  kind: "event" | "sale";
}

export function cleanDestinationUrl(rawUrl: string): string | null {
  let u = rawUrl.trim().replace(/[.,;)\]]+$/, "");
  // Unwrap FeedBlitz tracking links directly in memory (0 network calls)
  const fbMatch = u.match(/feedblitz\.com\/.*\/~([^?\s]+)/i);
  if (fbMatch) {
    u = fbMatch[1].startsWith("http") ? fbMatch[1] : `https://${fbMatch[1]}`;
  }
  if (!/^https?:\/\//i.test(u)) return null;
  // Exempt & normalize public Google Calendar embeds / share links / .ics feeds into direct basic.ics URLs
  if (/(?:calendar\.google\.com|(?:www\.)?google\.com)\/calendar\//i.test(u)) {
    const calIds = extractGoogleCalendarIds(u);
    if (calIds.length > 0) {
      return `https://calendar.google.com/calendar/ical/${encodeURIComponent(calIds[0])}/public/basic.ics`;
    }
    return null;
  }
  if (BANNED_SPIDER_DOMAINS.test(u) || BAD_PATH_RE.test(u)) return null;
  try {
    const parsed = new URL(u);
    for (const k of TRACKING_PARAMS) parsed.searchParams.delete(k);
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Follow up to 2 HTTP redirect hops (HEAD then manual GET) on a newsletter click-tracker to uncover its real destination URL ($0). */
async function unwrapTrackerUrl(trackerUrl: string): Promise<string | null> {
  let current = trackerUrl;
  for (let hop = 0; hop < 2; hop++) {
    try {
      let res = await fetch(current, {
        method: "HEAD",
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; LiveTimeDataBot/1.0)" },
        signal: AbortSignal.timeout(3500)
      });
      if (res.status === 405 || res.status === 403 || !res.headers.get("location")) {
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          // ok
        } else {
          res = await fetch(current, {
            method: "GET",
            redirect: "manual",
            headers: { "User-Agent": "Mozilla/5.0 (compatible; LiveTimeDataBot/1.0)" },
            signal: AbortSignal.timeout(3500)
          });
        }
      }
      const loc = res.headers.get("location");
      if (!loc) break;
      const nextUrl = new URL(loc, current).toString();
      if (!TRACKER_WRAPPER_RE.test(nextUrl)) {
        return cleanDestinationUrl(nextUrl);
      }
      current = nextUrl;
    } catch {
      return null;
    }
  }
  return cleanDestinationUrl(current);
}

/** Extract clean, real venue/calendar URLs from email HTML + text, unwrapping Constant Contact / Mailchimp / FeedBlitz trackers ($0). */
export async function extractCleanCalendarLinksWithUnwrap(
  html: string,
  text: string,
  isGeneralNews: boolean,
  maxTrackerUnwraps = 6
): Promise<Array<{ name: string; url: string }>> {
  const results: Array<{ name: string; url: string }> = [];
  const seen = new Set<string>();
  const trackerQueue: Array<{ label: string; url: string }> = [];
  const seenTrackers = new Set<string>();

  const badLabelRe = /unsubscribe|privacy|terms|view (this email )?in your browser|view as webpage|email to a friend|update profile|manage|constant contact|forward to|facebook|instagram|twitter|youtube|linkedin|shop|store|buy now|gift card/i;

  if (html) {
    const $ = cheerio.load(html);
    $("a[href]").each((_, el) => {
      const href = ($(el).attr("href") || "").trim();
      const label = $(el).text().replace(/\s+/g, " ").trim();
      if (!/^https?:\/\//i.test(href)) return;
      if (badLabelRe.test(label)) return;

      // Queue tracker links (Constant Contact / Mailchimp) for lightweight redirect unwrapping
      if (TRACKER_WRAPPER_RE.test(href)) {
        if (isGeneralNews && !EVENT_HINT_RE.test(label)) return;
        // Skip empty-text image links when we already have labeled links, or keep if limited
        if (!seenTrackers.has(href) && label.length >= 2) {
          seenTrackers.add(href);
          trackerQueue.push({ label, url: href });
        }
        return;
      }

      const clean = cleanDestinationUrl(href);
      if (!clean || seen.has(clean)) return;
      if (isGeneralNews && !EVENT_HINT_RE.test(`${label} ${clean}`)) return;
      seen.add(clean);
      try {
        results.push({ name: (label && label.length > 2 ? label : new URL(clean).hostname).slice(0, 120), url: clean });
      } catch {}
    });
  }

  if (text) {
    const urlRe = /https?:\/\/[^\s"'<>)\]]+/g;
    let m;
    while ((m = urlRe.exec(text)) !== null) {
      const raw = m[0];
      if (TRACKER_WRAPPER_RE.test(raw)) continue;
      const clean = cleanDestinationUrl(raw);
      if (!clean || seen.has(clean)) continue;
      if (isGeneralNews && !EVENT_HINT_RE.test(clean)) continue;
      seen.add(clean);
      try {
        results.push({ name: new URL(clean).hostname, url: clean });
      } catch {}
    }
  }

  // Unwrap up to `maxTrackerUnwraps` Constant Contact / Mailchimp redirects in parallel ($0)
  if (trackerQueue.length > 0 && results.length < 10) {
    // Prioritize links whose anchor text hints at events/calendars/registration
    trackerQueue.sort((a, b) => {
      const aHint = EVENT_HINT_RE.test(a.label) || /learn more|register|tickets|rsvp|details|sign up|calendar/i.test(a.label) ? 1 : 0;
      const bHint = EVENT_HINT_RE.test(b.label) || /learn more|register|tickets|rsvp|details|sign up|calendar/i.test(b.label) ? 1 : 0;
      return bHint - aHint;
    });

    const batch = trackerQueue.slice(0, maxTrackerUnwraps);
    const unwrapped = await Promise.all(
      batch.map(async item => ({ label: item.label, url: await unwrapTrackerUrl(item.url) }))
    );

    for (const item of unwrapped) {
      if (!item.url || seen.has(item.url)) continue;
      if (isGeneralNews && !EVENT_HINT_RE.test(`${item.label} ${item.url}`)) continue;
      seen.add(item.url);
      try {
        results.push({
          name: (item.label && item.label.length > 2 ? item.label : new URL(item.url).hostname).slice(0, 120),
          url: item.url
        });
      } catch {}
    }
  }

  return results.slice(0, 12);
}

/** Extract only genuine confirmation/opt-in URLs from a verification email (never unsubscribe/optout/tracking pixels). */
export function extractSafeConfirmationLinks(html: string, text: string): string[] {
  const badLinkRe = /unsubscribe|opt[-_]?out|remove|privacy|terms|policy|preferences|manage|facebook\.com|twitter\.com|instagram\.com|linkedin\.com|youtube\.com|\.(png|jpg|jpeg|gif|svg|ico)(\?|$)|\/o\//i;
  const goodLinkRe = /confirm|verify|opt[-_]?in|subscribe|activate|validate|token|transactional|proc\.php/i;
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

/** Parse a US street address from free text (returns null if no numeric street address is present). */
export function extractStreetAddressFromText(text: string): ParsedAddress | null {
  if (!text) return null;
  const normalized = text.replace(/\r?\n/g, ", ").replace(/\s+/g, " ");
  // Match: 123 Main St, City Name, ST 12345  OR  123 N. Main Street, Suite 100, City, ST 12345
  const re = /\b(\d{1,6}\s+[A-Za-z0-9.#\- ]{3,55}?(?:St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Hwy|Highway|Pkwy|Parkway|Pl|Place|Cir|Circle|Ter|Terrace|Trail|Trl|Pike|Loop|Sq|Square|Run|Pass|Park|Row|Walk)\b\.?(?:\s*(?:Suite|Ste|Unit|Apt|#)\s*[A-Za-z0-9\-]+)?)\s*[,\|]\s*([A-Za-z][A-Za-z .'-]{1,30})\s*,\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)?\b/i;
  const m = normalized.match(re);
  if (!m) return null;
  const street = m[1].trim();
  const city = m[2].trim();
  const state = m[3].trim().toUpperCase();
  const zip = (m[4] || "").trim();
  // Exclude common non-state 2-letter false positives
  if (/^(AM|PM|ET|CT|MT|PT|NO|OR|IN|OF|TO|BY|AT|ON|IS|IT|US|UK)$/i.test(state) && !zip) {
    // Allow IN / OR only if zip is present to avoid English word false matches
    if (state === "IN" || state === "OR") return null;
    if (!/^(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)$/.test(state)) return null;
  }
  const full = `${street}, ${city}, ${state}${zip ? ` ${zip}` : ""}`;
  return { street, city, state, zip, full };
}

/** Extract an explicit date (YYYY-MM-DD) and optional explicit start time from text, with year-rollover protection. */
export function extractDateAndTimeFromText(
  text: string,
  refDate: Date = new Date()
): { isoDate: string | null; startTime: string | null } {
  if (!text) return { isoDate: null, startTime: null };
  const clean = text.replace(/\s+/g, " ");

  let isoDate: string | null = null;

  // 1. "December 12th, 2026" / "Dec. 12" / "January 4, 2027"
  const m1 = clean.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:[,\s]+(202\d))?\b/i);
  if (m1) {
    const mon = MONTHS[m1[1].toLowerCase()];
    const dayNum = parseInt(m1[2], 10);
    if (mon && dayNum >= 1 && dayNum <= 31) {
      let yr = m1[3] ? parseInt(m1[3], 10) : refDate.getFullYear();
      if (!m1[3]) {
        const refMonth = refDate.getMonth() + 1;
        const targetMonth = parseInt(mon, 10);
        if (refMonth >= 11 && targetMonth <= 2) yr += 1;
      }
      isoDate = `${yr}-${mon}-${String(dayNum).padStart(2, "0")}`;
    }
  }

  // 2. Fallback: numeric date "12/18/2026" or "12/18/26"
  if (!isoDate) {
    const m2 = clean.match(/\b(\d{1,2})\/(\d{1,2})\/(202\d|2\d)\b/);
    if (m2) {
      const monNum = parseInt(m2[1], 10);
      const dayNum = parseInt(m2[2], 10);
      const yr = m2[3].length === 2 ? 2000 + parseInt(m2[3], 10) : parseInt(m2[3], 10);
      if (monNum >= 1 && monNum <= 12 && dayNum >= 1 && dayNum <= 31) {
        isoDate = `${yr}-${String(monNum).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
      }
    }
  }

  // 3. Explicit start time ONLY (no fabrication!)
  let startTime: string | null = null;
  const tm = clean.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (tm) {
    const hr = parseInt(tm[1], 10);
    const min = tm[2] || "00";
    const ampm = tm[3].replace(/\./g, "").toUpperCase();
    if (hr >= 1 && hr <= 12) {
      startTime = `${hr}:${min} ${ampm}`;
    }
  }

  return { isoDate, startTime };
}

/** Zero-cost ($0) extraction of embedded JSON-LD Schema.org Event blocks from email HTML. */
export function extractJsonLdEvents(html: string): ZeroCostEventCandidate[] {
  if (!html) return [];
  const $ = cheerio.load(html);
  const found: ZeroCostEventCandidate[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).text() || "{}");
      const items = Array.isArray(data) ? data : (Array.isArray(data["@graph"]) ? data["@graph"] : [data]);
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const t = String(item["@type"] || "");
        if (/Event/i.test(t) && item.name && item.startDate) {
          const addr = item.location?.address;
          const city = typeof addr === "object" ? (addr.addressLocality || null) : null;
          const region = typeof addr === "object" ? (addr.addressRegion || null) : null;
          const country = typeof addr === "object" ? (addr.addressCountry || null) : null;
          const street = typeof addr === "object" ? (addr.streetAddress || null) : (typeof addr === "string" ? addr : null);
          const startStr = String(item.startDate);
          const tmMatch = startStr.match(/T(\d{2}):(\d{2})/);
          let startTime: string | null = null;
          if (tmMatch) {
            let hr = parseInt(tmMatch[1], 10);
            const min = tmMatch[2];
            if (!(hr === 0 && min === "00")) {
              const ampm = hr >= 12 ? "PM" : "AM";
              if (hr > 12) hr -= 12;
              if (hr === 0) hr = 12;
              startTime = `${hr}:${min} ${ampm}`;
            }
          }
          found.push({
            title: String(item.name).trim(),
            eventDate: startStr.slice(0, 10),
            startTime,
            venue: item.location?.name ? String(item.location.name).trim() : null,
            venueAddress: street,
            city,
            region,
            country,
            details: item.description ? String(item.description).slice(0, 600).trim() : null,
            officialInfoUrl: item.url ? String(item.url) : null,
            category: "Community",
            kind: "event"
          });
        }
      }
    } catch {}
  });
  return found;
}

/** Zero-cost ($0) parser for .ics attachments and Google Calendar links. */
export function extractCalendarAttachmentsAndLinks(
  attachments: Array<{ filename?: string; contentType?: string; content?: Buffer }>,
  html: string,
  text: string
): ZeroCostEventCandidate[] {
  const results: ZeroCostEventCandidate[] = [];

  // 1. Parse .ics attachments
  for (const att of attachments || []) {
    const isIcs = (att.contentType || "").includes("text/calendar") || /\.ics$/i.test(att.filename || "");
    if (!isIcs || !att.content) continue;
    const raw = att.content.toString("utf8").replace(/\r?\n[ \t]/g, "");
    const vevents = raw.split(/BEGIN:VEVENT/i).slice(1);
    for (const block of vevents) {
      const getField = (name: string): string | null => {
        const m = block.match(new RegExp(`^${name}(?:;[^:]*)?:(.*)$`, "im"));
        return m ? m[1].replace(/\\n/g, " ").replace(/\\,/g, ",").trim() : null;
      };
      const summary = getField("SUMMARY");
      const dtstart = getField("DTSTART");
      const locStr = getField("LOCATION");
      const desc = getField("DESCRIPTION");
      const url = getField("URL");
      if (!summary || !dtstart) continue;

      const dm = dtstart.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/);
      if (!dm) continue;
      const isoDate = `${dm[1]}-${dm[2]}-${dm[3]}`;
      let startTime: string | null = null;
      if (dm[4] && dm[5]) {
        let hr = parseInt(dm[4], 10);
        const ampm = hr >= 12 ? "PM" : "AM";
        if (hr > 12) hr -= 12;
        if (hr === 0) hr = 12;
        startTime = `${hr}:${dm[5]} ${ampm}`;
      }
      const addr = locStr ? extractStreetAddressFromText(locStr) : null;
      results.push({
        title: summary,
        eventDate: isoDate,
        startTime,
        venue: locStr ? locStr.split(",")[0].trim() : null,
        venueAddress: addr?.full || locStr || null,
        city: addr?.city || null,
        region: addr?.state || null,
        country: addr ? "US" : null,
        details: desc ? desc.slice(0, 600) : null,
        officialInfoUrl: url || null,
        category: "Community",
        kind: "event"
      });
    }
  }

  // 2. Parse Google Calendar "Add to Calendar" links
  const allStr = `${html || ""} ${text || ""}`;
  const gcalRe = /https?:\/\/calendar\.google\.com\/calendar\/render\?[^\s"'<>]+/gi;
  let gm;
  while ((gm = gcalRe.exec(allStr)) !== null) {
    try {
      const u = new URL(gm[0].replace(/&amp;/g, "&"));
      const title = u.searchParams.get("text");
      const dates = u.searchParams.get("dates");
      const locStr = u.searchParams.get("location");
      const details = u.searchParams.get("details");
      if (!title || !dates) continue;
      const dm = dates.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/);
      if (!dm) continue;
      const isoDate = `${dm[1]}-${dm[2]}-${dm[3]}`;
      let startTime: string | null = null;
      if (dm[4] && dm[5]) {
        let hr = parseInt(dm[4], 10);
        const ampm = hr >= 12 ? "PM" : "AM";
        if (hr > 12) hr -= 12;
        if (hr === 0) hr = 12;
        startTime = `${hr}:${dm[5]} ${ampm}`;
      }
      const addr = locStr ? extractStreetAddressFromText(locStr) : null;
      results.push({
        title: title.trim(),
        eventDate: isoDate,
        startTime,
        venue: locStr ? locStr.split(",")[0].trim() : null,
        venueAddress: addr?.full || locStr || null,
        city: addr?.city || null,
        region: addr?.state || null,
        country: addr ? "US" : null,
        details: details ? details.slice(0, 600).trim() : null,
        officialInfoUrl: null,
        category: "Community",
        kind: "event"
      });
    } catch {}
  }

  return results;
}

function inferCategory(text: string, isSale: boolean): string {
  if (isSale) {
    return /\bauction\b/i.test(text) ? "Auctions & Estate Sales" : "Yard & Estate Sales";
  }
  if (/\b(concert|music|band|symphony|choir|jazz|rock|tour)\b/i.test(text)) return "Music & Concerts";
  if (/\b(theatre|theater|play|musical|comedy|nutcracker|opera|ballet|broadway|stage)\b/i.test(text)) return "Theatre & Performing Arts";
  if (/\b(festival|fair|parade|holiday|christmas|santa|lights|market|winterfest)\b/i.test(text)) return "Festivals & Fairs";
  if (/\b(bourbon|whiskey|rum|brewery|distillery|wine|tasting|taco|food|dining|bbq)\b/i.test(text)) return "Food & Drink";
  if (/\b(museum|art|gallery|exhibit|exhibition|painting|sculpture)\b/i.test(text)) return "Arts & Culture";
  if (/\b(kids|family|children|library|storytime|camp|farm|alpaca)\b/i.test(text)) return "Kids & Family";
  if (/\b(race|5k|run|golf|basketball|football|soccer|baseball|hockey|game|tournament)\b/i.test(text)) return "Sports & Recreation";
  return "Community";
}

const VALID_US_STATES = new Set([
  "AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC","IN"
]);

/** Build a map of explicitly stated "City -> { state, country }" pairs found anywhere in the email (including CAN-SPAM footer). */
function extractCityRegionMap(text: string): Map<string, { state: string; country: string }> {
  const map = new Map<string, { state: string; country: string }>();
  if (!text) return map;
  const normalized = text.replace(/\r?\n/g, ", ").replace(/\s+/g, " ");
  const re = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s*,\s*([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    const city = m[1].trim();
    const st = m[2].trim().toUpperCase();
    const zip = m[3] || "";
    if (!VALID_US_STATES.has(st)) continue;
    if ((st === "IN" || st === "OR") && !zip) continue;
    if (/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/i.test(city)) continue;
    map.set(city.toLowerCase(), { state: st, country: "US" });
  }
  return map;
}

/**
 * Parse a street address that omits the state (e.g. "155 Northcross Ln, Statesville") ONLY when
 * that exact city is explicitly paired with a state elsewhere in the same email (zero defaults).
 */
function extractCityMatchedStreetAddress(
  blockText: string,
  cityRegionMap: Map<string, { state: string; country: string }>
): ParsedAddress | null {
  if (!blockText || cityRegionMap.size === 0) return null;
  const normalized = blockText.replace(/\r?\n/g, ", ").replace(/\s+/g, " ");
  const re = /\b(\d{1,6}\s+[A-Za-z0-9.#\- ]{3,55}?(?:St|Street|Rd|Road|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Hwy|Highway|Pkwy|Parkway|Pl|Place|Cir|Circle|Ter|Terrace|Trail|Trl|Pike|Loop|Sq|Square|Run|Pass|Park|Row|Walk)\b\.?(?:\s*(?:Suite|Ste|Unit|Apt|#)\s*[A-Za-z0-9\-]+)?)\s*[,\|]\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    const street = m[1].trim();
    const words = m[2].trim().split(/\s+/);
    // Try longest multi-word city match first (e.g. "Salt Lake City" -> "New York" -> "Statesville")
    for (let len = words.length; len >= 1; len--) {
      const city = words.slice(0, len).join(" ");
      const hit = cityRegionMap.get(city.toLowerCase());
      if (hit) {
        return {
          street,
          city,
          state: hit.state,
          zip: "",
          full: `${street}, ${city}, ${hit.state}`
        };
      }
    }
  }
  return null;
}

const GENERIC_CTA_RE = /^(?:event details|more details(?: here)?|read more|learn more|click here|register(?: now)?|get tickets|buy tickets|rsvp|sign up|view details|view calendar|see more|details|tickets|last chance|special event|upcoming events?|save the date|plan ahead|featured event|member events?|view as webpage)$/i;

const NON_EVENT_NEWSLETTER_RE = /\b(webinar|zoom meeting|virtual only|online only|online(?:\s+\w+){0,2}\s+auction|ships!|ministry budget|budget meeting|annual budget|a season of |holiday hours|will be closed|order by |deadline for|save \d+%|discount tickets|gift subscription|unsubscribe)\b/i;

function extractVenueFromBlock(blockText: string, addr: ParsedAddress, allowFooterAddress: boolean, fromName: string): string {
  // 1. "📍 Venue Name, 155 Northcross Ln" or "Location: Venue Name, 155 Northcross Ln"
  const pinMatch = blockText.match(/(?:📍|Location\s*:|Venue\s*:|Where\s*:)\s*([^,\n|]{3,70}?)\s*[,\-–|]\s*\d{1,6}\s+/i);
  if (pinMatch && !/^\d/.test(pinMatch[1].trim())) {
    return pinMatch[1].trim();
  }
  // 2. "at Venue Name, 155 Northcross Ln" or "at Venue Name (155 Northcross Ln)"
  const atMatch = blockText.match(/\bat\s+([A-Z][A-Za-z0-9 '&.\-]{2,65}?)\s*(?:,|\()\s*\d{1,6}\s+/);
  if (atMatch && !/^\d/.test(atMatch[1].trim())) {
    return atMatch[1].trim();
  }
  if (allowFooterAddress && fromName && fromName.length >= 3) {
    return fromName.replace(/^["']|["']$/g, "").trim();
  }
  return addr.street;
}

function cleanCandidateTitle(raw: string): string {
  return raw
    .replace(/^(?:Fwd:\s*|Re:\s*)+/i, "")
    .replace(/^[\s•·\-–—*📅🗓📍🎉🎶🎵🎸🍽🍺🍷]+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pickTitleFromBlock(lines: string[], fallbackTitle: string): string | null {
  for (const rawLine of lines) {
    const line = cleanCandidateTitle(rawLine);
    if (line.length < 4 || line.length > 140) continue;
    if (GENERIC_CTA_RE.test(line)) continue;
    // Skip lines that are pure date/time/address metadata
    if (/^(?:📅|📍|when\s*:|where\s*:|time\s*:|date\s*:|location\s*:|\d{1,5}\s+[A-Za-z])/i.test(rawLine.trim())) continue;
    if (/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(line) && line.length < 45) continue;
    // Handle "December 15 - Chamber Connection Eat-N-Meet Networking"
    const datePrefix = line.match(/^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*202\d)?)\s*[-–—:|]\s*(.{5,120})$/i);
    if (datePrefix) {
      const t = cleanCandidateTitle(datePrefix[1]);
      if (t.length >= 4 && !GENERIC_CTA_RE.test(t)) return t;
    }
    // Skip long narrative sentences (>120 chars with multiple sentences)
    if (line.length > 110 && /[.!?]\s+[A-Z]/.test(line)) continue;
    return line;
  }
  const fb = cleanCandidateTitle(fallbackTitle);
  return fb.length >= 4 ? fb : null;
}

/**
 * Zero-cost ($0) deterministic inline event extractor supporting BOTH multi-event newsletters
 * (Chambers, Downtown Associations, Tourism Digests, Breweries) and single-event / personal emails.
 * Strictly requires an explicit date and an explicit physical address (never fabricates times, dates, or cities).
 */
export function extractInlineEventDeterministic(params: {
  subject: string;
  fromAddr: string;
  fromName: string;
  text: string;
  html: string;
  internalDate: Date;
  fallbackOfficialUrl: string | null;
  allowFooterAddress: boolean;
  forceSaleCheck?: boolean;
}): ZeroCostEventCandidate[] {
  const { subject, fromName, text, html, internalDate, fallbackOfficialUrl, allowFooterAddress, forceSaleCheck } = params;
  const rawFullText = (text || html.replace(/<[^>]+>/g, " ")).trim();
  const fullText = rawFullText.replace(/\s+/g, " ").trim();
  if (fullText.length < 40) return [];

  // Split body from CAN-SPAM footer (Unsubscribe / Manage Preferences / Constant Contact)
  const footerSplit = rawFullText.split(/\b(unsubscribe|update profile|manage preferences|constant contact data notice|sent by\b|our mailing address is)\b/i);
  const bodyRaw = footerSplit[0] || rawFullText;
  const bodyOnly = bodyRaw.replace(/\s+/g, " ").trim();
  const footerOnly = footerSplit.slice(1).join(" ").replace(/\s+/g, " ").trim();

  const todayIso = new Date().toISOString().slice(0, 10);
  const cityRegionMap = extractCityRegionMap(`${bodyOnly} ${footerOnly}`);
  const footerAddress = allowFooterAddress ? extractStreetAddressFromText(footerOnly) : null;
  const genericSubjectRe = /^(the latest news|your afternoon update|this morning|weekly update|newsletter|happening around|monthly newsletter|upcoming events|your chamber|save the dates?|what'?s happening|weekly roundup|weekend guide|your .* update)/i;

  const results: ZeroCostEventCandidate[] = [];
  const seenKeys = new Set<string>();

  const tryPushBlock = (
    blockText: string,
    candidateLines: string[],
    blockUrl: string | null,
    allowSubjectFallback: boolean
  ): boolean => {
    const cleanBlock = blockText.replace(/\s+/g, " ").trim();
    if (cleanBlock.length < 25) return false;

    const addr =
      extractStreetAddressFromText(cleanBlock) ||
      extractCityMatchedStreetAddress(cleanBlock, cityRegionMap) ||
      footerAddress;
    if (!addr) return false;

    const { isoDate, startTime } = extractDateAndTimeFromText(cleanBlock, internalDate);
    if (!isoDate || isoDate < todayIso) return false;

    const rawTitle = pickTitleFromBlock(candidateLines, allowSubjectFallback && !genericSubjectRe.test(subject) ? subject : "");
    if (!rawTitle || rawTitle.length < 4 || genericSubjectRe.test(rawTitle)) return false;
    if (isNonEventTitle(rawTitle)) return false;
    if (NON_EVENT_NEWSLETTER_RE.test(`${rawTitle} ${cleanBlock.slice(0, 400)}`)) return false;

    const isSale = !!forceSaleCheck || /\b(yard sale|garage sale|estate sale|moving sale|rummage sale|tag sale|flea market|auction)\b/i.test(`${rawTitle} ${cleanBlock.slice(0, 300)}`);
    const venueName = extractVenueFromBlock(cleanBlock, addr, allowFooterAddress, fromName);

    const dedupeKey = `${rawTitle.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32)}|${isoDate}|${addr.city.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) return false;
    seenKeys.add(dedupeKey);

    const detailsSnippet = cleanBlock
      .replace(/View (this email )?in your browser\s*\([^)]+\)/gi, "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);

    results.push({
      title: rawTitle.slice(0, 180),
      eventDate: isoDate,
      startTime, // Truth only: null if unstated (Owner Option A)
      venue: venueName,
      venueAddress: addr.full,
      city: addr.city,
      region: addr.state,
      country: "US",
      details: detailsSnippet || null,
      officialInfoUrl: blockUrl || fallbackOfficialUrl,
      category: inferCategory(`${rawTitle} ${detailsSnippet}`, isSale),
      kind: isSale ? "sale" : "event"
    });
    return true;
  };

  // --- PASS 1: Multi-event HTML block segmentation ---
  if (html && html.length >= 100) {
    try {
      const $ = cheerio.load(html);
      $("style, script, head, noscript").remove();
      // Collect candidate event containers (prefer tightest leaf-most blocks that carry both date + address)
      const containers = $("tr, li, article, section, td, div").toArray();
      const blocks: Array<{ el: any; text: string; lines: string[]; url: string | null }> = [];
      for (const el of containers) {
        const $el = $(el);
        // Skip wrapper containers that have child containers with multiple dates
        const rawT = $el.text().replace(/\u00a0/g, " ").trim();
        if (rawT.length < 35 || rawT.length > 1500) continue;
        if (/\b(unsubscribe|update profile|constant contact data notice)\b/i.test(rawT)) continue;
        // Require a date AND either an explicit street address or a city-matched street address
        const hasDate = !!extractDateAndTimeFromText(rawT, internalDate).isoDate;
        if (!hasDate) continue;
        const hasAddr = !!(extractStreetAddressFromText(rawT) || extractCityMatchedStreetAddress(rawT, cityRegionMap) || footerAddress);
        if (!hasAddr) continue;
        // Skip if a nested child element already has both date + address (prefer tightest card)
        const hasTighterChild = $el.find("tr, li, article, section, td, div").toArray().some((child) => {
          const ct = $(child).text().replace(/\u00a0/g, " ").trim();
          if (ct.length < 35 || ct.length >= rawT.length - 10) return false;
          return !!extractDateAndTimeFromText(ct, internalDate).isoDate &&
            !!(extractStreetAddressFromText(ct) || extractCityMatchedStreetAddress(ct, cityRegionMap) || footerAddress);
        });
        if (hasTighterChild) continue;

        const headingLines: string[] = [];
        $el.find("h1, h2, h3, h4, strong, b").each((_, h) => {
          const ht = $(h).text().replace(/\s+/g, " ").trim();
          if (ht.length >= 4 && ht.length <= 130) headingLines.push(ht);
        });
        // Also check immediately preceding heading sibling if the card itself lacks a heading
        const prevHeading = $el.prev("h1, h2, h3, h4").text().replace(/\s+/g, " ").trim();
        if (prevHeading.length >= 4 && prevHeading.length <= 130) headingLines.unshift(prevHeading);

        const textLines = rawT.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        let blockUrl: string | null = null;
        $el.find("a[href]").each((_, a) => {
          if (blockUrl) return;
          const cleaned = cleanDestinationUrl($(a).attr("href") || "");
          if (cleaned) blockUrl = cleaned;
        });

        blocks.push({ el, text: rawT, lines: [...headingLines, ...textLines], url: blockUrl });
      }

      for (const b of blocks) {
        tryPushBlock(b.text, b.lines, b.url, false);
      }
    } catch { /* fallback to plain-text segmentation */ }
  }

  // --- PASS 2: Multi-event plain-text / emoji-marker segmentation ---
  // Splits newsletters separated by blank lines, dividers, or "📅" date pins
  const textSections = bodyRaw
    .split(/\r?\n\s*(?:[-–—_=*]{3,}\s*\r?\n|\r?\n)+/)
    .map(s => s.trim())
    .filter(s => s.length >= 35);

  for (let i = 0; i < textSections.length; i++) {
    const sec = textSections[i];
    // If a section is a short heading followed by a date/address section, combine them
    const secLines = sec.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const hasDate = !!extractDateAndTimeFromText(sec, internalDate).isoDate;
    const hasAddr = !!(extractStreetAddressFromText(sec) || extractCityMatchedStreetAddress(sec, cityRegionMap) || footerAddress);

    if (hasDate && hasAddr) {
      const prevShort = i > 0 && textSections[i - 1].length <= 140 ? textSections[i - 1].split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
      tryPushBlock(sec, [...secLines, ...prevShort], null, false);
    } else if (hasDate && !hasAddr && i + 1 < textSections.length) {
      // Check if address is on the immediately following paragraph
      const combined = `${sec}\n${textSections[i + 1]}`;
      if (combined.length <= 1200 && (extractStreetAddressFromText(combined) || extractCityMatchedStreetAddress(combined, cityRegionMap))) {
        const prevShort = i > 0 && textSections[i - 1].length <= 140 ? textSections[i - 1].split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
        tryPushBlock(combined, [...secLines, ...prevShort], null, false);
      }
    }
  }

  // --- PASS 3: Single-event fallback (single-venue orgs, personal submissions, flyer emails) ---
  if (results.length === 0) {
    const chosenAddress =
      extractStreetAddressFromText(bodyOnly) ||
      extractCityMatchedStreetAddress(bodyOnly, cityRegionMap) ||
      footerAddress;
    if (!chosenAddress) return [];

    const { isoDate, startTime } = extractDateAndTimeFromText(`${subject} ${bodyOnly.slice(0, 2000)}`, internalDate);
    if (!isoDate || isoDate < todayIso) return [];

    let title = subject.replace(/^(?:Fwd:\s*|Re:\s*)+/i, "").trim();
    if (genericSubjectRe.test(title) && html) {
      const $ = cheerio.load(html);
      const heading = $("h1, h2, h3").first().text().replace(/\s+/g, " ").trim();
      if (heading.length >= 6 && heading.length <= 120) title = heading;
    }
    if (!title || title.length < 4 || genericSubjectRe.test(title)) return [];
    if (isNonEventTitle(title)) return [];
    if (NON_EVENT_NEWSLETTER_RE.test(`${title} ${bodyOnly.slice(0, 500)}`)) return [];

    const isSale = !!forceSaleCheck || /\b(yard sale|garage sale|estate sale|moving sale|rummage sale|tag sale|flea market|auction)\b/i.test(`${subject} ${bodyOnly.slice(0, 400)}`);
    const venueName = extractVenueFromBlock(bodyOnly, chosenAddress, allowFooterAddress, fromName);
    const detailsSnippet = bodyOnly
      .replace(/View (this email )?in your browser\s*\([^)]+\)/gi, "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);

    results.push({
      title: title.slice(0, 180),
      eventDate: isoDate,
      startTime,
      venue: venueName,
      venueAddress: chosenAddress.full,
      city: chosenAddress.city,
      region: chosenAddress.state,
      country: "US",
      details: detailsSnippet || null,
      officialInfoUrl: fallbackOfficialUrl,
      category: inferCategory(`${title} ${detailsSnippet}`, isSale),
      kind: isSale ? "sale" : "event"
    });
  }

  return results;
}
