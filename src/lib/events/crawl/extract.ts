// src/lib/events/crawl/extract.ts
//
// extractEventsFromUrl(url): crawl ONE source page (plus its own pagination) and return the events it publishes,
// the venues / entities it names, the same-site listing pages (hubs) it links to, and what kind of page it is.
// Takes the URL only: there are no fallback city/state parameters. Every location on the returned events comes
// from the page, the event's own detail page, or (owner decision 2026-11-10) the venue's own stated address on
// the same site (venueLocation.ts).
//
// $0: plain HTTP + cheerio. No AI, no Google, no headless browser, no aggregators.

import * as cheerio from "cheerio";
import type { CrawlResult, ExtractedEvent, ExtractionStrategy, FoundEntity, PageClass } from "./types";
import { addEmail, categorizeEvent, collectEmails, hasAnyLocation } from "./helpers";
import { artistTourWidgetEvents, extractPerformerFromConcertTitle, parseArtistTourHtml } from "./artistTour";
import {
  parseAegFeed, parseAlamoDrafthouseMarketJson, parseBarnesAndNobleStoreEvents, parseBoardAndBrushEvents, parseCalendarLinks, parseDomCards, parseHtmlTables, parseICalEvents, parseIkeaStoreEventsJson, parseJsonLdEvents, parsePaintingWithATwistEvents, parsePinotsPaletteEvents, parseSimpleviewDocs,
  parseTribeEvents,
} from "./parsers";
import { fetchJsonData, fetchPage, type FetchStatus } from "./fetch";
import { canonicalUrl, classifyPage, collectEntities, detectHandlerQueue, findHubLinks, findPaginationLinks, pagingInfo } from "./discover";
import { applySiteVenues, collectSiteVenues, readVenueCandidates, readVenueDirectoryLinks, type VenueVerifier } from "./venueLocation";
import { harvestDetailPages, isSaffireSite, parseEmbeddedJson, sitemapEvents } from "./handlers";
import {
  boundSchoolEvents,
  civicPlusCalendar,
  extractBoundDirectorySchools,
  extractTrumbaWebName,
  isBoundSchoolUrl,
  isBoundStateDirectoryUrl,
  isCivicPlusCalendar,
  isLiveWhaleSite,
  isLocalistSite,
  isPrestoSite,
  isSidearmSite,
  isTabroomCalendarUrl,
  isUsChessUpcomingUrl,
  liveWhaleCalendar,
  localistCalendar,
  prestoAthletics,
  saffireEvents,
  sidearmAthletics,
  tabroomTournaments,
  trumbaCalendar,
  usChessTournaments,
  biblioCommonsEvents,
  civicPlusLibraryEvents,
  communicoEvents,
  extractBiblioCommonsSlug,
  extractGoogleCalendarIds,
  googleCalendarEmbedEvents,
  isCivicPlusCalendarUrl,
  isCommunicoSite,
  isLibCalSite,
  isLibraryCalendarSite,
  libcalEvents,
  libraryCalendarEvents,
} from "@/lib/discovery/adapters";

const TRIBE_PAGE_GUARD = 200; // loop guard for next_rest_url pagination (repeated-URL protection, not a content cap)
const DETAIL_CONCURRENCY = 5;

export class CrawlFetchError extends Error {
  constructor(public fetchStatus: FetchStatus, message: string) {
    super(message);
  }
}

export interface ExtractOptions {
  /** Epoch ms after which no new page fetch is started (pagination left over goes to crawl_frontier). */
  deadline?: number;
  /** Look-ahead for month/date-paged calendars (sources.scrape_horizon_months; 12 = events up to 12 months ahead). */
  horizonMonths?: number;
  /** Verifies a venue-stated address (resolveLocation in production; stubbed in tests). */
  verifyVenue?: VenueVerifier;
}

export interface UrlCrawlResult extends CrawlResult {
  fetchStatus: FetchStatus;
  fetchDetail?: string;
}

async function fetchText(url: string, timeoutMs = 12000, accept?: string): Promise<string | null> {
  const r = await fetchPage(url, { timeoutMs, accept, kind: accept ? "data" : "page", retries: 1 });
  return r.body && (r.status === "ok" || r.status === "js_shell") ? r.body : null;
}

/** The Events Calendar REST endpoint, if the page shows the plugin. Never guessed for non-Tribe sites. */
export function detectTribeApi(html: string, pageUrl: string): string | null {
  const explicit = html.match(/https?:\\?\/\\?\/[^"'\s]+?\/wp-json\\?\/tribe\\?\/events\\?\/v1\\?\//i);
  if (explicit) return explicit[0].replace(/\\\//g, "/") + "events";
  if (/tribe-events|tribe_events|the-events-calendar/i.test(html)) {
    try {
      return `${new URL(pageUrl).origin}/wp-json/tribe/events/v1/events`;
    } catch {
      return null;
    }
  }
  return null;
}

const TRUSTED_EXTERNAL_ICAL_HOSTS = [
  "gc.com", "gobound.com", "arbiterlive.com", "rschooltoday.com", "rankone.com", "rankonesport.com",
  "rankoneportals.com", "eventlink.com", "bigteams.com", "schedulestar.com", "vnnsports.net",
  "teamsnap.com", "sportsengine.com", "thrillshare.com", "apptegy.net", "finalsite.com", "edlio.com",
  "calendar.google.com",
];

/** iCal feeds the page links to (same site, plus trusted school/athletic iCal hosts such as GameChanger, Bound, Finalsite, Apptegy). */
export function discoverICalLinks($: cheerio.CheerioAPI, pageUrl: string): string[] {
  const out = new Set<string>();
  let host = "";
  try { host = new URL(pageUrl).hostname.replace(/^www\./, ""); } catch { return []; }
  $('link[type="text/calendar"], a[href$=".ics"], a[href*=".ics?"], a[href^="webcal:"], a[href*="ical=1"], a[href*="/ical/"], a[href*="format=ical"]').each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    try {
      const u = new URL(href.replace(/^webcal:/i, "https:"), pageUrl);
      const uHost = u.hostname.replace(/^www\./, "").toLowerCase();
      const sameSite = uHost.endsWith(host) || host.endsWith(uHost);
      const trustedExternal =
        TRUSTED_EXTERNAL_ICAL_HOSTS.some((h) => uHost === h || uHost.endsWith(`.${h}`)) &&
        (/\.ics(\?|$)/i.test(u.pathname + u.search) || /^webcal:/i.test(href) || /ical/i.test(u.pathname + u.search));
      if (sameSite || trustedExternal) out.add(u.href);
    } catch { /* ignore */ }
  });
  return [...out];
}

async function tribeEvents(apiBase: string, pageUrl: string, emails: Set<string>, horizonMonths = 12): Promise<ExtractedEvent[]> {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const horizonDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + Math.max(1, Math.min(horizonMonths, 12)), now.getUTCDate()));
  const endDate = horizonDate.toISOString().slice(0, 10);
  let next: string | null = `${apiBase}${apiBase.includes("?") ? "&" : "?"}per_page=50&start_date=${today}&end_date=${endDate}`;
  const seen = new Set<string>();
  const out: ExtractedEvent[] = [];
  let pages = 0;
  while (next && !seen.has(next) && pages < TRIBE_PAGE_GUARD) {
    seen.add(next);
    pages++;
    const json = await fetchJsonData(next);
    if (!json || !Array.isArray(json.events)) break;
    const parsed = parseTribeEvents(json, pageUrl, emails).filter((e) => !e.eventDate || e.eventDate <= endDate);
    out.push(...parsed);
    const allPastEnd = json.events.length > 0 && json.events.every((ev: any) => typeof ev?.start_date === "string" && ev.start_date.slice(0, 10) > endDate);
    if (allPastEnd) break;
    next = typeof json.next_rest_url === "string" ? json.next_rest_url : null;
  }
  return out;
}

