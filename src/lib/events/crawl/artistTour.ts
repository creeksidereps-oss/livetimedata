// src/lib/events/crawl/artistTour.ts
//
// Music Venue <-> Touring Artist Cascade Module:
//   1. extractPerformerFromConcertTitle(): extracts clean headliner/artist names from
//      Concerts & Live Music event titles across ALL parsers when schema.org `performer` is omitted.
//   2. First-party artist-site widget readers (Owner Decision Option B, Dec 26 2026 — GEMINI.md Rule #6 exception):
//      When crawling an artist's OWN official website (/tour, /live, /dates) that embeds a Seated or
//      Bandsintown JS widget, reads the embedded widget's tour stops to capture upcoming shows and feed
//      discovered music venues + opening acts back into the spider cascade.
//      - NEVER crawls bandsintown.com / seated.com as sources.
//      - NEVER sets officialInfoUrl to an aggregator URL (always points to the artist's own pageUrl).
//      - ZERO location defaults: only records city/region/country/address/lat/lon stated by the widget.
//   3. parseArtistTourHtml(): parses plain HTML <table> / <tr> / <li> artist tour schedules
//      (e.g. "16/12/2026 | Glasgow Barrowlands" or "23 janvier 2027 | Dijon, La Vapeur") that lack
//      schema.org JSON-LD or standard event-card CSS classes.

import type { CheerioAPI } from "cheerio";
import {
  cleanHtmlEntitiesAndTags,
  cleanStr,
  formatTimeFromDate,
  isoDateFromSource,
  joinAddress,
  localizeDateWords,
  toNum,
} from "./helpers";
import type { ExtractedEvent, FoundEntity } from "./types";

// ---------------------------------------------------------------------------
// 1. Concert Title -> Headliner / Performer Extractor
// ---------------------------------------------------------------------------

