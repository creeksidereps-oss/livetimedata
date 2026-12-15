// src/lib/discovery/civic-adapters.ts
//
// Reusable, $0 plain-HTTP adapter for municipal government & small-town civic calendars:
//   1. CivicPlus Municipal Calendar (`civicplus_calendar`)
//      - Powers thousands of U.S. town/city/county `.gov` / `.org` websites (major source of
//        Christmas/4th of July/Memorial Day/Homecoming parades, tree lightings, farmers markets,
//        concerts in the park, and hometown festivals).
//      - Reads `/RSSFeed.aspx?ModID=58&CID=All-calendar.xml` (structured `<calendarEvent:*>` XML
//        + `<description>` with street address, city, state, ZIP, date, and start time).
//      - Filters out municipal government/utility admin noise (council/board/zoning meetings,
//        public hearings, trash/recycling/leaf pickup, office closures).
//
// Rules enforced strictly:
//   - $0 plain HTTP only (no AI, no Google Grounding, no headless browser, no WAF/login bypass).
//   - Current & future events only (eventDate >= today).
//   - In-person only.
//   - True information only: never fabricates times, dates, venues, or locations.

import type { ExtractedEvent } from "@/lib/events/crawl/types";
import {
  categorizeEvent,
  cleanHtmlEntitiesAndTags,
  cleanStr,
  isClearlyPast,
  isNonEventTitle,
  isOnlineOrVirtualEvent,
  isoDateFromSource,
  parseHumanDateString,
  parseStartTime,
} from "@/lib/events/crawl/helpers";
import type { AdapterResult } from "./adapters";

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

/** Municipal administrative / utility / council items that are not public community/spectator events. */
export const MUNICIPAL_ADMIN_NOISE_RE =
  /\b(town council|city council|village council|village board|county commissioners?|board of commissioners?|board of aldermen|board of trustees|board of adjustment|board of appeals|planning board|planning commission|zoning board|zoning commission|historic preservation commission|design review board|advisory board|advisory committee|steering committee|finance committee|budget committee|audit committee|personnel committee|subcommittee|task force meeting|work session|executive session|public hearing|council meeting|commission meeting|authority meeting|municipal court|traffic court|trash collection|garbage collection|recycling pickup|recycling collection|bulk pickup|yard waste|leaf collection|brush pickup|street sweeping|hydrant flushing|water main|utility bill|property tax|tax deadline|offices? closed|town hall closed|city hall closed|holiday schedule|garbage delay|trash delay)\b/i;

/** Detect a CivicPlus municipal calendar URL or HTML page purely from its build signals. */
export function isCivicPlusCalendar(url: string, html: string): boolean {
  if (/\/RSSFeed\.aspx\?[^\s]*ModID=58/i.test(url)) return true;
  if (/\/Calendar\.aspx\b/i.test(url) && html && /civicplus|cp-site|Calendar\.aspx|RSSFeed\.aspx\?ModID=58/i.test(html)) {
    return true;
  }
  if (!html) return false;
  return /RSSFeed\.aspx\?[^\s"']*ModID=58/i.test(html) || (/civicplus/i.test(html) && /\/Calendar\.aspx\b/i.test(html));
}

function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function xmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = block.match(re);
  return m ? decodeXml(m[1]).trim() : "";
}

/**
 * Parse CivicPlus `/RSSFeed.aspx?ModID=58&CID=All-calendar.xml` XML into ExtractedEvent[].
 * Pure, network-free parser.
 */
