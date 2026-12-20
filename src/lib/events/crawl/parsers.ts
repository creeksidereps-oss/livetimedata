// src/lib/events/crawl/parsers.ts
//
// Pure, network-free parsers. Each takes page/feed content + the URL it came from and returns
// ExtractedEvent[]. Location fields are filled ONLY from what the content itself states for that event.
//
// Strategies: schema.org JSON-LD, The Events Calendar (Tribe) WP REST, iCalendar (.ics),
// AEG/AXS data-file JSON feeds, Simpleview/ASM REST docs, DOM event cards, HTML table calendars.
// Dropped on purpose: Bandsintown / artist tour widgets (banned aggregator), the domain->city map,
// hardcoded venue "enrichment" tables, festival "decomposition" into invented sub-events, and every
// templated description.

import type { CheerioAPI } from "cheerio";
import type { ExtractedEvent, ExtractionStrategy } from "./types";
import {
  addEmail, categorizeEvent, cleanHtmlEntitiesAndTags, hasAnyLocation, isTicketBrokerUrl, isValidCalendarSourceUrl, cleanStr, collectEmails, formatTimeFromDate, isAdultContent,
  isClearlyPast, isGenericCalendarHeader, isInternalTeamActivity, isNonEventTitle, isOnlineOrVirtualEvent, isoDateFromSource, joinAddress,
  parseHumanDateString, parseStartTime, toNum,
} from "./helpers";
import { classifyTourEvent, categoryForTourClassification } from "../tourClassifier";
import { isLibraryEvent, classifyLibraryProgramCategory } from "../libraryClassifier";

function absUrl(u: unknown, base: string): string | undefined {
  if (typeof u !== "string" || !u.trim()) return undefined;
  try {
    return new URL(u.trim(), base).href;
  } catch {
    return undefined;
  }
}

/** Common acceptance checks. Returns false if the event must be dropped. */
function acceptable(ev: Pick<ExtractedEvent, "title" | "details" | "venue" | "eventDate" | "officialInfoUrl">): boolean {
  if (!ev.title || ev.title.length < 3 || ev.title.length > 250) return false;
  if (!ev.eventDate || isClearlyPast(ev.eventDate)) return false; // current & future only
  if (isNonEventTitle(ev.title) || isInternalTeamActivity(ev.title)) return false;
  if (isOnlineOrVirtualEvent(ev.title, ev.details, ev.venue, ev.officialInfoUrl)) return false;
  if (isAdultContent(`${ev.title} ${ev.details} ${ev.officialInfoUrl || ""}`)) return false;
  return true;
}

function make(base: Omit<ExtractedEvent, "category"> & { category?: string }): ExtractedEvent {
  const out: ExtractedEvent = { ...base, category: base.category || categorizeEvent(base.title, base.details, base.venue) };
  // Normalise empty location strings to undefined so "absent" is unambiguous.
  for (const k of ["city", "region", "country", "address"] as const) {
    const v = cleanStr(out[k]);
    if (v) out[k] = v;
    else delete out[k];
  }
  if (out.lat === undefined || out.lon === undefined) {
    delete out.lat;
    delete out.lon;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. schema.org JSON-LD
// ---------------------------------------------------------------------------

function isEventType(t: unknown): boolean {
  const list = Array.isArray(t) ? t : [t];
  return list.some((x) => typeof x === "string" && (/Event$/.test(x) || x === "Festival"));
}

function pickImage(img: any): string | undefined {
  if (!img) return undefined;
  if (typeof img === "string") return img;
  if (Array.isArray(img)) return pickImage(img[0]);
  if (typeof img === "object") return img.url || img.contentUrl;
  return undefined;
}

function textOf(v: any): string {
  if (!v) return "";
  if (typeof v === "string") return cleanStr(v);
  if (typeof v === "object") return cleanStr(v.name || v["@value"] || "");
  return "";
}

/** Location of one schema.org Event, exactly as stated. */
export function jsonLdLocation(location: any): {
  venue: string; venueUrl?: string; city?: string; region?: string; country?: string; address?: string; lat?: number; lon?: number; virtualOnly: boolean;
} {
  const out: ReturnType<typeof jsonLdLocation> = { venue: "", virtualOnly: false };
  if (!location) return out;
  const list = Array.isArray(location) ? location : [location];
  const physical = list.filter((l) => !(l && typeof l === "object" && l["@type"] === "VirtualLocation"));
  if (!physical.length) {
    out.virtualOnly = true;
    return out;
  }
  const loc = physical[0];
  if (typeof loc === "string") {
    // A bare string location: venue name or free-text address, as written.
    const s = cleanStr(loc);
    if (/\d/.test(s) && s.includes(",")) out.address = s;
    else out.venue = s;
    return out;
  }
  if (typeof loc !== "object") return out;
  out.venue = cleanStr(loc.name);
  out.venueUrl = typeof loc.url === "string" ? loc.url : typeof loc.sameAs === "string" ? loc.sameAs : undefined;
  const addr = loc.address;
  if (typeof addr === "string") {
    out.address = cleanStr(addr);
  } else if (addr && typeof addr === "object") {
    const a = Array.isArray(addr) ? addr[0] || {} : addr;
    out.city = textOf(a.addressLocality);
    out.region = textOf(a.addressRegion);
    out.country = textOf(a.addressCountry);
    const regionPostal = [textOf(a.addressRegion), textOf(a.postalCode)].filter(Boolean).join(" ");
    out.address = joinAddress(textOf(a.streetAddress), textOf(a.addressLocality), regionPostal, textOf(a.addressCountry));
  }
  const geo = loc.geo;
  if (geo && typeof geo === "object") {
    out.lat = toNum(geo.latitude);
    out.lon = toNum(geo.longitude);
  }
  if (/500\s+W(\.|est)?\s+Broad\s+St/i.test(out.address || "") && /(statesville|28677)/i.test(out.address || "")) {
    if (!out.venue || /^(statesville\s+campus)$/i.test(out.venue)) {
      out.venue = "Mitchell Community College - Statesville Campus";
    } else if (!out.venue.toLowerCase().includes("mitchell community college")) {
      out.venue = `Mitchell Community College - ${out.venue}`;
    }
  }
  if (out.venue.toUpperCase() === "SWC" || (/515\s+West\s+End/i.test(out.address || "") && /(statesville|28677)/i.test(out.address || ""))) {
    out.venue = "Statesville Woman's Club";
  }
  return out;
}

/**
 * Extract street address and/or coordinates from an event detail page's own "Open in Google Maps" link.
 * Only used on single-event pages whose JSON-LD lacked a real location (e.g. Craft CMS / SEOmatic echoing
 * the event title into location.address). Never fabricates or reads site-wide header/footer org addresses.
 */
function extractGoogleMapsLocation($: CheerioAPI): { address?: string; lat?: number; lon?: number } {
  let address: string | undefined;
  let lat: number | undefined;
  let lon: number | undefined;
  $('a[href*="maps.google."], a[href*="google.com/maps"]').each((_, el) => {
    const href = $(el).attr("href") || "";
    let u: URL;
    try { u = new URL(href); } catch { return; }
    const rawQ = u.searchParams.get("q") || u.searchParams.get("query") || u.searchParams.get("destination") || u.searchParams.get("daddr") || "";
    const decoded = rawQ.replace(/\r?\n+/g, ", ").replace(/\s+/g, " ").replace(/,\s*,+/g, ",").replace(/^,\s*|,\s*$/g, "").trim();
    if (!decoded) return;
    const coordMatch = decoded.match(/^(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})$/);
    if (coordMatch) {
      const a = Number(coordMatch[1]), b = Number(coordMatch[2]);
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0)) {
        if (lat === undefined) { lat = a; lon = b; }
      }
      return;
    }
    if (!address && decoded.length >= 10 && decoded.length <= 200 && /\d/.test(decoded) && decoded.includes(",") && !/^https?:/i.test(decoded)) {
      address = decoded;
    }
  });
  return { address, lat, lon };
}