const NON_ARTIST_CONCERT_RE = /\b(open\s+mic|karaoke|jam\s+session|music\s+session|traditional\s+music|irish\s+session|jazz\s+night|jazz\s+jam|blues\s+jam|trivia|bingo|choir|chorus|band\s+concert|spring\s+concert|winter\s+concert|fall\s+concert|summer\s+concert|holiday\s+concert|christmas\s+concert|annual\s+concert|recital|student\s+showcase|spring\s+showcase|fall\s+showcase|gala|fundraiser|benefit\s+concert|festival|block\s+party|battle\s+of\s+the\s+bands|middle\s+school|high\s+school|elementary\s+school|youth\s+orchestra|youth\s+symphony|all[- ]state|faculty\s+recital|senior\s+recital|junior\s+recital|graduate\s+recital|university\s+band|college\s+band|community\s+band|community\s+chorus|community\s+jam|church|worship|gospel\s+night|story\s*time|workshop|master\s*class|audition|camp|free\s+concert|concert\s+series|music\s+series|live\s+music|music\s+in\s+the\s+park|music\s+at\s+the|music\s+on\s+the|concerts?\s+in\s+the|concerts?\s+on\s+the|happy\s+hour|sunday\s+brunch|jazz\s+brunch|dj\s+night|dance\s+party|new\s+year'?s?\s+(?:eve|party|day)|book\s+rave|vinyl\s+night|sing[- ]?along|line\s+dancing|sound\s+bath|album\s+listening|listening\s+party|tribute\s+night|symphony\s+orchestra|philharmonic\s+orchestra|chamber\s+music|chamber\s+orchestra|orchestra\s+unplugged|opera\s+house|ballet|nutcracker|messiah|requiem|carols|lessons\s+and\s+carols|candlelight\s*:|candlelight\s+concert|clubhouse\s+unavailable|room\s+unavailable|facility\s+unavailable|private\s+event|private\s+party|private\s+rental|facility\s+rental|room\s+reservation|library\s+closed|museum\s+closed|city\s+hall\s+closed|office\s+closed|building\s+closed|geranium\s+sale|plant\s+sale|book\s+sale|bake\s+sale|rummage\s+sale|blood\s+drive)\b/i;

const SERIES_PREFIX_RE = /^(?:[a-z0-9'&.\- ]{2,35}?\s+(?:beats|presents|live|sessions?|series|nights?|fridays?|saturdays?|sundays?|concerts?|music|stage|showcase))\s*[:–—-]\s*/i;
const TRAILING_NOISE_RE = /\s*(?:(?:\b(?:with|w\/|feat\.?|featuring|ft\.?|plus|supported\s+by|special\s+guests?|and\s+special\s+guests?|&\s+special\s+guests?)\b.*)|(?:[:–—-]\s*(?:.*\b(?:tour|live|anniversary|album|release|show|concert|acoustic|unplugged|residency|experience|presents|in\s+concert|world\s+tour|us\s+tour|eu\s+tour|uk\s+tour)\b.*))|(?:\s*\+\s+.*)|(?:\s*\((?:[^)]*(?:202\d|tour|sold\s+out|postponed|cancelled|canceled|rescheduled|ages|18\+|21\+|night\s+\d|early\s+show|late\s+show|matinee|doors)[^)]*)\)\s*)|(?:\s*\b(?:in\s+concert|live\s+in\s+concert|world\s+tour|north\s+american\s+tour|us\s+tour|uk\s+tour|european\s+tour|tour\s+202\d|202\d\s+tour|\d+(?:st|nd|rd|th)\s+anniversary(?:\s+show|\s+tour)?|sold\s+out|cancelled|canceled|postponed)\b.*)|(?:\s+@\s+.*)|(?:\s+\bat\s+[A-Z].*))$/i;

/**
 * Extracts a clean headliner / touring artist name from a Concerts & Live Music event title.
 * Returns undefined for generic, community, school, church, or non-artist concert titles.
 */
export function extractPerformerFromConcertTitle(title?: string | null, venue?: string | null): string | undefined {
  const raw = cleanStr(title);
  if (!raw || raw.length < 3 || raw.length > 140) return undefined;
  if (NON_ARTIST_CONCERT_RE.test(raw)) return undefined;

  let candidate = raw;
  // Strip recognizable event series prefixes ("Ballantyne Beats: Cassette Rewind" -> "Cassette Rewind")
  candidate = candidate.replace(SERIES_PREFIX_RE, "");
  // Strip "An Evening With ..." / "A Night With ..."
  candidate = candidate.replace(/^(?:an\s+evening\s+with|a\s+night\s+with|live\s*[:–—-]\s*|concert\s*[:–—-]\s*)/i, "");
  // Strip supporting acts, tour subtitles, dates, venue suffixes (run twice for layered suffixes)
  for (let i = 0; i < 2; i++) {
    candidate = candidate.replace(TRAILING_NOISE_RE, "").trim();
  }
  // Remove trailing punctuation or quotes
  candidate = candidate.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/[\s:–—\-|/,]+$/, "").trim();

  if (!candidate || candidate.length < 2 || candidate.length > 60) return undefined;
  if (NON_ARTIST_CONCERT_RE.test(candidate)) return undefined;

  // Reject titles that look like generic phrases, dates, times, prices, or sentences
  const words = candidate.split(/\s+/).filter(Boolean);
  if (words.length > 6) return undefined;
  if (/\b(202\d|19\d\d|am|pm|tickets?|free|doors|show|night|friday|saturday|sunday|monday|tuesday|wednesday|thursday|january|february|march|april|june|july|august|september|october|november|december|tribute)\b/i.test(candidate)) {
    return undefined;
  }
  if (/[$€£¥]|^\d+$|^[^a-zA-Z\u00C0-\u024F]+$/.test(candidate)) return undefined;

  // Never emit the venue name itself as a performer
  const cleanVenue = cleanStr(venue).toLowerCase();
  if (cleanVenue && (candidate.toLowerCase() === cleanVenue || cleanVenue.includes(candidate.toLowerCase()))) {
    return undefined;
  }

  return candidate;
}

// ---------------------------------------------------------------------------
// 2. First-Party Artist-Site Embedded Tour Widgets (Seated + Bandsintown)
//    Owner Option B exception (GEMINI.md Rule #6): ONLY runs when crawling an
//    artist's own official site, NEVER on aggregator domains, and NEVER emits
//    aggregator links.
// ---------------------------------------------------------------------------

function isAggregatorHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /(?:^|\.)(bandsintown|seated|songkick|ticketmaster|livenation|eventbrite|stubhub|seatgeek|axs|dice|vividseats)\./i.test(h);
  } catch {
    return true;
  }
}

function decodeHtmlAttrs(html: string): string {
  // Unescape iframe srcdoc attributes so widgets embedded inside <iframe srcdoc="..."> are detected too;
  // prepend decoded fragments so tag matchers inspect unescaped inner tags before outer <iframe srcdoc=...>.
  const srcdocs: string[] = [];
  const re = /srcdoc="([^"]*)"|srcdoc='([^']*)'/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1] ?? m[2] ?? "";
    srcdocs.push(
      raw
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#0?39;|&apos;/g, "'")
        .replace(/&amp;/g, "&")
    );
  }
  return srcdocs.length ? `${srcdocs.join("\n")}\n${html}` : html;
}