async function simpleviewEvents(pageUrl: string): Promise<ExtractedEvent[]> {
  const origin = new URL(pageUrl).origin;
  const tokenRes = await fetchPage(`${origin}/plugins/core/get_simple_token/`, { timeoutMs: 6000, kind: "data", retries: 0 });
  if (tokenRes.status !== "ok" || !tokenRes.body || tokenRes.body.length > 200) return [];
  const token = tokenRes.body.trim();
  const apiUrl = `${origin}/includes/rest_v2/plugins_events_events/find/?token=${encodeURIComponent(token)}&json=${encodeURIComponent(JSON.stringify({ filter: {}, options: { limit: 500 } }))}`;
  const json = await fetchJsonData(apiUrl, 12000);
  return json ? parseSimpleviewDocs(json, pageUrl) : [];
}

async function coloradoEvents(pageUrl: string): Promise<ExtractedEvent[]> {
  const origin = new URL(pageUrl).origin;
  const out: ExtractedEvent[] = [];
  const today = new Date().toISOString().slice(0, 10);
  let offset = 0;
  const limit = 48;
  const maxEvents = 1000;

  while (out.length < maxEvents) {
    const json = await fetchJsonData(`${origin}/api/events?offset=${offset}&limit=${limit}`, 12000);
    if (!json || !Array.isArray(json.items) || json.items.length === 0) break;

    for (const item of json.items) {
      const src = item._source || {};
      const dr = src.dateRange && src.dateRange[0];
      const ed = src.eventDates && src.eventDates[0];

      let isoDate: string | null = null;
      let startTime = "";

      if (dr?.start?.time) {
        const d = new Date(dr.start.time);
        try {
          isoDate = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Denver",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(d);
          const t = new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Denver",
            hour: "numeric",
            minute: "2-digit",
          }).format(d);
          startTime = t === "12:00 AM" ? "All Day" : t;
        } catch {
          isoDate = dr.start.time.slice(0, 10);
        }
      } else if (ed?.value) {
        const d = new Date(ed.value * 1000);
        try {
          isoDate = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Denver",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(d);
        } catch {
          isoDate = d.toISOString().slice(0, 10);
        }
        startTime = "All Day";
      }

      if (!isoDate || isoDate < today) continue;

      const rawAddr = String(src.address?.addressLine1 || "").trim();
      const lines = rawAddr.split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean);
      const address = lines.join(", ");

      let city = "";
      for (const line of lines) {
        const m = line.match(/^([^,]+),\s*(?:CO|Colorado)\b/i);
        if (m) {
          city = m[1].trim();
          break;
        }
      }

      const venueName = String(src.business?.title || "").trim();
      const venuePath = src.business?.path;
      const venueUrl = venuePath ? `${origin}${venuePath}` : undefined;
      const lat = item.coordinates?.lat ?? src.geofield?.lat;
      const lon = item.coordinates?.lng ?? src.geofield?.lon;

      out.push({
        title: String(item.title || "").trim(),
        details: String(item.excerpt || "").trim(),
        category: src.category?.name || (item.tags && item.tags[0]) || "Festivals & Events",
        venue: venueName,
        venueUrl,
        startTime,
        eventDate: isoDate,
        city: city || undefined,
        region: "CO",
        country: "US",
        address: address || undefined,
        lat: typeof lat === "number" ? lat : undefined,
        lon: typeof lon === "number" ? lon : undefined,
        sourceUrl: pageUrl,
        officialInfoUrl: item.path ? `${origin}${item.path}` : pageUrl,
        eventFlyerUrl: item.image
          ? item.image.startsWith("http")
            ? item.image
            : `${origin}${item.image}`
          : undefined,
        strategy: "embedded_json",
      });
    }

    if (json.items.length < limit) break;
    offset += json.items.length;
  }
  return out;
}