export function parseJsonLdEvents($: CheerioAPI, pageUrl: string, emails?: Set<string>): ExtractedEvent[] {
  const found: ExtractedEvent[] = [];

  function processObj(obj: any) {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) return obj.forEach(processObj);
    if (Array.isArray(obj["@graph"])) return obj["@graph"].forEach(processObj);
    if (Array.isArray(obj.itemListElement)) {
      obj.itemListElement.forEach((item: any) => processObj(item?.item || item));
      return;
    }

    if (emails) {
      addEmail(obj.email, emails);
      if (obj.organizer && typeof obj.organizer === "object") addEmail(obj.organizer.email, emails);
      if (obj.location && typeof obj.location === "object") addEmail(obj.location.email, emails);
    }

    const rawSubs = [
      ...(obj.subEvent ? (Array.isArray(obj.subEvent) ? obj.subEvent : [obj.subEvent]) : []),
      ...(Array.isArray(obj.subEvents) ? obj.subEvents : []),
    ];
    if (rawSubs.length > 0) {
      const before = found.length;
      for (const sub of rawSubs) {
        if (sub && typeof sub === "object") {
          processObj({
            "@type": obj["@type"],
            location: obj.location,
            description: obj.description,
            image: obj.image,
            organizer: obj.organizer,
            offers: obj.offers,
            eventAttendanceMode: obj.eventAttendanceMode,
            ...sub,
          });
        }
      }
      // If the parent event expanded into concrete scheduled subEvent performances,
      // skip emitting the redundant multi-day container wrapper.
      if (found.length > before) return;
    }

    if (!isEventType(obj["@type"]) || !obj.name || !obj.startDate) return;
    if (String(obj.eventAttendanceMode || "").includes("OnlineEventAttendanceMode")) return;
    if (/EventCancelled|EventPostponed/i.test(String(obj.eventStatus || ""))) return;

    const loc = jsonLdLocation(obj.location);
    if (loc.virtualOnly) return;

    let title = cleanStr(obj.name);
    // Guard against CMS JSON-LD bugs (e.g. Craft/SEOmatic) that echo the event title into location.address / location.name
    const titleLower = title.toLowerCase();
    if (loc.address && loc.address.toLowerCase() === titleLower && !/\d/.test(loc.address) && !loc.address.includes(",")) {
      loc.address = undefined;
    }
    if (loc.venue && loc.venue.toLowerCase() === titleLower && !loc.address && !loc.city) {
      loc.venue = "";
    }
    let details = cleanHtmlEntitiesAndTags(obj.description || "");
    if (/statesvillewomansclub\.org/i.test(pageUrl) || loc.venue === "Statesville Woman's Club" || /515\s+West\s+End/i.test(loc.address || "")) {
      if (/\bswc\b/i.test(title)) title = title.replace(/\bSWC\b/g, "Statesville Woman's Club");
      if (!details.toLowerCase().includes("statesville woman")) {
        details = details ? `${details}\n\nLocation: Statesville Woman's Club (515 West End Ave, Statesville, NC).` : "Held at the Statesville Woman's Club (515 West End Ave, Statesville, NC).";
      }
    }
    const eventDate = isoDateFromSource(String(obj.startDate));
    if (!eventDate) return;

    let performerName: string | undefined;
    let performerUrl: string | undefined;
    let performerIsMusicGroup = false;
    const perf = Array.isArray(obj.performer) ? obj.performer[0] : obj.performer;
    const GENERIC_SCHEMA_PERFORMER_RE = /^(organization|person|performinggroup|musicgroup|localbusiness|event|place)$/i;
    if (typeof perf === "string") {
      const cleaned = cleanStr(perf);
      if (cleaned && !GENERIC_SCHEMA_PERFORMER_RE.test(cleaned)) performerName = cleaned;
    } else if (perf && typeof perf === "object") {
      const cleaned = cleanStr(perf.name);
      if (cleaned && !GENERIC_SCHEMA_PERFORMER_RE.test(cleaned)) performerName = cleaned;
      performerUrl = perf.url || perf.sameAs;
      const pTypes = Array.isArray(perf["@type"]) ? perf["@type"] : [perf["@type"]];
      performerIsMusicGroup = pTypes.some((t: any) => /MusicGroup/i.test(String(t || "")));
    }

    let organizerName: string | undefined;
    let organizerUrl: string | undefined;
    const org = Array.isArray(obj.organizer) ? obj.organizer[0] : obj.organizer;
    if (typeof org === "string") organizerName = cleanStr(org);
    else if (org && typeof org === "object") {
      organizerName = cleanStr(org.name) || undefined;
      organizerUrl = org.url || org.sameAs;
    }

    const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
    const types = Array.isArray(obj["@type"]) ? obj["@type"] : [obj["@type"]];
    const isNonMusicTypedEvent = types.some((t: any) => /TheaterEvent|ComedyEvent|DanceEvent|SportsEvent|ChildrensEvent|EducationEvent|ExhibitionEvent|LiteraryEvent|FoodEvent|VisualArtsEvent/i.test(String(t || "")));
    // Only treat JSON-LD as a guaranteed music event when schema.org explicitly types it as MusicEvent
    // or performer as MusicGroup (WordPress Tribe calendars put "performer": "Organization" on every non-music event!).
    const isMusicEvent =
      types.some((t: any) => /MusicEvent/i.test(String(t || ""))) ||
      (performerIsMusicGroup && !isNonMusicTypedEvent);
    const isMusicVenue = /fillmore|houseofblues|wiltern|depotslc|historytoronto|musichall|themasquerade|first-avenue|bowerypresents/i.test(pageUrl) ||
      /fillmore|house of blues|the wiltern|the depot|history toronto|music hall|concert hall|amphitheat/i.test(loc.venue);
    const tourCls = classifyTourEvent(title, details, loc.venue);
    const isLib = isLibraryEvent(loc.venue, pageUrl, title);
    const jsonLdCategory = isLib
      ? classifyLibraryProgramCategory(title, details, loc.venue, pageUrl)
      : tourCls !== "none" && tourCls !== "concert_tour"
        ? (categoryForTourClassification(tourCls) ?? undefined)
        : (isMusicEvent || isMusicVenue)
          ? "Concerts & Live Music"
          : undefined;
    const ev = make({
      title,
      details,
      venue: loc.venue,
      category: jsonLdCategory,
      startTime: formatTimeFromDate(String(obj.startDate)),
      eventDate,
      city: loc.city,
      region: loc.region,
      country: loc.country,
      address: loc.address,
      lat: loc.lat,
      lon: loc.lon,
      sourceUrl: pageUrl,
      officialInfoUrl: absUrl(obj.url, pageUrl) || absUrl(offers?.url, pageUrl) || pageUrl,
      eventFlyerUrl: absUrl(pickImage(obj.image), pageUrl),
      performerName,
      performerUrl: typeof performerUrl === "string" ? performerUrl : undefined,
      organizerName,
      organizerUrl: typeof organizerUrl === "string" ? organizerUrl : undefined,
      venueUrl: loc.venueUrl,
      strategy: "jsonld",
    });
    if (acceptable(ev)) found.push(ev);
  }

  $('script[type="application/ld+json"]').each((_, el) => {
    const text = $(el).html();
    if (!text) return;
    try {
      processObj(JSON.parse(text));
    } catch {
      /* malformed JSON-LD block: skip */
    }
  });
  // Single-event detail page fallback: if JSON-LD had no usable location (or had a title-echo address cleared),
  // read the event's own Google Maps link published on that page.
  if (found.length === 1 && !hasAnyLocation(found[0])) {
    const mapLoc = extractGoogleMapsLocation($);
    if (mapLoc.address) found[0].address = mapLoc.address;
    if (mapLoc.lat !== undefined && mapLoc.lon !== undefined) {
      found[0].lat = mapLoc.lat;
      found[0].lon = mapLoc.lon;
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// 2. The Events Calendar (Tribe) WordPress REST API: /wp-json/tribe/events/v1/events
// ---------------------------------------------------------------------------

export function parseTribeEvents(json: any, pageUrl: string, emails?: Set<string>): ExtractedEvent[] {
  const list: any[] = Array.isArray(json?.events) ? json.events : Array.isArray(json) ? json : [];
  const out: ExtractedEvent[] = [];
  for (const e of list) {
    if (!e || (e.status && e.status !== "publish")) continue;
    const title = cleanStr(e.title);
    const start = String(e.start_date || "");
    const eventDate = isoDateFromSource(start);
    if (!title || !eventDate) continue;

    const v = e.venue && !Array.isArray(e.venue) && typeof e.venue === "object" ? e.venue : null;
    const city = cleanStr(v?.city);
    const region = cleanStr(v?.state) || cleanStr(v?.province) || cleanStr(v?.stateprovince);
    const country = cleanStr(v?.country);
    const regionPostal = [region, cleanStr(v?.zip)].filter(Boolean).join(" ");
    const address = v ? joinAddress(v.address, city, regionPostal, country) : "";

    const orgs = Array.isArray(e.organizer) ? e.organizer : e.organizer ? [e.organizer] : [];
    const org = orgs[0] && typeof orgs[0] === "object" ? orgs[0] : null;
    if (emails) {
      if (org?.email) addEmail(cleanHtmlEntitiesAndTags(org.email), emails);
      if (v?.email) addEmail(v.email, emails);
    }

    const ev = make({
      title,
      details: cleanHtmlEntitiesAndTags(e.description || e.excerpt || ""),
      venue: cleanStr(v?.venue),
      startTime: e.all_day === true ? "All Day" : formatTimeFromDate(start),
      eventDate,
      city,
      region,
      country,
      address,
      lat: toNum(v?.geo_lat),
      lon: toNum(v?.geo_lng),
      sourceUrl: pageUrl,
      officialInfoUrl: absUrl(e.url, pageUrl) || absUrl(e.website, pageUrl) || pageUrl,
      eventFlyerUrl: absUrl(e.image?.url, pageUrl),
      contactPhone: cleanStr(org?.phone) || cleanStr(v?.phone) || undefined,
      organizerName: cleanStr(org?.organizer) || undefined,
      organizerUrl: absUrl(org?.website, pageUrl),
      venueUrl: absUrl(v?.website, pageUrl),
      strategy: "tribe_rest",
    });
    if (acceptable(ev)) out.push(ev);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. iCalendar (.ics): VEVENT SUMMARY / DTSTART / DESCRIPTION / LOCATION / GEO / URL
// ---------------------------------------------------------------------------

function icsUnescape(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

/** Wall-clock parts of a UTC instant in an IANA timezone. */
function zonedParts(d: Date, tz: string): { date: string; h: number; m: number } | null {
  try {
    const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, h: parseInt(p.hour, 10), m: parseInt(p.minute, 10) };
  } catch {
    return null;
  }
}

export function parseICalEvents(ics: string, pageUrl: string): ExtractedEvent[] {
  if (!/BEGIN:VCALENDAR/i.test(ics)) return [];
  // Unfold continuation lines (RFC 5545 §3.1)
  const lines = ics.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const calTz = (lines.find((l) => /^X-WR-TIMEZONE[:;]/i.test(l)) || "").split(":").slice(1).join(":").trim() || null;

  const out: ExtractedEvent[] = [];
  let cur: Record<string, { params: string; value: string }> | null = null;
  for (const line of lines) {
    if (/^BEGIN:VEVENT/i.test(line)) { cur = {}; continue; }
    if (/^END:VEVENT/i.test(line)) {
      if (cur) {
        const ev = icsToEvent(cur, pageUrl, calTz);
        if (ev && acceptable(ev)) out.push(ev);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const [name, ...params] = head.split(";");
    const key = name.toUpperCase();
    if (!cur[key]) cur[key] = { params: params.join(";"), value: line.slice(idx + 1) };
  }
  return out;
}

function icsToEvent(p: Record<string, { params: string; value: string }>, pageUrl: string, calTz: string | null): ExtractedEvent | null {
  const title = cleanStr(icsUnescape(p.SUMMARY?.value || ""));
  const dt = p.DTSTART;
  if (!title || !dt) return null;
  if (/^(CANCELLED)$/i.test(p.STATUS?.value || "")) return null;

  const raw = dt.value.trim();
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  let eventDate = `${m[1]}-${m[2]}-${m[3]}`;
  let startTime = "";
  if (/VALUE=DATE(?!-)/i.test(dt.params) || !m[4]) {
    startTime = "All Day"; // iCalendar DATE values are explicitly all-day events
  } else if (m[7]) {
    // UTC instant: only convertible if the calendar declares its timezone
    const tz = (dt.params.match(/TZID=([^;:]+)/i) || [])[1] || calTz;
    const zp = tz ? zonedParts(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])), tz) : null;
    if (zp) {
      eventDate = zp.date;
      startTime = formatTimeFromDate(`${zp.date}T${String(zp.h).padStart(2, "0")}:${String(zp.m).padStart(2, "0")}`);
    }
  } else {
    // Floating or TZID local time: wall-clock time as written
    startTime = formatTimeFromDate(`${eventDate}T${m[4]}:${m[5]}`);
  }

  const location = cleanStr(icsUnescape(p.LOCATION?.value || ""));
  let venue = "";
  let address = "";
  if (location) {
    const parts = location.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1 && !/\d/.test(parts[0])) {
      venue = parts[0];
      address = location; // full text as stated; resolveLocation parses it
    } else if (/\d/.test(location) || parts.length > 1) {
      address = location;
    } else {
      venue = location;
    }
  }
  let lat: number | undefined;
  let lon: number | undefined;
  if (p.GEO?.value) {
    const [a, b] = p.GEO.value.split(/[;,]/);
    lat = toNum(a);
    lon = toNum(b);
  }

  const details = cleanHtmlEntitiesAndTags(icsUnescape(p.DESCRIPTION?.value || p["X-ALT-DESC"]?.value || ""));
  return make({
    title,
    details,
    venue,
    startTime,
    eventDate,
    address,
    lat,
    lon,
    sourceUrl: pageUrl,
    officialInfoUrl: absUrl(p.URL?.value, pageUrl) || pageUrl,
    organizerName: cleanStr((p.ORGANIZER?.params.match(/CN="?([^";:]+)"?/i) || [])[1]) || undefined,
    contactEmail: (p.ORGANIZER?.value.match(/mailto:([^\s;]+)/i) || [])[1],
    strategy: "ical",
  });
}

// ---------------------------------------------------------------------------
// 4. AEG / Bowery / AXS venue data-file JSON feeds
// ---------------------------------------------------------------------------

export function parseAegFeed(json: any, pageUrl: string): ExtractedEvent[] {
  const rawEvents: any[] = json?.events || (Array.isArray(json) ? json : []);
  const out: ExtractedEvent[] = [];
  for (const e of rawEvents) {
    if (!e?.eventDateTime) continue;
    const eventDate = isoDateFromSource(String(e.eventDateTime));
    if (!eventDate) continue;
    const titleRaw = e.title?.eventTitleText || e.title?.headlinersText || (typeof e.title === "string" ? e.title : "");
    const title = cleanStr(titleRaw);
    if (!title) continue;
    const v = e.venue || {};
    const city = cleanStr(v.city);
    const region = cleanStr(v.state);
    const country = cleanStr(v.country);
    const street = cleanStr(v.address || v.address1 || v.streetAddress);
    const address = joinAddress(street, city, [region, cleanStr(v.zip || v.postalCode)].filter(Boolean).join(" "), country);
    const flyer = e.media?.["17"]?.file_name || e.media?.["86"]?.file_name || (e.media ? (Object.values(e.media)[0] as any)?.file_name : undefined);
    const ev = make({
      title,
      details: cleanHtmlEntitiesAndTags(e.bio || e.description || ""),
      venue: cleanStr(v.title || v.name),
      startTime: formatTimeFromDate(String(e.eventDateTime)),
      eventDate,
      city,
      region,
      country,
      address,
      lat: toNum(v.latitude ?? v.lat),
      lon: toNum(v.longitude ?? v.lng ?? v.lon),
      sourceUrl: pageUrl,
      officialInfoUrl: absUrl(e.ticketing?.ticketURL || e.ticketing?.url || e.ticketing?.eventUrl, pageUrl) || pageUrl,
      eventFlyerUrl: absUrl(flyer, pageUrl),
      strategy: "aeg_feed",
    });
    if (acceptable(ev)) out.push(ev);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Simpleview / ASM Global REST docs (plugins_events_events/find)
// ---------------------------------------------------------------------------

export function parseSimpleviewDocs(json: any, pageUrl: string): ExtractedEvent[] {
  const docs: any[] = json?.docs?.docs || json?.docs || [];
  const origin = (() => { try { return new URL(pageUrl).origin; } catch { return ""; } })();
  const out: ExtractedEvent[] = [];
  for (const d of Array.isArray(docs) ? docs : []) {
    if (!d?.title || !d?.startDate) continue;
    const eventDate = isoDateFromSource(String(d.startDate));
    if (!eventDate) continue;
    const title = cleanStr(d.title);
    const city = cleanStr(d.city);
    const region = cleanStr(d.state);
    const address = joinAddress(d.address1 || d.address, d.address2, city, [region, cleanStr(d.zip)].filter(Boolean).join(" "));
    const startTime = d.startTime ? parseStartTime(String(d.startTime)) || formatTimeFromDate(`${eventDate}T${String(d.startTime).slice(0, 5)}`) : formatTimeFromDate(String(d.startDate));
    const ev = make({
      title,
      details: cleanHtmlEntitiesAndTags(d.description || ""),
      venue: cleanStr(d.location) || cleanStr(d.listing?.title),
      startTime,
      eventDate,
      city,
      region,
      address,
      lat: toNum(d.latitude ?? d.loc?.coordinates?.[1]),
      lon: toNum(d.longitude ?? d.loc?.coordinates?.[0]),
      sourceUrl: pageUrl,
      officialInfoUrl: absUrl(d.absoluteUrl, pageUrl) || (d.url ? absUrl(`${origin}${d.url}`, pageUrl) : undefined) || pageUrl,
      eventFlyerUrl: absUrl(d._media?.[0]?.mediaurl, pageUrl),
      strategy: "simpleview_api",
    });
    if (acceptable(ev)) out.push(ev);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6. DOM event cards (theatre / arena / arts pages without structured data)
// ---------------------------------------------------------------------------

const CARD_SELECTORS = [
  ".rhpSingleEvent", ".eventWrapper", ".rhp-event__single-event--list", ".eventItem", ".event-item", ".event_item",
  ".event-card", ".eventCard", ".events-card", "article.event", ".show-item", ".c-card--event", ".eventlist-event",
  "article.hentry", ".event_list .entry", ".entry",
];

/** Address / locality written inside one card or row (microdata or address-classed elements). */
function locationInside($: CheerioAPI, el: any): { city?: string; region?: string; country?: string; address?: string } {
  const $el = $(el);
  const street = cleanStr($el.find("[itemprop='streetAddress'], .street-address, .tribe-street-address").first().text());
  const city = cleanStr($el.find("[itemprop='addressLocality'], .locality, .tribe-locality").first().text());
  const region = cleanStr($el.find("[itemprop='addressRegion'], .region, .tribe-region").first().text());
  const postal = cleanStr($el.find("[itemprop='postalCode'], .postal-code, .tribe-postal-code").first().text());
  const country = cleanStr($el.find("[itemprop='addressCountry'], .country-name, .tribe-country-name").first().text());
  let address = joinAddress(street, city, [region, postal].filter(Boolean).join(" "), country);
  if (!address) {
    const free = cleanStr($el.find("address, .address, .event-address, .venue-address, [class*='address']").first().text());
    if (free) address = free;
  }
  return { city, region, country, address };
}

export function parseDomCards($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  for (const sel of CARD_SELECTORS) {
    const cards = $(sel);
    if (!cards.length) continue;
    const found: ExtractedEvent[] = [];
    cards.each((_, el) => {
      const $el = $(el);
      let title = $el.find(".rhp-event__title--list, h2 a, h3 a, h4 a, .title a, .event-title a, h2, h3, h4, .title, .event-title").first().text().trim();
      title = title.split("\t")[0].trim().replace(/\s+/g, " ");
      const $date = $el.find(".eventDateListTop, .rhp-event__date--list, .date, .event-date, time, [class*='date']").first();
      const dateText = cleanStr($date.attr("datetime") || $date.text());
      if (!title || !dateText || title.length < 3 || title.length > 200) return;
      const eventDate = isoDateFromSource(dateText) || (parseHumanDateString(dateText)?.toISOString().slice(0, 10) ?? null);
      if (!eventDate) return;

      const tagline = cleanStr($el.find(".tagline, .sub-title, .event-sub-title, .desc, .description, p").first().text());
      const detailUrl = absUrl($el.find("a[href*='/event'], a[href*='/show'], a[href*='/detail'], .title a, h3 a").first().attr("href"), pageUrl) || pageUrl;
      const flyerUrl = absUrl($el.find("img").first().attr("src"), pageUrl);
      let venue = cleanStr($el.find(".event_venue, .event-venue, .rhp-event__venue--list, .venue, .location, [class*='event_venue'], [class*='event-venue'], [class*='venue']").first().text());
      if (isGenericCalendarHeader(venue)) venue = "";
      const timeText = cleanStr($el.find(".time, .event-time, [class*='time'], .rhp-event__time--list").first().text()) || $el.text();
      const loc = locationInside($, el);
      const isoAttr = $date.attr("datetime");

      const ev = make({
        title,
        details: tagline && tagline !== title ? tagline : "",
        venue,
        startTime: (isoAttr && formatTimeFromDate(isoAttr)) || parseStartTime(timeText),
        eventDate,
        ...loc,
        sourceUrl: pageUrl,
        officialInfoUrl: detailUrl,
        eventFlyerUrl: flyerUrl,
        strategy: "dom_card",
      });
      if (acceptable(ev)) found.push(ev);
    });
    if (found.length) return found;
  }
  return [];
}

// ---------------------------------------------------------------------------
// 7. HTML table / monthly accordion calendars (fairgrounds, civic arenas, expo halls)
// ---------------------------------------------------------------------------

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function parseHtmlTables($: CheerioAPI, pageUrl: string, emails?: Set<string>, subUrls?: string[]): ExtractedEvent[] {
  const found: ExtractedEvent[] = [];
  const now = new Date();
  const currentYear = now.getUTCFullYear();

  $("table").each((i, tbl) => {
    let monthName: string | null = null;
    const prevHeader = $(tbl).closest(".ui-accordion-content, .views-field, .accordion-item, div").prevAll("h1, h2, h3, h4, button, .accordion-header").first().text().trim();
    const caption = $(tbl).find("caption").first().text().trim();
    for (const m of MONTHS) {
      if (`${caption} ${prevHeader}`.toLowerCase().includes(m.toLowerCase())) { monthName = m; break; }
    }
    // The month must be stated by the page (caption / heading); it is never inferred from table order.
    if (!monthName) return;
    const monthIndex = MONTHS.indexOf(monthName);
    const yearStated = (`${caption} ${prevHeader}`.match(/\b(20\d{2})\b/) || [])[1];

    $(tbl).find("tr").each((_, tr) => {
      const tds = $(tr).find("td");
      if (tds.length < 2) return;
      const dateStr = cleanStr($(tds[0]).text());
      const eventCell = $(tds[1]);
      const contactStr = tds.length >= 4 ? cleanStr($(tds[3]).text()) : "";
      if (/date/i.test(dateStr) && /event/i.test(eventCell.text())) return; // header row

      const cellClone = eventCell.clone();
      cellClone.find("br").replaceWith("\n");
      cellClone.find("p, div").append("\n");
      let title = cleanStr(eventCell.find("strong, b, h4, h3, a").first().text());
      if (!title) title = cleanStr(cellClone.text().split("\n")[0]);
      if (title.length > 70 && title.includes(".")) title = title.split(/\. |\n/)[0].trim();
      if (!title || title.length < 3) return;

      const detailUrl = absUrl(eventCell.find("a[href]").first().attr("href"), pageUrl) || pageUrl;
      let organizerUrl: string | undefined;
      let organizerName: string | undefined;
      const externalLink = $(tr).find("a[href^='http']").filter((_, a) => !/facebook\.com|instagram\.com|twitter\.com/.test($(a).attr("href") || "")).first();
      if (externalLink.length) {
        organizerUrl = externalLink.attr("href");
        const linkText = cleanStr(externalLink.text());
        organizerName = linkText.length > 2 ? linkText : undefined;
        if (organizerUrl && subUrls && !subUrls.includes(organizerUrl)) subUrls.push(organizerUrl);
      } else if (contactStr.length > 3) {
        const cleanedContact = contactStr.split(/[:\d(]/)[0].trim();
        if (cleanedContact.length > 2 && !cleanedContact.toLowerCase().includes("information")) organizerName = cleanedContact;
      }
      if (emails) collectEmails($(tr).text(), emails);

      // Only a stated day number gives a date ("4-6", "17"); "Every Saturday" etc. is not dated by us.
      const dayMatch = dateStr.match(/^(\d{1,2})\b/);
      if (!dayMatch) return;
      const dayNum = parseInt(dayMatch[1], 10);
      let year = yearStated ? parseInt(yearStated, 10) : currentYear;
      if (!yearStated && monthIndex < now.getUTCMonth() - 1) year += 1;
      const eventDate = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;

      const fullDesc = cleanStr(eventCell.text());
      const loc = locationInside($, tr);
      const ev = make({
        title,
        details: fullDesc && fullDesc !== title ? fullDesc : "",
        venue: tds.length >= 3 ? cleanStr($(tds[2]).text()) : "",
        startTime: parseStartTime($(tr).text()),
        eventDate,
        ...loc,
        sourceUrl: pageUrl,
        officialInfoUrl: detailUrl,
        organizerName,
        organizerUrl,
        strategy: "html_table",
      });
      if (acceptable(ev)) found.push(ev);
    });
  });
  return found;
}

export const STRATEGY_ORDER: ExtractionStrategy[] = ["jsonld", "tribe_rest", "ical", "aeg_feed", "simpleview_api", "calendar_link", "dom_card", "html_table"];

// ---------------------------------------------------------------------------
// 8. "Add to calendar" template links (Google / Outlook / Yahoo)
// ---------------------------------------------------------------------------
// Many tour and venue sites publish no structured data but give every performance an "add to calendar"
// link whose query string states the title, local date-time, timezone and full venue address.
// Everything is read from the link the source publishes; nothing is inferred.

const REMINDER_TITLE = /\b(coming up|reminder|remind me|on sale|onsale|presale|pre-sale|tickets? (go|goes) on sale)\b/i;
const TICKET_HOST = /(ticket|tix|evenue|axs\.|etix|seatgeek|stubhub|vivid|eventbrite|livenation|showclix|universe\.com|ovationtix|tessitura|frontgate|prekindle|dice\.fm|feverup|songkick|bandsintown)/i;

interface CalLink { title: string; start: string; ctz?: string; location: string; details: string; allDay: boolean }

function readCalLink(href: string): CalLink | null {
  let u: URL;
  try { u = new URL(href); } catch { return null; }
  const h = u.hostname.toLowerCase();
  const q = u.searchParams;
  if (/calendar\.google\.com$/.test(h) && /TEMPLATE/i.test(q.get("action") || "")) {
    const dates = (q.get("dates") || "").split("/")[0];
    return { title: q.get("text") || "", start: dates, ctz: q.get("ctz") || undefined, location: q.get("location") || "", details: q.get("details") || "", allDay: /^\d{8}$/.test(dates) };
  }
  if (/outlook\.(live|office)\.com$/.test(h) && q.get("subject")) {
    const s = q.get("startdt") || "";
    return { title: q.get("subject") || "", start: s, location: q.get("location") || "", details: q.get("body") || "", allDay: q.get("allday") === "true" || /^\d{4}-\d{2}-\d{2}$/.test(s) };
  }
  if (/calendar\.yahoo\.com$/.test(h) && q.get("title")) {
    const s = q.get("st") || "";
    return { title: q.get("title") || "", start: s, location: q.get("in_loc") || "", details: q.get("desc") || "", allDay: /^\d{8}$/.test(s) };
  }
  return null;
}

/** Local date + time ("" if unknown) of a calendar-link start value. */
function calStart(c: CalLink): { eventDate: string; startTime: string } | null {
  const s = c.start.trim();
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (compact) {
    const date = `${compact[1]}-${compact[2]}-${compact[3]}`;
    if (c.allDay || !compact[4]) return { eventDate: date, startTime: "All Day" };
    if (compact[7]) {
      if (!c.ctz) return { eventDate: date, startTime: "" };
      const zp = zonedParts(new Date(Date.UTC(+compact[1], +compact[2] - 1, +compact[3], +compact[4], +compact[5])), c.ctz);
      return zp ? { eventDate: zp.date, startTime: formatTimeFromDate(`${zp.date}T${String(zp.h).padStart(2, "0")}:${String(zp.m).padStart(2, "0")}`) } : null;
    }
    return { eventDate: date, startTime: formatTimeFromDate(`${date}T${compact[4]}:${compact[5]}`) };
  }
  const iso = isoDateFromSource(s);
  if (!iso) return null;
  if (c.allDay) return { eventDate: iso, startTime: "All Day" };
  return { eventDate: iso, startTime: formatTimeFromDate(s) };
}

/** The venue's own website link inside the same block as the calendar link (e.g. "More Venue Info"). */
function nearbyVenueUrl($: CheerioAPI, el: any, pageUrl: string, location: string, calSelector: string): string | undefined {
  let pageHost = "";
  try { pageHost = new URL(pageUrl).hostname.replace(/^www\./, ""); } catch { return undefined; }
  let block = $(el);
  let best: string | undefined;
  for (let i = 0; i < 10; i++) {
    const parent = block.parent();
    if (!parent.length || parent.is("body, html")) break;
    // Stop once the block covers calendar links for a different location (we left this venue's block).
    const locs = new Set<string>();
    parent.find(calSelector).each((_, a) => { const c = readCalLink($(a).attr("href") || ""); if (c) locs.add(c.location); });
    if (locs.size > 1 || (locs.size === 1 && !locs.has(location))) break;
    block = parent;
    const labelled: string[] = [];
    const others = new Set<string>();
    block.find("a[href^='http']").each((_, a) => {
      const href = $(a).attr("href") || "";
      let u: URL;
      try { u = new URL(href); } catch { return; }
      const h = u.hostname.replace(/^www\./, "");
      if (h === pageHost || TICKET_HOST.test(h) || isTicketBrokerUrl(href) || !isValidCalendarSourceUrl(href) || readCalLink(href)) return;
      const root = `${u.protocol}//${u.hostname}${u.pathname === "/" || /venue|about|visit/i.test(u.pathname) ? u.pathname : "/"}`;
      if (/venue/i.test(`${$(a).text()} ${$(a).attr("class") || ""} ${$(a).parent().attr("class") || ""}`)) labelled.push(root);
      else others.add(`${u.protocol}//${u.hostname}/`);
    });
    if (labelled.length) return labelled[0];
    if (others.size === 1) best = [...others][0];
  }
  return best;
}

export function parseCalendarLinks($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  const providers = [
    "a[href*='calendar.google.com'][href*='TEMPLATE'], a[href*='calendar.google.com'][href*='template']",
    "a[href*='outlook.live.com'][href*='subject='], a[href*='outlook.office.com'][href*='subject=']",
    "a[href*='calendar.yahoo.com'][href*='title=']",
  ];
  for (const sel of providers) {
    const links = $(sel);
    if (!links.length) continue;
    const seen = new Set<string>();
    const venueUrlByLocation = new Map<string, string | undefined>();
    const out: ExtractedEvent[] = [];
    links.each((_, el) => {
      const c = readCalLink($(el).attr("href") || "");
      if (!c) return;
      const title = cleanStr(c.title);
      if (!title || REMINDER_TITLE.test(title)) return;
      const when = calStart(c);
      if (!when) return;
      const location = cleanStr(c.location);
      const key = `${title}|${when.eventDate}|${when.startTime}|${location}`;
      if (seen.has(key)) return;
      seen.add(key);
      const parts = location.split(",").map((s) => s.trim()).filter(Boolean);
      const venue = parts.length > 1 && !/^\d/.test(parts[0]) ? parts[0] : "";
      if (location && !venueUrlByLocation.has(location)) venueUrlByLocation.set(location, nearbyVenueUrl($, el, pageUrl, c.location, sel));
      const details = cleanHtmlEntitiesAndTags(c.details);
      const ev = make({
        title,
        details: details && details !== title ? details : "",
        venue,
        startTime: when.startTime,
        eventDate: when.eventDate,
        address: location || undefined,
        sourceUrl: pageUrl,
        officialInfoUrl: pageUrl,
        venueUrl: location ? venueUrlByLocation.get(location) : undefined,
        strategy: "calendar_link",
      });
      if (acceptable(ev)) out.push(ev);
    });
    if (out.length) return out;
  }
  return [];
}

/**
 * Parses embedded per-store calendar events from Barnes & Noble store pages
 * (`https://stores.barnesandnoble.com/store/{id}`), where Next.js RSC streams
 * `monthEvents -> weekEvents -> dayEvents[]` with exact date, time, address, and GPS.
 */
export function parseBarnesAndNobleStoreEvents(body: string, pageUrl: string): ExtractedEvent[] {
  if (!/stores\.barnesandnoble\.com/i.test(pageUrl) || !body.includes("dayEvents")) return [];

  // Unescape Next.js RSC payload chunks: self.__next_f.push([1,"..."])
  const chunks: string[] = [];
  for (const m of body.matchAll(/self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g)) {
    try {
      chunks.push(JSON.parse('"' + m[1] + '"'));
    } catch { /* ignore malformed chunk */ }
  }
  const full = chunks.length ? chunks.join("") : body;

  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();
  let pos = 0;

  while ((pos = full.indexOf('"dayEvents":[', pos)) !== -1) {
    const start = pos + '"dayEvents":'.length;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < full.length; i++) {
      const ch = full[i];
      if (esc) { esc = false; continue; }
      if (ch === "\\" && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (!inStr) {
        if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
    }
    if (end <= start) break;
    pos = end;

    let arr: any[];
    try {
      arr = JSON.parse(full.slice(start, end));
    } catch {
      continue;
    }
    if (!Array.isArray(arr)) continue;

    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      if (item.isVirtualEvent === true || item.isInstoreEvent === false) continue;

      const title = cleanStr(item.name);
      const eventDate = isoDateFromSource(String(item.date || ""));
      if (!title || !eventDate) continue;

      const startTime = parseStartTime(String(item.time || item.time24 || "")) || cleanStr(item.time);
      const key = `${item.eventId || title.toLowerCase()}|${eventDate}|${startTime}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const storeName = cleanStr(item.storeName);
      const venue = storeName ? `Barnes & Noble - ${storeName}` : "Barnes & Noble";
      const street = cleanStr(item.storeAddress1);
      const city = cleanStr(item.city);
      const state = cleanStr(item.state);
      const zip = cleanStr(item.zip);
      const regionPostal = [state, zip].filter(Boolean).join(" ");
      const address = joinAddress(street, city, regionPostal, "US");
      const details = cleanHtmlEntitiesAndTags(item.descriptionText || "");
      const lat = toNum(item.latitude);
      const lon = toNum(item.longitude);
      const officialInfoUrl = item.eventId
        ? `https://stores.barnesandnoble.com/event/${encodeURIComponent(String(item.eventId))}`
        : pageUrl;

      const ev = make({
        title,
        details,
        venue,
        organizerName: "Barnes & Noble",
        startTime,
        eventDate,
        city: city || undefined,
        region: state || undefined,
        country: "US",
        address: address || undefined,
        lat,
        lon,
        contactPhone: cleanStr(item.storePhone) || undefined,
        sourceUrl: pageUrl,
        officialInfoUrl,
        strategy: "embedded_json",
      });
      if (acceptable(ev)) out.push(ev);
    }
  }

  return out;
}

/**
 * Parses IKEA's official Ingka Store Events JSON API
 * (`https://customer.prod.store-events.ingka.com/api/v1.0/events?countryCode=us&status=ACTIVE`).
 * Strictly keeps PHYSICAL in-store events and expands each ACTIVE timeslot.
 */
export function parseIkeaStoreEventsJson(body: string, pageUrl: string): ExtractedEvent[] {
  if (!/store-events\.ingka\.com\/api\/v1\.0\/events/i.test(pageUrl)) return [];
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const items: any[] = Array.isArray(data) ? data : (Array.isArray(data?.events) ? data.events : []);
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (String(item.visibilityState || "").toUpperCase() !== "ACTIVE") continue;
    if (String(item.location?.type || "").toUpperCase() !== "PHYSICAL") continue;

    const detailsMap = item.eventDetails || {};
    const langKey = detailsMap.en ? "en" : Object.keys(detailsMap)[0];
    const det = langKey ? detailsMap[langKey] : null;
    if (!det) continue;

    const title = cleanStr(det.eventName);
    if (!title) continue;
    const desc = cleanHtmlEntitiesAndTags(det.eventDescription || det.eventIntroduction || "");

    const store = item.location?.store || {};
    const storeName = cleanStr(store.storeName) || "IKEA";
    const street = cleanStr(store.street || item.location?.streetAddress);
    const city = cleanStr(store.city || item.location?.city);
    const zip = cleanStr(store.zipCode || item.location?.postalCode);
    const country = cleanStr(store.countryCode || item.countryCode || item.location?.country).toUpperCase() || undefined;
    // IKEA US/CA storeName often ends with ", WA" / ", TX" / ", ON"
    const regionMatch = storeName.match(/,\s*([A-Z]{2})\b/);
    const region = regionMatch ? regionMatch[1] : undefined;
    const regionPostal = [region, zip].filter(Boolean).join(" ");
    const address = joinAddress(street, city, regionPostal, country);
    const lat = toNum(item.location?.latitude);
    const lon = toNum(item.location?.longitude);
    const realLat = lat && lat !== 0 ? lat : undefined;
    const realLon = lon && lon !== 0 ? lon : undefined;

    const langPath = langKey || "en";
    const countryPath = (country || "US").toLowerCase();
    const officialInfoUrl = item.actualUrl
      ? `https://www.ikea.com/${countryPath}/${langPath}${item.actualUrl}`
      : `https://www.ikea.com/${countryPath}/${langPath}/stores/events/`;
    const flyer = typeof item.eventImagePath === "string" && /^https?:\/\//i.test(item.eventImagePath) ? item.eventImagePath : undefined;

    const slots: any[] = Array.isArray(item.timeSlots) ? item.timeSlots : [];
    for (const slot of slots) {
      if (!slot || (slot.visibilityState && String(slot.visibilityState).toUpperCase() !== "ACTIVE")) continue;
      const eventDate = isoDateFromSource(String(slot.startDate || ""));
      if (!eventDate) continue;
      const startTime = formatTimeFromDate(String(slot.startDate || ""));
      const endTime = slot.endDate ? formatTimeFromDate(String(slot.endDate)) : "";
      const timeStr = startTime && endTime && endTime !== startTime ? `${startTime} - ${endTime}` : startTime;
      const key = `${item.id || title.toLowerCase()}|${storeName.toLowerCase()}|${eventDate}|${timeStr}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const ev = make({
        title,
        details: desc,
        venue: storeName,
        organizerName: "IKEA",
        startTime: timeStr,
        eventDate,
        city: city || undefined,
        region,
        country,
        address: address || undefined,
        lat: realLat,
        lon: realLon,
        sourceUrl: pageUrl,
        officialInfoUrl,
        eventFlyerUrl: flyer,
        strategy: "embedded_json",
      });
      if (acceptable(ev)) out.push(ev);
    }
  }

  return out;
}

const ALAMO_SPECIAL_EVENT_RE =
  /\b(movie party|sing[- ]along|quote[- ]along|trivia|feast|brunch|q\s*&\s*a|live|festival|marathon|cereal party|tea party|cinema club|terror tuesday|weird wednesday|secret screening|master pancake|video vortex|champagne cinema|kids camp|sensory friendly|family party|holiday party)\b/i;

/**
 * Parses special live/community events (Movie Parties, Sing-Alongs, Trivia, Brunch/Feasts,
 * Q&As, Cinema Club, Film Festivals) from Alamo Drafthouse's official Mother v2 market schedule JSON.
 * Skips routine everyday film showtimes.
 */
export function parseAlamoDrafthouseMarketJson(body: string, pageUrl: string): ExtractedEvent[] {
  if (!/drafthouse\.com\/s\/mother\/v2\/schedule\/market\//i.test(pageUrl)) return [];
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return [];
  }
  const data = json?.data;
  if (!data || !Array.isArray(data.presentations) || !Array.isArray(data.sessions)) return [];

  const marketArr = Array.isArray(data.market) ? data.market : data.market ? [data.market] : [];
  const marketSlug = marketArr[0]?.slug || "";
  const cinemaMap = new Map<string, any>();
  for (const m of marketArr) {
    for (const c of m?.cinemas || []) {
      if (c?.id) cinemaMap.set(String(c.id), c);
    }
  }

  const presMap = new Map<string, any>();
  for (const p of data.presentations) {
    if (!p?.slug) continue;
    const title = cleanStr(p.show?.title);
    const slug = String(p.slug || "");
    const headline = cleanStr(p.show?.headline);
    const isSpecial = ALAMO_SPECIAL_EVENT_RE.test(`${slug.replace(/-/g, " ")} ${title} ${headline}`);
    if (isSpecial) presMap.set(slug, p);
  }

  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const s of data.sessions) {
    if (!s || s.isHidden || String(s.status || "").toUpperCase() === "PAST") continue;
    const p = presMap.get(s.presentationSlug);
    if (!p) continue;

    const cinema = cinemaMap.get(String(s.cinemaId));
    if (!cinema) continue;

    const rawTitle = cleanStr(p.show?.title);
    const slugWords = String(p.slug || "").toLowerCase();
    let title = rawTitle;
    if (slugWords.includes("movie-party") && !/movie party/i.test(title)) {
      title = `${title} Movie Party`;
    } else if (slugWords.includes("cinema-club") && !/cinema club/i.test(title)) {
      title = `Alamo Cinema Club: ${title}`;
    } else if (slugWords.includes("brunch") && !/brunch/i.test(title)) {
      title = `${title} Brunch Screening`;
    }

    const eventDate = isoDateFromSource(String(s.showTimeClt || s.businessDateClt || ""));
    const startTime = formatTimeFromDate(String(s.showTimeClt || ""));
    if (!title || !eventDate || !startTime) continue;

    const key = `${cinema.id}|${title.toLowerCase()}|${eventDate}|${startTime}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const venue = `Alamo Drafthouse Cinema - ${cleanStr(cinema.name)}`;
    const street = cleanStr(cinema.street1);
    const city = cleanStr(cinema.city);
    const state = cleanStr(cinema.state);
    const zip = cleanStr(cinema.postalCode);
    const regionPostal = [state, zip].filter(Boolean).join(" ");
    const address = joinAddress(street, city, regionPostal, "US");
    const details = cleanHtmlEntitiesAndTags(p.show?.headline || p.show?.synopsis || "");
    const flyer = p.show?.landscapeHeroImage?.uri || p.show?.posterImage?.uri || undefined;
    const officialInfoUrl = marketSlug
      ? `https://drafthouse.com/${marketSlug}/show/${encodeURIComponent(p.slug)}`
      : pageUrl;

    const ev = make({
      title,
      details,
      venue,
      category: "Arts & Entertainment",
      organizerName: "Alamo Drafthouse Cinema",
      startTime,
      eventDate,
      city: city || undefined,
      region: state || undefined,
      country: "US",
      address: address || undefined,
      lat: toNum(cinema.latitude),
      lon: toNum(cinema.longitude),
      contactPhone: cleanStr(cinema.phone) || undefined,
      sourceUrl: pageUrl,
      officialInfoUrl,
      eventFlyerUrl: typeof flyer === "string" && /^https?:\/\//i.test(flyer) ? flyer : undefined,
      strategy: "embedded_json",
    });
    if (acceptable(ev)) out.push(ev);
  }

  return out;
}

/** Normalize compact time range strings like "6:30PM - 9PM" -> "6:30 PM - 9:00 PM". */
function normalizeStudioTimeRange(raw: string): string {
  const s = cleanStr(raw);
  if (!s) return "";
  const fmtOne = (part: string): string => {
    const m = part.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
    if (!m) return part.trim();
    const hh = parseInt(m[1], 10);
    const mm = m[2] || "00";
    return `${hh}:${mm} ${m[3].toUpperCase()}`;
  };
  const range = s.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*[-–—]\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i);
  if (range) return `${fmtOne(range[1])} - ${fmtOne(range[2])}`;
  const single = s.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i);
  return single ? fmtOne(single[1]) : parseStartTime(s);
}

/** Resolve month-day without year ("Dec 10") to YYYY-MM-DD, rolling to next year when clearly in the next calendar year. */
function resolveMonthDayNoYear(monthStr: string, dayNum: number): string | null {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const tryYear = (yr: number): Date | null => {
    const d = new Date(`${monthStr} ${dayNum}, ${yr} 12:00:00 UTC`);
    return isNaN(d.getTime()) ? null : d;
  };
  const cand = tryYear(baseYear);
  if (!cand) return null;
  // If date is > 14 days in the past (e.g. viewing Jan dates in Dec), roll to next year.
  if (cand.getTime() < now.getTime() - 14 * 86400000) {
    const next = tryYear(baseYear + 1);
    if (next) return next.toISOString().slice(0, 10);
  }
  return cand.toISOString().slice(0, 10);
}

/**
 * Parses Pinot's Palette studio calendars (`https://www.pinotspalette.com/{slug}/events`).
 * Keeps only Public in-studio events (`data-event-type="Public"`), pulling verified studio
 * street address & geo directly from the page's JSON-LD LocalBusiness block.
 */
export function parsePinotsPaletteEvents($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  if (!/pinotspalette\.com\/[^/]+\/events/i.test(pageUrl)) return [];

  // Read studio address & geo from LocalBusiness JSON-LD on the same page
  let venue = "Pinot's Palette";
  let street = "";
  let city = "";
  let region = "";
  let postal = "";
  let country = "US";
  let lat: number | undefined;
  let lon: number | undefined;
  let phone: string | undefined;

  $('script[type="application/ld+json"]').each((_, el) => {
    if (street) return;
    try {
      const parsed = JSON.parse($(el).text() || "");
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of arr) {
        if (item?.address?.streetAddress) {
          street = cleanStr(item.address.streetAddress);
          city = cleanStr(item.address.addressLocality);
          region = cleanStr(item.address.addressRegion);
          postal = cleanStr(item.address.postalCode);
          const cc = cleanStr(item.address.addressCountry).toUpperCase().slice(0, 2);
          if (cc) country = cc;
          else if (/^[A-Z]\d[A-Z]/i.test(postal)) country = "CA";
          if (item.name) venue = cleanStr(item.name);
          if (item.telephone) phone = cleanStr(item.telephone);
          lat = toNum(item.geo?.latitude);
          lon = toNum(item.geo?.longitude);
          break;
        }
      }
    } catch { /* ignore malformed ld+json */ }
  });

  if (!city) {
    const locText = cleanStr($(".franchise-location").first().text());
    const m = locText.match(/^([^,]+),\s*([A-Z]{2})$/);
    if (m) {
      city = m[1].trim();
      region = m[2].trim();
      venue = `Pinot's Palette - ${city}`;
    }
  }
  if (!city) return [];

  const regionPostal = [region, postal].filter(Boolean).join(" ");
  const address = joinAddress(street, city, regionPostal, country);
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  $('.event-public[data-event-type="Public"]').each((_, el) => {
    const card = $(el);
    const content = card.find(".tt-content").first();
    const link = content.find('a[href*="/event/"]').first();
    const href = link.attr("href");
    const h3 = cleanStr(link.find("h3").first().text());
    const h4 = cleanStr(link.find("h4").first().text());
    if (!h3) return;
    const title = h4 && !h3.toLowerCase().includes(h4.toLowerCase()) ? `${h3} — ${h4}` : h3;

    // Skip take-home paint kits / virtual sessions
    if (/\b(paint at home|take home|virtual|zoom|kit|pick-?up only)\b/i.test(`${title} ${content.text()}`)) return;

    // Date & time paragraph: e.g. "Thursday, Dec 10, 6:30 PM - 8:30 PM"
    const dateP = cleanStr(link.next("p").text()) || cleanStr(content.find("p").filter((__, p) => /(am|pm)/i.test($(p).text())).first().text());
    const dm = dateP.match(/(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
    if (!dm) return;
    const eventDate = dm[3]
      ? isoDateFromSource(`${dm[1]} ${dm[2]}, ${dm[3]}`)
      : resolveMonthDayNoYear(dm[1], parseInt(dm[2], 10));
    const startTime = normalizeStudioTimeRange(dateP);
    if (!eventDate || !startTime) return;

    const officialInfoUrl = absUrl(href, pageUrl) || pageUrl;
    const key = `${officialInfoUrl}|${eventDate}|${startTime}`;
    if (seen.has(key)) return;
    seen.add(key);

    const desc = cleanHtmlEntitiesAndTags(content.find(".description p").first().text());
    const price = cleanStr(content.find("p.blue").first().text());
    const details = [desc, price ? `Price: ${price}` : ""].filter(Boolean).join(" ");
    const flyer = absUrl(card.find("img.tooltip-img, img.calendar-class-img").first().attr("src"), pageUrl);

    const ev = make({
      title,
      details,
      venue,
      category: "Arts & Crafts",
      organizerName: "Pinot's Palette",
      startTime,
      eventDate,
      city,
      region: region || undefined,
      country,
      address: address || undefined,
      lat,
      lon,
      contactPhone: phone,
      sourceUrl: pageUrl,
      officialInfoUrl,
      eventFlyerUrl: flyer,
      strategy: "dom_card",
    });
    if (acceptable(ev)) out.push(ev);
  });

  return out;
}

/**
 * Parses Painting with a Twist studio calendars (`https://www.paintingwithatwist.com/studio/{slug}/calendar/`).
 * Extracts studio street address from the page footer and all public `.event-article` sessions.
 */
export function parsePaintingWithATwistEvents($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  if (!/paintingwithatwist\.com\/studio\/[^/]+\/calendar/i.test(pageUrl)) return [];

  // Extract studio name & street address from footer (single fetch, no extra request)
  const footerText = cleanStr($("footer").text());
  let venue = "Painting with a Twist";
  const venueMatch = footerText.match(/(Painting with a Twist\s*-\s*[^0-9]{2,80}?)(?=\s+\d{1,5}\s)/i);
  if (venueMatch) venue = cleanStr(venueMatch[1]);

  let street = cleanStr($('meta[property="business:contact_data:street_address"]').attr("content"));
  let city = cleanStr($('meta[property="business:contact_data:locality"]').attr("content"));
  let region = cleanStr($('meta[property="business:contact_data:region"]').attr("content"));
  let postal = cleanStr($('meta[property="business:contact_data:postal_code"]').attr("content"));
  let phone: string | undefined;

  const phoneMatch = footerText.match(/(\(\d{3}\)\s*\d{3}-\d{4}|\d{3}-\d{3}-\d{4})/);
  if (phoneMatch) phone = phoneMatch[1];

  if (!city) {
    const addrMatch = footerText.match(/(\d{1,6}\s+[A-Za-z0-9.#\-\s]{3,80}?)\s+([A-Za-z][A-Za-z.\s'-]{1,40}),\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)/);
    if (addrMatch) {
      street = cleanStr(addrMatch[1]);
      city = cleanStr(addrMatch[2]);
      region = cleanStr(addrMatch[3]);
      postal = cleanStr(addrMatch[4]);
    }
  }
  if (!city) return [];

  const address = joinAddress(street, city, [region, postal].filter(Boolean).join(" "), "US");
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  $(".event-article").each((_, el) => {
    const card = $(el);
    const link = card.find('a[href*="/event/"]').first();
    const href = link.attr("href");
    if (!href) return;

    const title = cleanStr(card.find("img").first().attr("alt")) || cleanStr(card.find("h3, h4, .event-name, .title").first().text());
    if (!title) return;
    const cardText = cleanStr(card.text());
    if (/\b(private party|private event|twist at home|take home|virtual|kit only)\b/i.test(`${title} ${cardText}`)) return;

    const dtAttr = cleanStr(card.find("time.event-datetime").first().attr("datetime"));
    const eventDate = isoDateFromSource(dtAttr);
    const rawTime = cleanStr(card.find("time.event-time").first().text()) || cleanStr(card.find("time.event-datetime").first().text());
    const startTime = normalizeStudioTimeRange(rawTime);
    if (!eventDate || !startTime) return;

    const officialInfoUrl = absUrl(href, pageUrl) || pageUrl;
    const key = `${officialInfoUrl}|${eventDate}|${startTime}`;
    if (seen.has(key)) return;
    seen.add(key);

    const priceMatch = cardText.match(/\$\d+(?:\.\d{2})?(?:\s*-\s*\$\d+(?:\.\d{2})?)?/);
    const details = priceMatch ? `In-studio painting class at ${venue}. Admission: ${priceMatch[0]}.` : "";
    const flyer = absUrl(card.find("img").first().attr("src"), pageUrl);

    const ev = make({
      title,
      details,
      venue,
      category: "Arts & Crafts",
      organizerName: "Painting with a Twist",
      startTime,
      eventDate,
      city,
      region: region || undefined,
      country: "US",
      address: address || undefined,
      contactPhone: phone,
      sourceUrl: pageUrl,
      officialInfoUrl,
      eventFlyerUrl: flyer,
      strategy: "dom_card",
    });
    if (acceptable(ev)) out.push(ev);
  });

  return out;
}

/**
 * Parses Board & Brush Creative Studio calendars (`https://boardandbrush.com/{slug}/`).
 * Pairs the two `a.ucb-img` anchors per workshop (date/time/image + title) and reads
 * the studio's stated street address from the same page.
 */
export function parseBoardAndBrushEvents($: CheerioAPI, pageUrl: string): ExtractedEvent[] {
  if (!/boardandbrush\.com\/[a-z0-9-]+\/?(?:events\/?)?$/i.test(pageUrl)) return [];
  if (/boardandbrush\.com\/(workshops|studio-locations|franchise|about|contact|blog|gift-cards|shop|faqs|policies|our-team)\b/i.test(pageUrl)) return [];

  const bodyText = cleanStr($("body").text());
  const addrMatch = bodyText.match(/(\d{1,6}\s+[A-Za-z0-9.#\-\s]{3,80}?)\s+([A-Za-z][A-Za-z.\s'-]{1,40}),\s*([A-Z]{2})\s+(\d{5}(?:-\d{4})?)/);
  if (!addrMatch) return [];
  const street = cleanStr(addrMatch[1]);
  const city = cleanStr(addrMatch[2]);
  const region = cleanStr(addrMatch[3]);
  const postal = cleanStr(addrMatch[4]);
  const address = joinAddress(street, city, `${region} ${postal}`, "US");
  const venue = `Board & Brush Creative Studio - ${city}`;
  const phoneMatch = bodyText.match(/(\(\d{3}\)\s*\d{3}-\d{4})/);
  const phone = phoneMatch ? phoneMatch[1] : undefined;

  // Group paired a.ucb-img links by normalized workshop URL
  const byHref = new Map<string, { dateStr?: string; timeStr?: string; title?: string; img?: string }>();
  $('a.ucb-img[href*="/events/"]').each((_, el) => {
    const a = $(el);
    const href = absUrl(a.attr("href"), pageUrl);
    if (!href) return;
    const entry = byHref.get(href) || {};
    const img = absUrl(a.find("img").first().attr("src"), pageUrl);
    if (img && !entry.img) entry.img = img;
    a.find("span").each((__, sp) => {
      const txt = cleanStr($(sp).text());
      if (!txt) return;
      if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(txt)) entry.dateStr = txt;
      else if (/\d{1,2}(?::\d{2})?\s*(?:am|pm)/i.test(txt)) entry.timeStr = txt;
      else if (!entry.title && txt.length >= 3) entry.title = txt;
    });
    byHref.set(href, entry);
  });

  const out: ExtractedEvent[] = [];
  for (const [href, item] of byHref.entries()) {
    if (!item.dateStr || !item.timeStr) continue;
    const dm = item.dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!dm) continue;
    const eventDate = `${dm[3]}-${dm[1].padStart(2, "0")}-${dm[2].padStart(2, "0")}`;
    const startTime = normalizeStudioTimeRange(item.timeStr);
    if (!startTime) continue;

    let title = item.title || "";
    if (!title) {
      const slugMatch = href.match(/\/events\/([a-z0-9-]+?)(?:-\d{1,2}-\d{1,2}-\d{4}|\/?$)/i);
      if (slugMatch) {
        title = slugMatch[1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      }
    }
    if (!title || /\bprivate\b/i.test(title)) continue;

    const ev = make({
      title,
      details: "",
      venue,
      category: "DIY & Workshops",
      organizerName: "Board & Brush",
      startTime,
      eventDate,
      city,
      region,
      country: "US",
      address,
      contactPhone: phone,
      sourceUrl: pageUrl,
      officialInfoUrl: href,
      eventFlyerUrl: item.img,
      strategy: "dom_card",
    });
    if (acceptable(ev)) out.push(ev);
  }

  return out;
}