export function parseCivicPlusRss(xml: string, sourceUrl: string): ExtractedEvent[] {
  if (!xml || !/<item[\s>]/i.test(xml)) return [];
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const title = cleanStr(xmlTag(item, "title"));
    if (!title || title.length < 3 || title.length > 250) continue;
    if (isNonEventTitle(title) || MUNICIPAL_ADMIN_NOISE_RE.test(title)) continue;

    const link = cleanStr(xmlTag(item, "link")) || sourceUrl;
    const rawDesc = xmlTag(item, "description");
    const descLines = rawDesc
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .split("\n")
      .map((l) => cleanStr(l))
      .filter(Boolean);

    // Date from <calendarEvent:EventDates> or "Event date:" in description
    let rawDate = cleanStr(xmlTag(item, "calendarEvent:EventDates"));
    if (!rawDate) {
      const dm = descLines.find((l) => /^event\s+date:/i.test(l));
      if (dm) rawDate = cleanStr(dm.replace(/^event\s+date:\s*/i, ""));
    }
    if (!rawDate) continue;
    // If multi-day range ("December 15, 2026 - December 17, 2026"), take start date
    const startPart = rawDate.split(/\s+[-–]\s+/)[0].trim();
    const eventDate = isoDateFromSource(startPart) || (() => {
      const d = parseHumanDateString(startPart);
      return d ? d.toISOString().slice(0, 10) : null;
    })();
    if (!eventDate || isClearlyPast(eventDate)) continue;

    // Start time from <calendarEvent:EventTimes> or "Event Time:" in description
    let rawTime = cleanStr(xmlTag(item, "calendarEvent:EventTimes"));
    if (!rawTime) {
      const tm = descLines.find((l) => /^event\s+time:/i.test(l));
      if (tm) rawTime = cleanStr(tm.replace(/^event\s+time:\s*/i, ""));
    }
    let startTime = "";
    if (/^all\s*day$/i.test(rawTime)) startTime = "All Day";
    else if (rawTime && !/\b(tba|tbd)\b/i.test(rawTime)) startTime = parseStartTime(rawTime);

    // Location & address from description lines after "Location:"
    const locIdx = descLines.findIndex((l) => /^location:/i.test(l));
    let locationLines: string[] = [];
    if (locIdx >= 0) {
      const firstAfter = cleanStr(descLines[locIdx].replace(/^location:\s*/i, ""));
      if (firstAfter) locationLines.push(firstAfter);
      for (let i = locIdx + 1; i < descLines.length; i++) {
        if (/^(event\s+(?:date|time)|description|cost|contact|link):/i.test(descLines[i])) break;
        locationLines.push(descLines[i]);
      }
    }
    locationLines = locationLines.filter((l) => l && !/^location$/i.test(l));

    let venue = "";
    let address = "";
    let city: string | undefined;
    let region: string | undefined;
    let country: string | undefined;

    if (locationLines.length) {
      // Check if last line is "City, ST ZIP"
      const last = locationLines[locationLines.length - 1];
      const csz = last.match(/^([A-Za-z .'-]{2,45}),\s*([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/);
      if (csz) {
        city = cleanStr(csz[1]);
        region = csz[2];
        country = "US";
      }
      if (locationLines.length >= 2 && !/\d/.test(locationLines[0])) {
        venue = locationLines[0];
        address = locationLines.slice(1).join(", ");
      } else {
        address = locationLines.join(", ");
        if (!/\d/.test(address) && !csz) {
          venue = address;
          address = "";
        }
      }
    }

    // Fallback to <calendarEvent:Location> if description didn't yield location
    if (!address && !city) {
      const xmlLoc = cleanStr(xmlTag(item, "calendarEvent:Location"));
      const m = xmlLoc.match(/([A-Za-z .'-]{2,40}),\s*([A-Z]{2})\s+(\d{5})/);
      if (m) {
        address = xmlLoc;
        city = cleanStr(m[1]);
        region = m[2];
        country = "US";
      }
    }

    if (!address && !city) continue;

    // Extract non-metadata details
    const detailLines = descLines.filter(
      (l, idx) =>
        !/^event\s+(?:date|time):/i.test(l) &&
        !(locIdx >= 0 && idx >= locIdx && idx <= locIdx + locationLines.length)
    );
    const details = cleanHtmlEntitiesAndTags(detailLines.join("\n")).slice(0, 2000);
    if (isOnlineOrVirtualEvent(title, details, venue, link)) continue;

    const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${(address || city || "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      title,
      details,
      category: categorizeEvent(title, details, venue),
      venue,
      startTime,
      eventDate,
      city,
      region,
      country,
      address: address || undefined,
      sourceUrl,
      officialInfoUrl: link,
      strategy: "adapter_civicplus",
    });
  }

  return out;
}

/**
 * CivicPlus Municipal Calendar Adapter: fetches `/RSSFeed.aspx?ModID=58&CID=All-calendar.xml`
 * (or parses the feed directly if `cfg.url` is already the RSS URL).
 */
export async function civicPlusCalendar(cfg: { url: string; xml?: string }): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const origin = new URL(cfg.url).origin;
  const feedUrl = /\/RSSFeed\.aspx\?[^\s]*ModID=58/i.test(cfg.url)
    ? cfg.url
    : `${origin}/RSSFeed.aspx?ModID=58&CID=All-calendar.xml`;

  let xml = cfg.xml || "";
  if (!xml || !/<rss|<channel/i.test(xml)) {
    try {
      const r = await fetch(feedUrl, { headers: { ...UA, Accept: "application/rss+xml,application/xml,text/xml,*/*" }, redirect: "follow", signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (!r.ok) {
        res.notes.push(`CivicPlus RSS HTTP ${r.status}`);
        return res;
      }
      xml = await r.text();
    } catch (e: any) {
      res.notes.push(`CivicPlus RSS error: ${e?.message || e}`);
      return res;
    }
  }

  res.events = parseCivicPlusRss(xml, feedUrl);
  res.notes.push(`CivicPlus origin=${origin} events=${res.events.length}`);
  return res;
}