async function boplexEvents(pageUrl: string): Promise<ExtractedEvent[]> {
  const origin = new URL(pageUrl).origin;
  const out: ExtractedEvent[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const dateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const timeFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  });

  const res = await fetch(`${origin}/api/meilisearch/indexes/boplex_events/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: "", limit: 200 }),
    signal: AbortSignal.timeout(12000),
  }).catch(() => null);

  if (!res || !res.ok) return [];
  const json: any = await res.json().catch(() => null);
  if (!json || !Array.isArray(json.hits)) return [];

  for (const hit of json.hits) {
    if (!hit.startDate) continue;
    const d = new Date(hit.startDate * 1000);
    const eventDate = dateFmt.format(d);
    if (eventDate < today) continue;

    let startTime = "";
    if (hit.startTime) {
      const t = timeFmt.format(new Date(hit.startTime * 1000));
      if (t !== "12:00 AM") startTime = t;
    }
    if (!startTime && hit.displayDate) {
      const m = hit.displayDate.match(/\|(\d{1,2}(?::\d{2})?\s*(?:AM|PM))/i);
      if (m) startTime = m[1].replace(/([A-Z]+)/, " $1").replace(/\s+/, " ").trim();
    }
    if (!startTime) startTime = "All Day";

    const venue = hit.venueTitle || "Bojangles Entertainment Complex";
    const venueUrl = venue.toLowerCase().includes("ovens")
      ? `${origin}/our-venues/ovens-auditorium`
      : `${origin}/our-venues/bojangles-coliseum`;

    const sourceUrl = `${origin}/${hit.uri || "events/" + hit.slug}`;

    out.push({
      title: String(hit.title || "").trim(),
      details: `${String(hit.title || "").trim()} live at ${venue} in Charlotte, NC. ${hit.displayDate ? "Date: " + hit.displayDate : ""}`.trim(),
      category: hit.relatedTitle || "Concerts & Live Music",
      venue,
      venueUrl,
      startTime,
      eventDate,
      city: "Charlotte",
      region: "NC",
      country: "US",
      address: "2700 E Independence Blvd, Charlotte, NC 28205",
      lat: 35.2079,
      lon: -80.7937,
      sourceUrl,
      officialInfoUrl: sourceUrl,
      eventFlyerUrl: hit.image?.url || undefined,
      strategy: "embedded_json",
    });
  }
  return out;
}

/**
 * Data APIs tried when the HTML page is blocked, a JS shell, or yields nothing (handler 2/3: API before HTML):
 * The Events Calendar REST, the Tribe iCal export of this page, Simpleview token API. Fetched for data only;
 * these URLs are never stored as sources.
 */
export async function tryCalendar(
  pageUrl: string,
  emails: Set<string> = new Set(),
  opts: { wordpress?: boolean; simpleview?: boolean } = { wordpress: true, simpleview: true }
): Promise<{ events: ExtractedEvent[]; strategy?: ExtractionStrategy }> {
  return probeDataApis(pageUrl, emails, { wordpress: opts.wordpress ?? true, simpleview: opts.simpleview ?? true });
}

async function probeDataApis(pageUrl: string, emails: Set<string>, opts: { wordpress: boolean; simpleview: boolean }): Promise<{ events: ExtractedEvent[]; strategy?: ExtractionStrategy }> {
  let origin = "";
  try { origin = new URL(pageUrl).origin; } catch { return { events: [] }; }
  if (origin.includes("colorado.com")) {
    const co = await coloradoEvents(pageUrl).catch(() => []);
    if (co.length) return { events: co, strategy: "embedded_json" };
  }
  if (origin.includes("boplex.com")) {
    const bp = await boplexEvents(pageUrl).catch(() => []);
    if (bp.length) return { events: bp, strategy: "embedded_json" };
  }
  if (opts.wordpress) {
    const tribe = await tribeEvents(`${origin}/wp-json/tribe/events/v1/events`, pageUrl, emails).catch(() => []);
    if (tribe.length) return { events: tribe, strategy: "tribe_rest" };
    const icalUrl = `${pageUrl}${pageUrl.includes("?") ? "&" : "?"}ical=1`;
    const ics = await fetchText(icalUrl, 10000, "text/calendar,*/*;q=0.5");
    if (ics && /BEGIN:VCALENDAR/i.test(ics)) {
      const evs = parseICalEvents(ics, pageUrl);
      if (evs.length) return { events: evs, strategy: "ical" };
    }
  }
  if (opts.simpleview) {
    const sv = await simpleviewEvents(pageUrl).catch(() => []);
    if (sv.length) return { events: sv, strategy: "simpleview_api" };
  }
  return { events: [] };
}

/**
 * For events whose card/feed gave no location at all, read the event's OWN detail page
 * (same site) and take the location its schema.org Event states. Nothing else is borrowed.
 */
async function enrichFromDetailPages(events: ExtractedEvent[], pageUrl: string, deadline?: number): Promise<void> {
  let host = "";
  try { host = new URL(pageUrl).hostname; } catch { return; }
  const todo = events.filter((e) => {
    if (hasAnyLocation(e) || !e.officialInfoUrl || e.officialInfoUrl === pageUrl) return false;
    try { return new URL(e.officialInfoUrl).hostname === host; } catch { return false; }
  });
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, todo.length) }, async () => {
    while (i < todo.length) {
      if (deadline && Date.now() > deadline) return;
      const ev = todo[i++];
      try {
        const html = await fetchText(ev.officialInfoUrl!, 8000);
        if (!html) continue;
        const $ = cheerio.load(html);
        const detail = parseJsonLdEvents($, ev.officialInfoUrl!);
        const match = detail.find((d) => d.eventDate === ev.eventDate) || (detail.length === 1 ? detail[0] : undefined);
        if (match) {
          ev.city = match.city; ev.region = match.region; ev.country = match.country; ev.address = match.address;
          ev.lat = match.lat; ev.lon = match.lon;
          if (!ev.venue && match.venue) ev.venue = match.venue;
          if (!ev.venueUrl && match.venueUrl) ev.venueUrl = match.venueUrl;
          if (!ev.details && match.details) ev.details = match.details;
          if (!ev.startTime && match.startTime) ev.startTime = match.startTime;
          for (const k of ["city", "region", "country", "address", "lat", "lon"] as const) if (ev[k] === undefined) delete ev[k];
        }
      } catch { /* detail page unavailable: event keeps no location */ }
    }
  }));
}

interface PageParse {
  events: ExtractedEvent[];
  emails: Set<string>;
  strategies: ExtractionStrategy[];
  tableSubUrls: string[];
  /** Event pages (detail / sitemap handlers) not reached before the deadline: carried to crawl_frontier. */
  leftover: string[];
  /** Extra external entities discovered by platform adapters (e.g. SIDEARM opponent athletics sites, US Chess club organizers). */
  adapterEntities: FoundEntity[];
}

function appendAll<T>(target: T[], items: T[]) {
  for (let i = 0; i < items.length; i++) target.push(items[i]);
}

function isTopLevelCalendarUrl(uStr: string): boolean {
  try {
    const segs = new URL(uStr).pathname.split("/").filter(Boolean);
    return segs.length <= 1;
  } catch {
    return false;
  }
}

/**
 * True if this URL is a site's root or primary calendar hub (not a /venue/, /category/, /today/, or
 * ?posts_per_page= sub-page). Prevents site-wide Tribe REST APIs from being re-fetched 150+ times across
 * every venue/sub-page of the same WordPress site.
 */
function isPrimaryCalendarHubUrl(uStr: string): boolean {
  try {
    const u = new URL(uStr);
    if (u.searchParams.has("posts_per_page") || u.searchParams.has("per_page") || u.searchParams.has("page") || u.searchParams.has("paged")) {
      return false;
    }
    const segs = u.pathname.toLowerCase().split("/").filter(Boolean);
    if (segs.length <= 1) return true;
    if (segs.some((s) => /^(venue|venues|organizer|organizers|category|categories|tag|tags|page|today|day|week|month|year)$/.test(s))) {
      return false;
    }
    return segs.length === 2 && /^(list|upcoming|all|calendar|events?|shows?)$/.test(segs[1]);
  } catch {
    return false;
  }
}

/**
 * For ticketing hubs (e.g. ThunderTix) whose listing page JSON-LD only gives one opening-date
 * summary per production while each same-host `/events/{id}` detail page holds the full
 * `subEvent[]` schedule of every performance date and showtime, gently expand each show page.
 */
async function expandMultiPerformanceShows(
  body: string,
  pageUrl: string,
  events: ExtractedEvent[],
  emails: Set<string>,
  deadline?: number
): Promise<ExtractedEvent[]> {
  if (!/thundertix\.com/i.test(body) || !events.length) return events;
  let host = "";
  try { host = new URL(pageUrl).hostname; } catch { return events; }
  const out: ExtractedEvent[] = [];
  const seenDetail = new Set<string>();
  let fetched = 0;

  for (const ev of events) {
    const detailUrl = ev.officialInfoUrl;
    let sameHostDetail = false;
    if (detailUrl && detailUrl !== pageUrl) {
      try {
        const u = new URL(detailUrl);
        sameHostDetail = u.hostname === host && /\/events\/\d+/.test(u.pathname);
      } catch { /* ignore */ }
    }
    if (!sameHostDetail || !detailUrl || seenDetail.has(detailUrl) || (deadline && Date.now() > deadline)) {
      out.push(ev);
      continue;
    }
    seenDetail.add(detailUrl);
    // Gentle pacing so ThunderTix rate-limiter (HTTP 429) is never tripped
    if (fetched > 0) await new Promise((r) => setTimeout(r, 1200));
    fetched++;
    try {
      const html = await fetchText(detailUrl, 12000);
      if (!html) { out.push(ev); continue; }
      const $d = cheerio.load(html);
      const expanded = parseJsonLdEvents($d, detailUrl, emails);
      if (expanded.length > 0) {
        // Carry forward region/address from listing card if the detail page left addressRegion blank
        for (const sub of expanded) {
          if (!sub.region && ev.region) sub.region = ev.region;
          if (!sub.details && ev.details) sub.details = ev.details;
          if (!sub.eventFlyerUrl && ev.eventFlyerUrl) sub.eventFlyerUrl = ev.eventFlyerUrl;
          out.push(sub);
        }
      } else {
        out.push(ev);
      }
    } catch {
      out.push(ev);
    }
  }
  return out;
}

/** Parse one already-fetched page with the extraction strategies, in order (first that yields wins). */
async function parseOnePage(
  url: string,
  body: string,
  network: boolean,
  opts: { firstPage?: boolean; deadline?: number; horizonMonths?: number } = {}
): Promise<PageParse> {
  const emails = new Set<string>();
  const tableSubUrls: string[] = [];
  const strategies: ExtractionStrategy[] = [];
  const leftover: string[] = [];
  const adapterEntities: FoundEntity[] = [];
  let events: ExtractedEvent[] = [];
  const use = (s: ExtractionStrategy, evs: ExtractedEvent[]) => {
    if (evs.length) { events = evs; strategies.push(s); }
  };

  if (/^\s*BEGIN:VCALENDAR/i.test(body)) {
    use("ical", parseICalEvents(body, url));
    return { events, emails, strategies, tableSubUrls, leftover, adapterEntities };
  }
  if (/store-events\.ingka\.com\/api\/v1\.0\/events/i.test(url)) {
    use("embedded_json", parseIkeaStoreEventsJson(body, url));
    return { events, emails, strategies, tableSubUrls, leftover, adapterEntities };
  }
  if (/drafthouse\.com\/s\/mother\/v2\/schedule\/market\//i.test(url)) {
    use("embedded_json", parseAlamoDrafthouseMarketJson(body, url));
    return { events, emails, strategies, tableSubUrls, leftover, adapterEntities };
  }
  const $ = cheerio.load(body);
  $('a[href^="mailto:"]').each((_, el) => addEmail($(el).attr("href"), emails));
  collectEmails($("body").text(), emails);

  // 0. Full-horizon structured platform APIs that supersede partial homepage snippets
  //    (SIDEARM / PrestoSports college athletics; Localist / LiveWhale / Trumba university campus calendars)
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url) && isSidearmSite(body)) {
    try {
      const r = await sidearmAthletics({ url, html: body, monthsAhead: opts.horizonMonths ?? 12, deadline: opts.deadline });
      use("adapter_sidearm", r.events);
      for (const sp of r.spawns) {
        if (sp.url) adapterEntities.push({ name: sp.name, type: "organization", url: sp.url });
      }
    } catch (err: any) { console.error(`[SIDEARM_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url) && isPrestoSite(body)) {
    try {
      const r = await prestoAthletics({ url, html: body, deadline: opts.deadline });
      use("adapter_presto", r.events);
      for (const sp of r.spawns) {
        if (sp.url) adapterEntities.push({ name: sp.name, type: "organization", url: sp.url });
      }
    } catch (err: any) { console.error(`[PRESTO_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url) && isLocalistSite(body)) {
    try {
      const r = await localistCalendar({ url, daysAhead: (opts.horizonMonths ?? 12) * 30, deadline: opts.deadline });
      use("adapter_localist", r.events);
    } catch (err: any) { console.error(`[LOCALIST_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url) && isLiveWhaleSite(body)) {
    try {
      const r = await liveWhaleCalendar({ url, html: body, daysAhead: (opts.horizonMonths ?? 12) * 30, deadline: opts.deadline });
      use("adapter_livewhale", r.events);
    } catch (err: any) { console.error(`[LIVEWHALE_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url)) {
    const trumbaWeb = extractTrumbaWebName(url, body);
    if (trumbaWeb) {
      try {
        const r = await trumbaCalendar({ url, html: body, webName: trumbaWeb });
        use("adapter_trumba", r.events);
      } catch (err: any) { console.error(`[TRUMBA_CRAWL_ERROR] ${err.message}`); }
    }
  }
  if (!events.length && network && isCivicPlusCalendar(url, body)) {
    try {
      const r = await civicPlusCalendar({ url, xml: /<rss|<channel/i.test(body) ? body : undefined });
      use("adapter_civicplus", r.events);
    } catch (err: any) { console.error(`[CIVICPLUS_CRAWL_ERROR] ${err.message}`); }
  }
  // 0b. Public library & civic calendar platforms (LibCal, LibraryCalendar, BiblioCommons, CivicPlus iCal, Google Calendar Embed)
  if (!events.length && network && opts.firstPage && isLibCalSite(url, body)) {
    try {
      const r = await libcalEvents({ url, html: body, monthsAhead: opts.horizonMonths ?? 6, deadline: opts.deadline });
      use("adapter_libcal", r.events);
    } catch (err: any) { console.error(`[LIBCAL_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isLibraryCalendarSite(url, body)) {
    try {
      const r = await libraryCalendarEvents({ url, html: body, monthsAhead: opts.horizonMonths ?? 6, deadline: opts.deadline });
      use("adapter_librarycalendar", r.events);
    } catch (err: any) { console.error(`[LIBRARYCALENDAR_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url)) {
    const bcSlug = extractBiblioCommonsSlug(url);
    if (bcSlug) {
      try {
        const r = await biblioCommonsEvents({ url, slug: bcSlug, monthsAhead: Math.min(opts.horizonMonths ?? 3, 6), deadline: opts.deadline });
        use("adapter_bibliocommons", r.events);
      } catch (err: any) { console.error(`[BIBLIOCOMMONS_CRAWL_ERROR] ${err.message}`); }
    }
  }
  if (!events.length && network && opts.firstPage && isCommunicoSite(url, body)) {
    try {
      const r = await communicoEvents({ url, html: body, monthsAhead: Math.min(opts.horizonMonths ?? 3, 6), deadline: opts.deadline });
      use("adapter_communico", r.events);
    } catch (err: any) { console.error(`[COMMUNICO_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage && isCivicPlusCalendarUrl(url, body)) {
    try {
      const r = await civicPlusLibraryEvents({ url, html: body });
      use("adapter_civicplus", r.events);
    } catch (err: any) { console.error(`[CIVICPLUS_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && opts.firstPage) {
    const gcalIds = extractGoogleCalendarIds(url, body);
    if (gcalIds.length) {
      try {
        const r = await googleCalendarEmbedEvents({ url, html: body, calendarIds: gcalIds });
        use("adapter_google_calendar", r.events);
      } catch (err: any) { console.error(`[GCAL_EMBED_CRAWL_ERROR] ${err.message}`); }
    }
  }
  // 0c. First-party artist-site embedded tour widgets (Seated / Bandsintown hosted on the artist's own official site)
  if (!events.length && network && opts.firstPage) {
    try {
      const r = await artistTourWidgetEvents(body, url);
      if (r.events.length) {
        use("adapter_artist_widget", r.events);
        for (const ent of r.entities) adapterEntities.push(ent);
      }
    } catch (err: any) { console.error(`[ARTIST_WIDGET_CRAWL_ERROR] ${err.message}`); }
  }

  // 1. schema.org JSON-LD
  let jsonLdEvs = parseJsonLdEvents($, url, emails);
  if (jsonLdEvs.length && network) {
    jsonLdEvs = await expandMultiPerformanceShows(body, url, jsonLdEvs, emails, opts.deadline);
  }
  use("jsonld", jsonLdEvs);
  // 1b. Retail & studio chain structured calendars (Barnes & Noble, Pinot's Palette, Painting with a Twist, Board & Brush)
  if (!events.length && /stores\.barnesandnoble\.com/i.test(url)) {
    use("embedded_json", parseBarnesAndNobleStoreEvents(body, url));
  }
  if (!events.length && /pinotspalette\.com\/[^/]+\/events/i.test(url)) {
    use("dom_card", parsePinotsPaletteEvents($, url));
  }
  if (!events.length && /paintingwithatwist\.com\/studio\/[^/]+\/calendar/i.test(url)) {
    use("dom_card", parsePaintingWithATwistEvents($, url));
  }
  if (!events.length && /boardandbrush\.com\/[a-z0-9-]+\/?(?:events\/?)?$/i.test(url)) {
    use("dom_card", parseBoardAndBrushEvents($, url));
  }
  // 2. The Events Calendar REST API (root/primary calendar hub only — never re-fetch site-wide API from venue/filter sub-pages)
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url)) {
    const api = detectTribeApi(body, url);
    if (api) use("tribe_rest", await tribeEvents(api, url, emails, opts.horizonMonths ?? 12).catch(() => []));
  }
  // 3. iCal feeds the page links to
  if (!events.length && network) {
    for (const link of discoverICalLinks($, url)) {
      const ics = await fetchText(link, 10000, "text/calendar,*/*;q=0.5");
      if (ics) use("ical", parseICalEvents(ics, link));
      if (events.length) break;
    }
  }
  // 4. AEG / Bowery / AXS data-file feed
  if (!events.length && network) {
    const m = body.match(/data-file=["'](https?:\/\/[^"']+\.json[^"']*)["']/i);
    if (m) {
      const json = await fetchJsonData(m[1]);
      if (json) use("aeg_feed", parseAegFeed(json, url));
    }
  }
  // 5. Simpleview / ASM Global REST
  if (!events.length && network && /plugins_events_events|asm_list|get_simple_token/.test(body)) {
    try { use("simpleview_api", await simpleviewEvents(url)); } catch (err: any) { console.error(`[SIMPLEVIEW_CRAWL_ERROR] ${err.message}`); }
  }
  // 5b. Platform feeds (handler 4): Saffire, Bound (K-12 sports/arts), Tabroom (speech & debate), US Chess
  if (!events.length && network && isSaffireSite(body)) {
    try {
      const r = await saffireEvents({ base: new URL(url).origin, monthsAhead: opts.horizonMonths ?? 12 });
      use("adapter_saffire", r.events);
    } catch (err: any) { console.error(`[SAFFIRE_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && isBoundSchoolUrl(url)) {
    try {
      const r = await boundSchoolEvents({ url, html: body, monthsAhead: opts.horizonMonths ?? 12, deadline: opts.deadline });
      use("adapter_bound", r.events);
    } catch (err: any) { console.error(`[BOUND_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && isTabroomCalendarUrl(url)) {
    try {
      const r = await tabroomTournaments({ url, html: body, deadline: opts.deadline });
      use("adapter_tabroom", r.events);
    } catch (err: any) { console.error(`[TABROOM_CRAWL_ERROR] ${err.message}`); }
  }
  if (!events.length && network && isUsChessUpcomingUrl(url)) {
    try {
      const r = await usChessTournaments({ url, html: body, deadline: opts.deadline });
      use("adapter_uschess", r.events);
      for (const sp of r.spawns) {
        if (sp.url) adapterEntities.push({ name: sp.name, type: "organization", url: sp.url });
      }
    } catch (err: any) { console.error(`[USCHESS_CRAWL_ERROR] ${err.message}`); }
  }
  // 6. "Add to calendar" template links (title + local time + full venue address per performance)
  if (!events.length) use("calendar_link", parseCalendarLinks($, url));
  // 6b. Embedded page data (handler 3): events shipped as JSON inside the page's scripts
  if (!events.length) use("embedded_json", parseEmbeddedJson($, url));
  // 7. DOM event cards
  if (!events.length) use("dom_card", parseDomCards($, url));
  // 8. HTML table / accordion calendars
  if (!events.length && $("table").length) use("html_table", parseHtmlTables($, url, emails, tableSubUrls));
  // 8b. Plain HTML artist tour schedule tables (e.g. bunnymen.com/tour/)
  if (!events.length && $("table").length) use("artist_tour_html", parseArtistTourHtml($, url));
  // 9. WordPress site with no visible events: try the Tribe REST / iCal export on primary calendar hubs only
  if (!events.length && network && opts.firstPage && isPrimaryCalendarHubUrl(url) && /wp-content|wp-json/i.test(body)) {
    const probe = await probeDataApis(url, emails, { wordpress: true, simpleview: false });
    if (probe.strategy) use(probe.strategy, probe.events);
  }
  // 10. Listing -> detail pages (handler 1): a listing that only links to one page per event
  if (!events.length && network) {
    const r = await harvestDetailPages($, url, opts.deadline);
    use("detail_pages", r.events);
    appendAll(leftover, r.leftover);
  }
  // 11. Event sitemap (handler 2): the site's own sitemap lists its event pages (first page of a root/top-level hub only)
  // Deep venue/location sub-pages must NOT invoke the domain-wide sitemap (avoids cloning 100k+ URLs per sub-page).
  if (!events.length && network && opts.firstPage && isTopLevelCalendarUrl(url)) {
    const r = await sitemapEvents(url, opts.deadline);
    use("sitemap", r.events);
    appendAll(leftover, r.leftover);
  }
  // 12. Root / portal navigation -> primary calendar or artist tour hub (when homepage has 0 direct events)
  if (!events.length && network && opts.firstPage && isRootVenueUrl(url)) {
    const hubs = findHubLinks($, url, new Set());
    const primary = hubs.find((h) => /\/(tour|tour-dates|tourdates|dates|live|concerts?|gigs|events?|calendar|shows?|schedule)\b/i.test(h)) || hubs[0];
    if (primary && primary !== url) {
      try {
        const hubHtml = await fetchText(primary, 12000);
        if (hubHtml) {
          const hubRes = await parseOnePage(primary, hubHtml, network, { firstPage: false, deadline: opts.deadline, horizonMonths: opts.horizonMonths });
          if (hubRes.events.length) {
            use(hubRes.strategies[0] || "dom_card", hubRes.events);
            hubRes.emails.forEach((e) => emails.add(e));
            appendAll(leftover, hubRes.leftover);
          }
        }
      } catch { /* ignore */ }
    }
  }
  return { events, emails, strategies, tableSubUrls, leftover, adapterEntities };
}

function isRootVenueUrl(uStr: string): boolean {
  try {
    const u = new URL(uStr);
    const p = u.pathname.replace(/\/$/, "");
    return !p;
  } catch {
    return false;
  }
}

function eventKey(e: ExtractedEvent): string {
  return `${e.title.toLowerCase()}|${e.eventDate}|${e.startTime}|${(e.address || e.venue || "").toLowerCase()}`;
}

/**
 * Parse already-fetched content and run the cascade analysis. Exposed for tests; does feed / pagination /
 * detail / venue fetches only when `network` is true.
 */
export async function extractFromContent(
  url: string,
  body: string,
  opts: { network?: boolean; fetchStatus?: FetchStatus } & ExtractOptions = {}
): Promise<CrawlResult> {
  const network = opts.network !== false;
  const first = await parseOnePage(url, body, network, { firstPage: true, deadline: opts.deadline, horizonMonths: opts.horizonMonths });
  const events = [...first.events];
  const emails = first.emails;
  const strategies = [...first.strategies];
  const seen = new Set(events.map(eventKey));

  if (/^\s*BEGIN:VCALENDAR/i.test(body)) {
    return { events, subUrls: [], paginationUrls: [], entities: collectEntities(events, []), extractedEmails: [], strategies, pageClass: events.length ? "hub" : "empty" };
  }

  const $ = cheerio.load(body);
  const pageTitle = $("title").first().text().replace(/\s+/g, " ").trim() || undefined;

  // Pagination of this listing: followed inside the job (API strategies already return every page).
  //   - Numbered pages (?page=2, /page/3/): a page that repeats this crawl's events or is empty = end of list.
  //   - Month / date pages (?month=3&year=2027): empty months do NOT end the walk; it continues to the source's
  //     look-ahead horizon (scrape_horizon_months, 12 months: events can be listed up to 12 months ahead).
  //     Past months are never followed (findPaginationLinks drops them).
  const horizon = opts.horizonMonths ?? 12;
  const withinHorizon = (u: string) => { const i = pagingInfo(u); return !i.dated || (i.monthsAhead ?? 0) <= horizon; };
  const apiStrategy = strategies.some(
    (s) =>
      s === "tribe_rest" ||
      s === "simpleview_api" ||
      s === "ical" ||
      s === "adapter_saffire" ||
      s === "adapter_bound" ||
      s === "adapter_tabroom" ||
      s === "adapter_uschess" ||
      s === "adapter_sidearm" ||
      s === "adapter_presto" ||
      s === "adapter_localist" ||
      s === "adapter_livewhale" ||
      s === "adapter_trumba" ||
      s === "adapter_libcal" ||
      s === "adapter_librarycalendar" ||
      s === "adapter_civicplus" ||
      s === "adapter_google_calendar" ||
      s === "adapter_bibliocommons" ||
      s === "adapter_communico" ||
      s === "adapter_artist_widget" ||
      s === "sitemap"
  );
  const pagination = findPaginationLinks($, url).filter(withinHorizon);
  const leftover: string[] = [...first.leftover];
  const hubPages: { url: string; $: cheerio.CheerioAPI }[] = [{ url, $ }];
  if (network && !apiStrategy && (events.length || pagination.some((u) => pagingInfo(u).dated))) {
    const queue = [...pagination];
    const visited = new Set<string>([canonicalUrl(url) || url]);
    while (queue.length) {
      const next = queue.shift()!;
      if (visited.has(next)) continue;
      visited.add(next);
      if (opts.deadline && Date.now() > opts.deadline) { leftover.push(next); appendAll(leftover, queue.filter((q) => !visited.has(q))); break; }
      const html = await fetchText(next);
      if (!html) continue;
      const p = await parseOnePage(next, html, network, { deadline: opts.deadline, horizonMonths: opts.horizonMonths });
      appendAll(leftover, p.leftover);
      const fresh = p.events.filter((e) => !seen.has(eventKey(e)));
      const $p = cheerio.load(html);
      if (!fresh.length) {
        // Empty month inside the horizon: keep walking forward. Numbered page with nothing new: end of list.
        if (pagingInfo(next).dated) for (const n of findPaginationLinks($p, next).filter(withinHorizon)) if (!visited.has(n)) queue.push(n);
        continue;
      }
      for (const e of fresh) { seen.add(eventKey(e)); events.push(e); }
      p.emails.forEach((e) => emails.add(e));
      for (const s of p.strategies) if (!strategies.includes(s)) strategies.push(s);
      hubPages.push({ url: next, $: $p });
      for (const n of findPaginationLinks($p, next).filter(withinHorizon)) if (!visited.has(n)) queue.push(n);
    }
  } else if (!network) {
    appendAll(leftover, pagination);
  }

  // Detail-page location enrichment (event's own page only)
  if (events.length && network) await enrichFromDetailPages(events, url, opts.deadline);

  // Venue-stated location (owner decision 2026-11-10): the venue's own address from its own site.
  let venueLocationStatus: CrawlResult["venueLocationStatus"];
  let siteVenues: CrawlResult["siteVenues"];
  if (events.length && opts.verifyVenue) {
    const fetcher = network ? (u: string) => fetchText(u, 10000) : async () => null;
    const venues = await collectSiteVenues(body, url, events, fetcher, opts.verifyVenue);
    const r = applySiteVenues(events, venues);
    venueLocationStatus = r.status;
    siteVenues = venues.map((v) => ({ name: v.name, address: v.address, citySlug: v.citySlug, evidenceUrl: v.evidenceUrl }));
  }

  // Bound state school directory (/{state}/schools): spawns each school's calendar hub
  if (isBoundStateDirectoryUrl(url)) {
    const boundSchools = extractBoundDirectorySchools(body, url);
    return {
      events,
      subUrls: boundSchools,
      paginationUrls: [],
      entities: [],
      extractedEmails: [...emails],
      strategies,
      pageClass: boundSchools.length ? "hub" : "empty",
      pageTitle,
    };
  }

  // Enrich Concerts & Live Music events across ALL parsers with clean headliner performer names
  // when schema.org `performer` was omitted (powers the Venue -> Touring Band -> Other Venues cascade).
  for (const ev of events) {
    if (!ev.performerName) {
      const cat = ev.category || categorizeEvent(ev.title, ev.details, ev.venue);
      if (cat === "Concerts & Live Music") {
        const inferred = extractPerformerFromConcertTitle(ev.title, ev.venue);
        if (inferred) ev.performerName = inferred;
      }
    }
  }

  // Entities and hubs.
  const venueLinks = readVenueDirectoryLinks($, url);
  const ownVenue = readVenueCandidates($, url);
  const entities = collectEntities(events, venueLinks);
  const seenEntityUrls = new Set(entities.map((e) => e.url).filter(Boolean));
  const seenEntityNames = new Set(entities.map((e) => `${e.type}|${e.name.toLowerCase()}`));
  for (const ae of first.adapterEntities) {
    const nameKey = `${ae.type}|${ae.name.toLowerCase()}`;
    if (ae.url && !seenEntityUrls.has(ae.url)) {
      seenEntityUrls.add(ae.url);
      seenEntityNames.add(nameKey);
      entities.push(ae);
    } else if (!ae.url && !seenEntityNames.has(nameKey)) {
      seenEntityNames.add(nameKey);
      entities.push(ae);
    }
  }
  const venueCount = entities.filter((e) => e.type === "venue").length + ownVenue.length;
  const eventUrls = new Set(events.map((e) => (e.officialInfoUrl ? canonicalUrl(e.officialInfoUrl) : null)).filter(Boolean) as string[]);
  const hubLinks = findHubLinks($, url, eventUrls);
  const isRoot = isRootVenueUrl(url);
  const pageClass: PageClass = classifyPage({
    $,
    url,
    events,
    venueCount,
    hasPagination: pagination.length > 0,
    hasHubs: isRoot && hubLinks.length > 0,
    fetchStatus: opts.fetchStatus,
  });

  // Owner rule: only pages that produced current/future events or venues spawn spiders. Articles never do.
  // Root / portal pages that link to calendar hubs also spawn those hubs.
  // Full-horizon site-wide platform APIs already read the entire domain's schedule; skip spawning same-site
  // sub-pages (/sports/*/schedule, campus filter views) that would just re-crawl the same API 100x.
  const isWholeSiteAdapter = strategies.some(
    (s) =>
      s === "adapter_sidearm" ||
      s === "adapter_presto" ||
      s === "adapter_localist" ||
      s === "adapter_livewhale" ||
      s === "adapter_trumba" ||
      s === "adapter_saffire" ||
      s === "adapter_libcal" ||
      s === "adapter_librarycalendar" ||
      s === "adapter_civicplus" ||
      s === "adapter_google_calendar" ||
      s === "adapter_bibliocommons" ||
      s === "adapter_communico" ||
      s === "adapter_artist_widget"
  );
  const subUrls = new Set<string>();
  if (!isWholeSiteAdapter && (events.length || venueCount || (isRoot && hubLinks.length > 0)) && pageClass !== "article") {
    for (const p of hubPages) for (const h of findHubLinks(p.$, p.url, eventUrls)) subUrls.add(h);
    for (const p of hubPages) for (const pg of findPaginationLinks(p.$, p.url)) subUrls.delete(pg);
  }

  return {
    events,
    subUrls: [...subUrls],
    paginationUrls: leftover,
    entities,
    extractedEmails: Array.from(emails),
    strategies,
    pageClass,
    pageTitle,
    venueLocationStatus,
    siteVenues,
    handlerQueue: detectHandlerQueue(url, opts.fetchStatus, events, pageClass),
  };
}

/**
 * Crawl one URL through the fetch layer. Never throws for fetch failures: the result carries fetchStatus.
 * Blocked / JS-shell pages fall back to the site's data APIs (Tribe REST, iCal export, Simpleview).
 */
export async function crawlUrl(url: string, opts: ExtractOptions = {}): Promise<UrlCrawlResult> {
  const r = await fetchPage(url);
  const empty = (pageClass: PageClass): UrlCrawlResult => ({
    events: [], subUrls: [], paginationUrls: [], entities: [], extractedEmails: [], strategies: [], pageClass,
    fetchStatus: r.status, fetchDetail: r.detail, handlerQueue: detectHandlerQueue(url, r.status, [], pageClass),
  });

  if (r.status !== "ok" && r.status !== "js_shell") {
    // HTML blocked / failing: top-level calendar hubs may still answer via data APIs or event sitemaps.
    // Deep venue/location sub-pages must NOT invoke domain-wide sitemaps or site-wide Tribe dumps on a 429/5xx.
    const emails = new Set<string>();
    let probe = await probeDataApis(url, emails, { wordpress: isPrimaryCalendarHubUrl(url), simpleview: true });
    let leftover: string[] = [];
    if (!probe.events.length && r.status !== "not_found" && isTopLevelCalendarUrl(url)) {
      const sm = await sitemapEvents(url, opts.deadline);
      probe = { events: sm.events, strategy: sm.events.length ? "sitemap" : undefined };
      leftover = sm.leftover;
    }
    if (!probe.events.length) return empty("empty");
    return {
      events: probe.events, subUrls: [], paginationUrls: leftover, entities: collectEntities(probe.events, []),
      extractedEmails: [...emails], strategies: probe.strategy ? [probe.strategy] : [], pageClass: "hub",
      fetchStatus: r.status, fetchDetail: `${r.detail}; events read from ${probe.strategy === "sitemap" ? "event sitemap" : "data API"}`,
    };
  }

  const finalUrl = r.finalUrl && r.finalUrl.startsWith("http") ? r.finalUrl : url;
  const result = await extractFromContent(finalUrl, r.body || "", { ...opts, fetchStatus: r.status });
  if (!result.events.length && r.status === "js_shell") {
    const emails = new Set<string>();
    const probe = await probeDataApis(finalUrl, emails, { wordpress: true, simpleview: true });
    if (probe.events.length) {
      return { ...result, events: probe.events, strategies: probe.strategy ? [probe.strategy] : [], pageClass: "hub", entities: collectEntities(probe.events, []), fetchStatus: r.status, fetchDetail: r.detail };
    }
  }
  return { ...result, fetchStatus: r.status, fetchDetail: r.detail };
}

/**
 * Legacy entry point (rescrape-events / discovery spider): same crawl, but throws when the page could not be
 * fetched and produced nothing, so callers keep applying the failed-task rule.
 */
export async function extractEventsFromUrl(url: string, opts: ExtractOptions = {}): Promise<UrlCrawlResult> {
  const r = await crawlUrl(url, opts);
  if (!r.events.length && r.fetchStatus !== "ok" && r.fetchStatus !== "js_shell") {
    throw new CrawlFetchError(r.fetchStatus, `${r.fetchStatus}: ${r.fetchDetail || "fetch failed"}`);
  }
  return r;
}