export function detectSeatedWidgetId(html: string): string | null {
  const full = decodeHtmlAttrs(html);
  if (!/seated\.com|seated-widget|seated-55fdf2c0/i.test(full)) return null;
  const m =
    full.match(/data-artist-id=["']([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']/i) ||
    full.match(/cdn\.seated\.com\/api\/(?:v\d+\/)?tour\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m?.[1] || null;
}

export interface BandsintownWidgetInfo {
  artistName: string;
  appId?: string;
}

export function detectBandsintownWidget(html: string): BandsintownWidgetInfo | null {
  const full = decodeHtmlAttrs(html);
  if (!/bit-widget-initializer|widgetv\d*\.bandsintown\.com/i.test(full)) return null;
  const tag = full.match(/<[^>]*bit-widget-initializer[^>]*>/i)?.[0];
  if (!tag) return null;
  const artistName = tag.match(/data-artist-name=["']([^"']+)["']/i)?.[1]?.trim();
  if (!artistName) return null;
  const appId = tag.match(/data-app-id=["']([^"']*)["']/i)?.[1]?.trim() || undefined;
  return { artistName, appId };
}

function parseCityLocationString(formatted: string): { city?: string; region?: string; country?: string } {
  const parts = formatted.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { city: parts[0] };
  if (parts.length === 2) {
    // "Des Moines, IA" or "London, UK" or "Berlin, Germany"
    const second = parts[1];
    if (/^(uk|united kingdom|england|scotland|wales|germany|deutschland|france|spain|italy|netherlands|australia|canada|japan|mexico|brazil|ireland|sweden|norway|denmark|belgium|switzerland|austria|poland|new zealand)$/i.test(second)) {
      return { city: parts[0], country: second };
    }
    return { city: parts[0], region: second };
  }
  return { city: parts[0], region: parts[1], country: parts[parts.length - 1] };
}

export function parseSeatedTourResponse(json: any, pageUrl: string): ExtractedEvent[] {
  const artistName = cleanStr(json?.data?.attributes?.name);
  const included = Array.isArray(json?.included) ? json.included : [];
  const today = new Date().toISOString().slice(0, 10);
  const out: ExtractedEvent[] = [];

  for (const item of included) {
    if (item?.type !== "tour-events") continue;
    const attr = item?.attributes || {};
    const eventDate = cleanStr(attr["starts-at-date-local"]).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || eventDate < today) continue;

    const venue = cleanStr(attr["venue-name"]);
    const formattedAddr = cleanStr(attr["formatted-address"]);
    const loc = parseCityLocationString(formattedAddr);
    const details = cleanStr(attr.details);
    const title = artistName
      ? (details && details.length <= 60 && !details.toLowerCase().includes(artistName.toLowerCase()) ? `${artistName} — ${details}` : artistName)
      : details;
    if (!title) continue;

    out.push({
      title,
      details,
      category: "Concerts & Live Music",
      venue,
      // Seated `starts-at` is frequently UTC midnight placeholder without venue timezone; leave blank (Time TBA)
      startTime: "",
      eventDate,
      city: loc.city,
      region: loc.region,
      country: loc.country,
      sourceUrl: pageUrl,
      officialInfoUrl: pageUrl,
      performerName: artistName || undefined,
      strategy: "adapter_artist_widget",
    });
  }
  return out;
}

export function parseBandsintownEvents(
  items: any[],
  fallbackArtistName: string,
  pageUrl: string
): { events: ExtractedEvent[]; entities: FoundEntity[] } {
  const today = new Date().toISOString().slice(0, 10);
  const events: ExtractedEvent[] = [];
  const entities: FoundEntity[] = [];
  const seenOpeners = new Set<string>();
  const cleanFallback = fallbackArtistName.startsWith("id_") ? "" : cleanStr(fallbackArtistName);

  for (const ev of items) {
    if (!ev || typeof ev !== "object") continue;
    const dt = cleanStr(ev.datetime);
    const m = dt.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?/);
    if (!m) continue;
    const eventDate = m[1];
    if (eventDate < today) continue;

    let startTime = "";
    if (m[2] && m[3] && !(m[2] === "00" && m[3] === "00")) {
      const h = parseInt(m[2], 10);
      const min = m[3];
      if (h >= 0 && h <= 23) {
        const ampm = h >= 12 ? "PM" : "AM";
        const h12 = h % 12 === 0 ? 12 : h % 12;
        startTime = `${h12}:${min} ${ampm}`;
      }
    }

    const lineup = Array.isArray(ev.lineup) ? ev.lineup.map((x: any) => cleanStr(x)).filter(Boolean) : [];
    const primaryPerformer = lineup[0] || cleanFallback || undefined;
    for (const act of lineup.slice(1)) {
      const key = act.toLowerCase();
      if (!seenOpeners.has(key)) {
        seenOpeners.add(key);
        entities.push({ name: act, type: "performer" });
      }
    }

    const v = ev.venue || {};
    const venue = cleanStr(v.name);
    const city = cleanStr(v.city) || undefined;
    const region = cleanStr(v.region) || undefined;
    const country = cleanStr(v.country) || undefined;
    const street = cleanStr(v.street_address) || undefined;
    const postal = cleanStr(v.postal_code) || undefined;
    const address = street ? joinAddress(street, city, region, postal, country) : undefined;
    const lat = toNum(v.latitude);
    const lon = toNum(v.longitude);

    const rawTitle = cleanStr(ev.title);
    const title = rawTitle || (lineup.length > 1 ? lineup.slice(0, 3).join(" + ") : primaryPerformer || venue);
    if (!title) continue;

    events.push({
      title,
      details: cleanStr(ev.description),
      category: "Concerts & Live Music",
      venue,
      startTime,
      eventDate,
      city,
      region,
      country,
      address,
      lat,
      lon,
      sourceUrl: pageUrl,
      // Strictly link to the artist's OWN official site — never to bandsintown.com
      officialInfoUrl: pageUrl,
      performerName: primaryPerformer,
      strategy: "adapter_artist_widget",
    });
  }
  return { events, entities };
}

/**
 * Reads first-party Seated or Bandsintown widgets embedded on an artist's own official website.
 * Strictly refuses to run if pageUrl is itself an aggregator host.
 */
export async function artistTourWidgetEvents(
  html: string,
  pageUrl: string
): Promise<{ events: ExtractedEvent[]; entities: FoundEntity[] }> {
  if (isAggregatorHost(pageUrl)) return { events: [], entities: [] };

  // 1. Seated embedded widget (cdn.seated.com/api/tour/{uuid}?include=tour-events)
  const seatedId = detectSeatedWidgetId(html);
  if (seatedId) {
    try {
      const res = await fetch(`https://cdn.seated.com/api/tour/${seatedId}?include=tour-events`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "application/vnd.api+json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json = await res.json();
        const events = parseSeatedTourResponse(json, pageUrl);
        if (events.length) return { events, entities: [] };
      }
    } catch { /* fall through */ }
  }

  // 2. Bandsintown embedded widget (rest.bandsintown.com/artists/{name}/events?app_id=js_{host})
  const bit = detectBandsintownWidget(html);
  if (bit) {
    let host = "";
    try { host = new URL(pageUrl).hostname.toLowerCase(); } catch { /* ignore */ }
    const appIds = [...new Set([host ? `js_${host}` : "", bit.appId || ""].filter(Boolean))];
    for (const appId of appIds) {
      try {
        const ep = `https://rest.bandsintown.com/artists/${encodeURIComponent(bit.artistName)}/events?app_id=${encodeURIComponent(appId)}&date=upcoming`;
        const res = await fetch(ep, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data) && data.length > 0) {
            return parseBandsintownEvents(data, bit.artistName, pageUrl);
          }
        }
      } catch { /* try next appId */ }
    }
  }

  return { events: [], entities: [] };
}

// ---------------------------------------------------------------------------
// 3. Plain-HTML Artist Tour Table / Row Parser
//    Handles artist /tour, /dates, /live, /shows pages whose schedule is plain
//    <tr> rows or simple date+city+venue rows (e.g. bunnymen.com/tour/,
//    misanthrope-metal.com/dates/).
// ---------------------------------------------------------------------------

const TOUR_PAGE_HINT_RE = /\/(tour|tour-dates|tourdates|dates|shows|live|gigs|concerts|schedule|termine)\b/i;

function inferArtistFromTitle($: CheerioAPI): string {
  const h1 = cleanStr($("h1").first().text());
  const title = cleanStr($("title").first().text());
  const raw = (title || h1)
    .replace(/\b(tour\s*dates?|tour|dates?|shows?|live|concerts?|events?|tickets?|official\s+(?:web)?site|home)\b/gi, "")
    .replace(/^[\s|–—\-:•·]+|[\s|–—\-:•·]+$/g, "")
    .split(/\s*[|–—•·]\s*/)[0]
    ?.trim();
  return raw && raw.length >= 2 && raw.length <= 60 ? raw : "";
}

function parseTourDateCell(text: string): string | null {
  const cleaned = cleanStr(text);
  if (!cleaned) return null;
  // DD/MM/YYYY or DD.MM.YYYY (very common on European/UK artist tour tables like bunnymen.com: 16/12/2026)
  const dmy = cleaned.match(/\b(\d{1,2})[./-](\d{1,2})[./-](202\d)\b/);
  if (dmy) {
    const a = parseInt(dmy[1], 10);
    const b = parseInt(dmy[2], 10);
    const y = dmy[3];
    // If first number > 12 it is unambiguously DD/MM/YYYY; if both <= 12 and separator is '.' or '/' assume DD/MM on European tour tables unless month > 12
    const month = a > 12 ? b : b > 12 ? a : b;
    const day = a > 12 ? a : b > 12 ? b : a;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const localized = localizeDateWords(cleaned);
  return isoDateFromSource(localized) || null;
}

/**
 * Parses plain HTML <table> tour schedules on artist tour pages when structured feeds/cards yield 0 events.
 */
export function parseArtistTourHtml($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  const pageTitle = cleanStr($("title").first().text());
  if (!TOUR_PAGE_HINT_RE.test(pageUrl) && !/\b(tour|dates|shows|concerts|gigs)\b/i.test(pageTitle)) {
    return [];
  }

  const artistName = inferArtistFromTitle($);
  if (!artistName) return [];

  const today = new Date().toISOString().slice(0, 10);
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  $("table tr").each((_, tr) => {
    const cells = $(tr)
      .find("td, th")
      .map((__, td) => cleanStr(cleanHtmlEntitiesAndTags($(td).text())))
      .get()
      .filter(Boolean);
    if (cells.length < 2 || cells.length > 6) return;

    let dateIdx = -1;
    let eventDate: string | null = null;
    for (let i = 0; i < cells.length; i++) {
      const d = parseTourDateCell(cells[i]);
      if (d) { dateIdx = i; eventDate = d; break; }
    }
    if (!eventDate || eventDate < today) return;

    // Remaining non-CTA cells hold venue and/or city
    const infoCells = cells.filter(
      (c, idx) =>
        idx !== dateIdx &&
        !/^(tickets?|buy\s*tickets?|sold\s*out|rsvp|vip|info|more\s*info|billetterie|billets?)$/i.test(c)
    );
    if (infoCells.length === 0) return;

    let city: string | undefined;
    let region: string | undefined;
    let country: string | undefined;
    let venue = "";

    if (infoCells.length >= 2) {
      // Heuristic: cell with comma (e.g. "Austin, TX" or "London, UK") is location; the other is venue
      const locCell = infoCells.find((c) => c.includes(","));
      const otherCells = infoCells.filter((c) => c !== locCell);
      if (locCell) {
        const loc = parseCityLocationString(locCell);
        city = loc.city;
        region = loc.region;
        country = loc.country;
        venue = otherCells[0] || "";
      } else {
        // Common 2-column order: [City, Venue] or [Venue, City]
        city = infoCells[0];
        venue = infoCells[1];
      }
    } else {
      // Single combined cell like "Dijon, La Vapeur" or "Glasgow Barrowlands"
      const single = infoCells[0];
      if (single.includes(",")) {
        const parts = single.split(",").map((p) => p.trim()).filter(Boolean);
        city = parts[0];
        venue = parts.slice(1).join(", ");
      } else {
        venue = single;
      }
    }

    const key = `${eventDate}|${venue.toLowerCase()}|${(city || "").toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);

    out.push({
      title: artistName,
      details: "",
      category: "Concerts & Live Music",
      venue,
      startTime: "",
      eventDate,
      city,
      region,
      country,
      sourceUrl: pageUrl,
      officialInfoUrl: pageUrl,
      performerName: artistName,
      strategy: "artist_tour_html",
    });
  });

  // Require at least 2 dated rows so a stray 1-row footer table is never mistaken for a tour schedule
  return out.length >= 2 ? out : [];
}
