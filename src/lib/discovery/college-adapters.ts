// src/lib/discovery/college-adapters.ts
//
// Reusable, $0 plain-HTTP adapters for college & university sports, drama/arts, concerts, and lectures:
//   1. SIDEARM Sports (`sidearm_athletics`)
//      - Powers ~80-85% of NCAA D1, D2, D3, NAIA, and NJCAA athletic websites (~1,600+ colleges).
//      - Fetches `/services/responsive-calendar.ashx?type=month&sport=0&location=all` across 12 months
//        (with `/calendar.ashx/calendar.ics` fallback).
//      - Reads the college's own stated campus ZIP/street address from homepage / `/facilities` / `/staff-directory`
//        so home games in ambiguous-name college towns (e.g. Hickory NC 28601, Chapel Hill NC 27514) resolve cleanly.
//      - Keeps Home (`H`) AND Neutral/Tournament (`N`) competitions; drops Away (`A`) games while still spawning
//        every `opponent.website` into the living spider lifecycle.
//   2. PrestoSports (`presto_athletics`)
//      - Covers open PrestoSports college athletic websites (composite `/composite` / `.ics` / sport schedules).
//   3. Localist / Concept3D (`localist_calendar`)
//      - University master campus calendars (`/api/2/events`) — drama, musicals, concerts, dance, lectures, homecoming.
//   4. LiveWhale (`livewhale_calendar`)
//      - University master campus calendars (`/live/json/events/.../response_fields/location,image,summary,description,event_types,group_title`).
//   5. Trumba (`trumba_calendar`)
//      - University master campus calendars (`trumba.com/calendars/{webName}.json`) with embedded campus lat/lon.
//
// Rules enforced strictly:
//   - $0 plain HTTP only (no AI, no Google Grounding, no headless browser, no WAF/login bypass).
//   - Current & future events only (eventDate >= today).
//   - In-person only.
//   - True information only: never fabricates times, dates, venues, or locations.

import * as cheerio from "cheerio";
import type { ExtractedEvent } from "@/lib/events/crawl/types";
import {
  categorizeEvent,
  cleanHtmlEntitiesAndTags,
  cleanStr,
  formatTimeFromDate,
  isAwayGameTitle,
  isClearlyPast,
  isInternalTeamActivity,
  isNonEventTitle,
  isOnlineOrVirtualEvent,
  isoDateFromSource,
  joinAddress,
  parseHumanDateString,
  parseStartTime,
  toNum,
} from "@/lib/events/crawl/helpers";
import { parseICalEvents } from "@/lib/events/crawl/parsers";
import type { AdapterResult, SpawnCandidate } from "./adapters";

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

const NON_SPAWN_HOST =
  /(facebook|instagram|twitter|x\.com|youtube|tiktok|linkedin|ncaa\.com|naia\.org|njcaa\.org|sidearmsports\.com|prestosports\.com|ticketmaster|eventbrite|stubhub|seatgeek|vividseats|flocollege|espn\.com|hudl\.com|youtube\.com|vimeo\.com)/i;

/** Campus administrative/advisory titles that are not public community/spectator events. */
export const CAMPUS_ADMIN_NOISE_RE =
  /\b(construction advisory|road closure|parking advisory|maintenance window|utility outage|it maintenance|system maintenance|campus closed|offices? closed|university closed|holiday closure|drop\/add|add\/drop|last day to (?:add|drop|withdraw|register|apply)|tuition due|billing deadline|financial aid deadline|fafsa deadline|application deadline|registration opens|course registration|academic calendar|spring break|fall break|winter break|reading day|reading period|final exams?|midterm exams?|classes begin|classes end|first day of classes|last day of classes|commencement rehearsal|faculty senate|staff senate|committee meeting|office hours|advising appointment|blood drive|virtual\s+(?:class|session|training|meeting|info|lecture|talk|series|panel|office hours)|online\s+(?:class|session|training|info|lecture|orientation))\b|^\s*(?:virtual|online)\b/i;

// ---------------------------------------------------------------------------
// Adapter 1: SIDEARM Sports (College Athletics — D1, D2, D3, NAIA, NJCAA)
// ---------------------------------------------------------------------------

/** Detect a SIDEARM Sports athletics site purely from its HTML build signals (never a site name list). */
export function isSidearmSite(html: string): boolean {
  if (!html) return false;
  return /sidearmsports\.com|sidearm-responsive|sidearm_nextgen|responsive-calendar\.ashx|\/calendar\.ashx\/calendar\.ics|sidearmstats/i.test(
    html
  );
}

// AP-style US state abbreviations used heavily by SIDEARM ("Hickory, N.C.", "Blacksburg, Va.", "Waco, Texas")
const AP_STATE_MAP: Record<string, string> = {
  "ala.": "AL", "alabama": "AL",
  "alaska": "AK",
  "ariz.": "AZ", "arizona": "AZ",
  "ark.": "AR", "arkansas": "AR",
  "calif.": "CA", "california": "CA",
  "colo.": "CO", "colorado": "CO",
  "conn.": "CT", "connecticut": "CT",
  "del.": "DE", "delaware": "DE",
  "d.c.": "DC", "washington, d.c.": "DC",
  "fla.": "FL", "florida": "FL",
  "ga.": "GA", "georgia": "GA",
  "hawaii": "HI",
  "idaho": "ID",
  "ill.": "IL", "illinois": "IL",
  "ind.": "IN", "indiana": "IN",
  "iowa": "IA",
  "kan.": "KS", "kans.": "KS", "kansas": "KS",
  "ky.": "KY", "kentucky": "KY",
  "la.": "LA", "louisiana": "LA",
  "maine": "ME",
  "md.": "MD", "maryland": "MD",
  "mass.": "MA", "massachusetts": "MA",
  "mich.": "MI", "michigan": "MI",
  "minn.": "MN", "minnesota": "MN",
  "miss.": "MS", "mississippi": "MS",
  "mo.": "MO", "missouri": "MO",
  "mont.": "MT", "montana": "MT",
  "neb.": "NE", "nebr.": "NE", "nebraska": "NE",
  "nev.": "NV", "nevada": "NV",
  "n.h.": "NH", "new hampshire": "NH",
  "n.j.": "NJ", "new jersey": "NJ",
  "n.m.": "NM", "new mexico": "NM",
  "n.y.": "NY", "new york": "NY",
  "n.c.": "NC", "north carolina": "NC",
  "n.d.": "ND", "north dakota": "ND",
  "ohio": "OH",
  "okla.": "OK", "oklahoma": "OK",
  "ore.": "OR", "oreg.": "OR", "oregon": "OR",
  "pa.": "PA", "penn.": "PA", "pennsylvania": "PA",
  "r.i.": "RI", "rhode island": "RI",
  "s.c.": "SC", "south carolina": "SC",
  "s.d.": "SD", "south dakota": "SD",
  "tenn.": "TN", "tennessee": "TN",
  "tex.": "TX", "texas": "TX",
  "utah": "UT",
  "vt.": "VT", "vermont": "VT",
  "va.": "VA", "virginia": "VA",
  "wash.": "WA", "washington": "WA",
  "w.va.": "WV", "w. va.": "WV", "west virginia": "WV",
  "wis.": "WI", "wisc.": "WI", "wisconsin": "WI",
  "wyo.": "WY", "wyoming": "WY",
};

/** Parse a SIDEARM location string like "Salisbury, N.C. / Goodman Arena" or "Hickory, N.C." */
export function parseSidearmLocation(rawLocation: string, facilityTitle?: string): {
  city?: string;
  region?: string;
  country?: string;
  venue: string;
} {
  const clean = cleanStr(rawLocation || "");
  let placePart = clean;
  let venuePart = cleanStr(facilityTitle || "");

  if (clean.includes(" / ")) {
    const [left, ...rest] = clean.split(" / ");
    placePart = cleanStr(left);
    if (!venuePart) venuePart = cleanStr(rest.join(" / "));
  } else if (clean.includes(" - ") && !/\d/.test(clean.split(" - ")[0])) {
    const [left, ...rest] = clean.split(" - ");
    if (left.includes(",")) {
      placePart = cleanStr(left);
      if (!venuePart) venuePart = cleanStr(rest.join(" - "));
    }
  }

  let city: string | undefined;
  let region: string | undefined;
  let country: string | undefined;

  const commaIdx = placePart.lastIndexOf(",");
  if (commaIdx > 0) {
    const rawCity = cleanStr(placePart.slice(0, commaIdx));
    const rawState = cleanStr(placePart.slice(commaIdx + 1));
    if (rawCity && rawCity.length >= 2 && rawCity.length <= 60) {
      city = rawCity;
    }
    if (rawState) {
      const mapped = AP_STATE_MAP[rawState.toLowerCase()];
      if (mapped) {
        region = mapped;
        country = "US";
      } else if (/^[A-Z]{2}$/.test(rawState)) {
        region = rawState;
      } else if (rawState.length <= 40) {
        region = rawState;
      }
    }
  }

  return { city, region, country, venue: venuePart };
}

/** Normalize SIDEARM time strings ("6 p.m.", "2:00 PM", "All Day", "TBA", "TBD"). */
export function parseSidearmTime(rawTime?: string | null, isoDate?: string | null): string {
  const t = cleanStr(rawTime || "");
  if (!t || /^(tba|tbd|time tba|time tbd|all day\s*\(tba\))$/i.test(t)) return "";
  if (/^all\s*day$/i.test(t)) return "All Day";
  const ap = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.m\.|p\.m\.|am|pm)\b/i);
  if (ap) {
    const h = parseInt(ap[1], 10);
    const m = ap[2] || "00";
    const mer = ap[3].replace(/\./g, "").toUpperCase();
    if (h >= 1 && h <= 12) return `${h}:${m} ${mer}`;
  }
  const parsed = parseStartTime(t);
  if (parsed) return parsed;
  return isoDate ? formatTimeFromDate(isoDate) : "";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract a campus ZIP (and street address if present) directly from the college's own HTML text
 * when it explicitly matches the stated home city & state (e.g., "Hickory, N.C. 28601" or "Chapel Hill, NC 27514").
 * Pure, true-information only: never invents a ZIP or address not written on the college's own site.
 */
export function extractCampusPostalFromHtml(html: string, city: string, region: string): { zip: string; address: string } | null {
  if (!html || !city || !region) return null;
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

  const cityEsc = escapeRegExp(city);
  // Match either 2-letter state ("NC") or dotted AP state ("N.C.") or full state name
  const stateVariants = new Set<string>([region]);
  for (const [k, v] of Object.entries(AP_STATE_MAP)) {
    if (v === region.toUpperCase()) stateVariants.add(k);
  }
  const statePattern = [...stateVariants].map(escapeRegExp).join("|");

  // 1. Try full street address + city + state + ZIP
  const fullRe = new RegExp(
    `\\b(\\d{1,5}\\s+[A-Za-z0-9.'-]+(?:\\s+[A-Za-z0-9.'-]+){0,5}\\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Way|Pkwy|Parkway|Hwy|Highway|Pl|Place|Cir|Circle|Ct|Court)\\.?,?\\s+${cityEsc},?\\s+(?:${statePattern})\\s+(\\d{5}))\\b`,
    "i"
  );
  const fullMatch = text.match(fullRe);
  if (fullMatch) {
    return { zip: fullMatch[2], address: cleanStr(fullMatch[1]) };
  }

  // 2. Fallback: explicit "City, State ZIP" stated on the site
  const cityZipRe = new RegExp(`\\b${cityEsc},\\s*(?:${statePattern})\\s+(\\d{5})\\b`, "i");
  const m = text.match(cityZipRe);
  if (m) {
    return { zip: m[1], address: `${city}, ${region} ${m[1]}` };
  }
  return null;
}

function normalizeSpawnUrl(raw?: string | null, ownHost?: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(s)) s = `https://${s}`;
    else return null;
  }
  try {
    const u = new URL(s);
    const h = u.hostname.replace(/^www\./, "").toLowerCase();
    if (!h || (ownHost && h === ownHost) || NON_SPAWN_HOST.test(h)) return null;
    return `${u.protocol === "http:" ? "https:" : u.protocol}//${u.hostname}/`;
  } catch {
    return null;
  }
}

/**
 * Pure parser for SIDEARM `/services/responsive-calendar.ashx` JSON response.
 * - Keeps Home (`H`) AND Neutral/Tournament (`N`) events with a verified physical city/location.
 * - Drops Away (`A`) events while still spawning `opponent.website` from ALL games (H, A, N).
 * - Optionally attaches the college's own site-stated campus address/ZIP (`campusPostal`) to Home (`H`) events
 *   matching that home city, resolving ambiguous college-town names (e.g. Hickory NC 28601, Chapel Hill NC 27514).
 */
export function parseSidearmCalendarPayload(
  days: any[],
  opts: {
    origin: string;
    sourceUrl: string;
    schoolName?: string;
    campusPostal?: { city: string; region: string; address: string } | null;
  }
): { events: ExtractedEvent[]; spawns: SpawnCandidate[] } {
  const ownHost = new URL(opts.origin).hostname.replace(/^www\./, "").toLowerCase();
  const events: ExtractedEvent[] = [];
  const spawns: SpawnCandidate[] = [];
  const seenEvents = new Set<string>();
  const seenSpawns = new Set<string>();

  for (const day of days || []) {
    if (!day || !Array.isArray(day.events)) continue;
    for (const ev of day.events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.noplay_text && /cancel|postpone/i.test(String(ev.noplay_text))) continue;

      const oppName = cleanStr(ev.opponent?.title || "");
      const sportTitle = cleanStr(ev.sport?.title || "");

      const oppSite = normalizeSpawnUrl(ev.opponent?.website, ownHost);
      if (oppSite && !seenSpawns.has(oppSite)) {
        seenSpawns.add(oppSite);
        spawns.push({
          name: oppName ? `${oppName} Athletics` : new URL(oppSite).hostname,
          url: oppSite,
          kind: "organizer",
          foundOn: opts.sourceUrl,
          eventTitle: `${sportTitle}${oppName ? ` vs ${oppName}` : ""}`.trim(),
        });
      }

      const locInd = cleanStr(ev.location_indicator || "").toUpperCase();
      if (locInd === "A") continue;
      if (locInd !== "H" && locInd !== "N") {
        if (/^at$/i.test(cleanStr(ev.at_vs || ""))) continue;
      }

      const rawDate = String(ev.date || day.date || "").trim();
      const eventDate = isoDateFromSource(rawDate);
      if (!eventDate || isClearlyPast(eventDate)) continue;

      const startTime = parseSidearmTime(ev.time, rawDate);
      const parsedLoc = parseSidearmLocation(ev.location || "", ev.facility?.title || "");
      if (!parsedLoc.city) continue;
      // On neutral-site / tournament events, require an explicit facility/venue name so venue-less
      // out-of-state tournament rows don't flood pending_review with missing addresses.
      if (locInd === "N" && !parsedLoc.venue) continue;

      const schoolLabel = cleanStr(opts.schoolName || "");
      let title = "";
      if (schoolLabel && sportTitle && oppName) {
        title = `${schoolLabel} ${sportTitle} vs. ${oppName}`;
      } else if (sportTitle && oppName) {
        title = `${sportTitle} vs. ${oppName}`;
      } else {
        title = cleanStr(ev.title || `${sportTitle} ${oppName}`);
      }
      title = cleanStr(title);
      if (!title || title.length < 3) continue;
      if (isNonEventTitle(title) || isInternalTeamActivity(title)) continue;

      const promo = cleanStr(ev.promotion?.title || ev.promotion?.name || "");
      const detailsParts = [
        ev.conference ? "Conference Competition" : "",
        locInd === "N" ? "Neutral Site / Tournament" : "",
        promo,
      ].filter(Boolean);
      const details = detailsParts.join(" — ");

      if (isOnlineOrVirtualEvent(title, details, parsedLoc.venue, opts.sourceUrl)) continue;

      const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${parsedLoc.city.toLowerCase()}`;
      if (seenEvents.has(key)) continue;
      seenEvents.add(key);

      let graphic: string | undefined;
      if (ev.opponent?.image?.path && ev.opponent?.image?.filename) {
        try {
          graphic = new URL(`${ev.opponent.image.path.replace(/\/$/, "")}/${ev.opponent.image.filename}`, opts.origin).href;
        } catch {
          graphic = undefined;
        }
      }

      const ticketUrl = cleanStr(ev.tickets?.url || ev.media?.tickets || "");
      const officialInfoUrl = ticketUrl && /^https?:\/\//i.test(ticketUrl) ? ticketUrl : opts.sourceUrl;

      // Attach the college's own site-stated campus address/ZIP to HOME events matching that home city
      let address: string | undefined;
      if (
        locInd === "H" &&
        opts.campusPostal &&
        parsedLoc.city.toLowerCase() === opts.campusPostal.city.toLowerCase() &&
        (!opts.campusPostal.region || (parsedLoc.region || "").toUpperCase() === opts.campusPostal.region.toUpperCase())
      ) {
        address = opts.campusPostal.address;
      }

      events.push({
        title,
        details,
        category: categorizeEvent(title, `${sportTitle} college athletics ${details}`, parsedLoc.venue),
        venue: parsedLoc.venue || (locInd === "H" && schoolLabel ? `${schoolLabel} Athletics` : ""),
        startTime,
        eventDate,
        city: parsedLoc.city,
        region: parsedLoc.region,
        country: parsedLoc.country,
        address,
        sourceUrl: opts.sourceUrl,
        officialInfoUrl,
        eventFlyerUrl: graphic,
        organizerName: schoolLabel ? `${schoolLabel} Athletics` : undefined,
        strategy: "adapter_sidearm",
      });
    }
  }

  return { events, spawns };
}

const GENERIC_SITE_TITLE_RE = /^(?:gameday|game\s*day|home|welcome|composite|calendar|schedule|scoreboard|events?|athletics|sports|official(?:\s+athletics?)?(?:\s+website|\s+site)?)$/i;

/** Derive clean college athletics name from page `<title>` or `og:site_name` (never generic "Gameday" / "Home"). */
function extractSchoolNameFromHtml(html: string): string {
  if (!html) return "";
  const $ = cheerio.load(html);
  const candidates = [
    cleanStr($('meta[property="og:site_name"]').attr("content") || ""),
    cleanStr($('meta[name="apple-mobile-web-app-title"]').attr("content") || ""),
    ...cleanStr($("title").first().text()).split(/\s+[|–—-]\s+|\s*[|–—]\s*/),
  ];
  for (const part of candidates) {
    const cleaned = cleanStr(
      part.replace(/\b(official athletics? (?:website|site)|athletics|sports)\b/gi, "")
    );
    if (cleaned && cleaned.length >= 3 && !GENERIC_SITE_TITLE_RE.test(cleaned)) {
      return cleaned;
    }
  }
  return "";
}

/**
 * Extract a university campus's own stated city/region/postal address from its calendar page HTML
 * (JSON-LD PostalAddress, <address>, or explicit "City, ST 12345" footer text).
 * Used by LiveWhale & Trumba adapters alongside event building (lat, lon) so resolveLocation()
 * succeeds via fast Open-Meteo source_city+coords without hitting GeoNames reverse-lookup rate limits.
 */
export function extractCampusCityRegionFromHtml(html: string): {
  city?: string;
  region?: string;
  country?: string;
  address?: string;
} | null {
  if (!html) return null;
  const $ = cheerio.load(html);

  // 1. JSON-LD PostalAddress on the campus calendar page
  let found: { city?: string; region?: string; country?: string; address?: string } | null = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (found) return;
    try {
      const raw = JSON.parse($(el).html() || "");
      const walk = (o: any) => {
        if (!o || typeof o !== "object" || found) return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (o.address && typeof o.address === "object") {
          const a = Array.isArray(o.address) ? o.address[0] : o.address;
          const city = cleanStr(a?.addressLocality || "");
          const region = cleanStr(a?.addressRegion || "");
          const zip = cleanStr(a?.postalCode || "");
          const street = cleanStr(a?.streetAddress || "");
          const country = cleanStr(typeof a?.addressCountry === "string" ? a.addressCountry : a?.addressCountry?.name || "");
          if (city && region) {
            found = {
              city,
              region,
              country: country || (/^[A-Z]{2}$/.test(region) ? "US" : undefined),
              address: street ? joinAddress(street, city, [region, zip].filter(Boolean).join(" ")) : zip ? `${city}, ${region} ${zip}` : undefined,
            };
            return;
          }
        }
        Object.values(o).forEach(walk);
      };
      walk(raw);
    } catch {
      // ignore invalid JSON-LD
    }
  });
  if (found) return found;

  // 2. Explicit "City, ST 12345" in <address>, <footer>, or body text (US states)
  const US_ABBRS =
    "AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY";
  const containers = [
    cleanStr($("address").text()),
    cleanStr($("footer").text()),
    cleanStr($("body").text().slice(-4000)),
  ].filter(Boolean);
  const fullRe = new RegExp(
    `\\b(\\d{1,5}\\s+[A-Za-z0-9.'-]+(?:\\s+[A-Za-z0-9.'-]+){0,5}\\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Way|Pkwy|Parkway|Hwy|Highway|Pl|Place|Cir|Circle|Ct|Court|Mall|Quad)\\.?,?\\s+([A-Z][a-zA-Z.'-]+(?:\\s+[A-Z][a-zA-Z.'-]+){0,2}),\\s*(${US_ABBRS})\\s+(\\d{5}))\\b`
  );
  const cityZipRe = new RegExp(
    `\\b([A-Z][a-zA-Z.'-]+(?:\\s+[A-Z][a-zA-Z.'-]+){0,2}),\\s*(${US_ABBRS})\\s+(\\d{5})\\b`
  );
  for (const txt of containers) {
    const fm = txt.match(fullRe);
    if (fm && !/copyright|privacy|accessibility|terms|reserved/i.test(fm[2])) {
      return { city: cleanStr(fm[2]), region: fm[3], country: "US", address: cleanStr(fm[1]) };
    }
    const cm = txt.match(cityZipRe);
    if (cm && !/copyright|privacy|accessibility|terms|reserved/i.test(cm[1])) {
      return { city: cleanStr(cm[1]), region: cm[2], country: "US", address: `${cleanStr(cm[1])}, ${cm[2]} ${cm[3]}` };
    }
  }
  // 3. Fallback: explicit "City, ST" inside <address> or <footer> (e.g. "© 2026 University of Washington | Seattle, WA")
  const cityStateRe = new RegExp(`(?:\\||•|·|,|\\s)([A-Z][a-zA-Z.'-]+(?:\\s+[A-Z][a-zA-Z.'-]+){0,2}),\\s*(${US_ABBRS})(?:\\s|$|\\||\\.|,)`);
  for (const txt of [cleanStr($("address").text()), cleanStr($("footer").text())].filter(Boolean)) {
    const m = txt.match(cityStateRe);
    if (m && !/copyright|privacy|accessibility|terms|reserved|university|college|campus|contact|connect/i.test(m[1])) {
      return { city: cleanStr(m[1]), region: m[2], country: "US" };
    }
  }
  return null;
}

/**
 * SIDEARM Sports Adapter: fetches up to `monthsAhead` (default 12) monthly calendar grids
 * from `/services/responsive-calendar.ashx?type=month&sport=0&location=all&date=M/1/YYYY`.
 * Enriches Home events with the college's own site-stated ZIP/address from homepage, `/facilities`,
 * or `/staff-directory` so ambiguous college-town names disambiguate cleanly.
 */
export async function sidearmAthletics(cfg: {
  url: string;
  html?: string;
  monthsAhead?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const origin = new URL(cfg.url).origin;
  let html = cfg.html || "";

  if (!html) {
    try {
      const r = await fetch(cfg.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (r.ok) html = await r.text();
    } catch {
      // proceed to direct SIDEARM API call
    }
  }

  const schoolName = extractSchoolNameFromHtml(html);
  const months = Math.max(1, Math.min(cfg.monthsAhead ?? 12, 12));
  const now = new Date();
  const allDays: any[] = [];
  let apiWorked = false;

  for (let mOffset = 0; mOffset < months; mOffset++) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + mOffset, 1));
    const dateParam = `${target.getUTCMonth() + 1}/1/${target.getUTCFullYear()}`;
    const ep = `${origin}/services/responsive-calendar.ashx?type=month&sport=0&location=all&date=${encodeURIComponent(dateParam)}`;
    try {
      const r = await fetch(ep, { headers: { ...UA, Accept: "application/json" }, signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j)) {
          apiWorked = true;
          allDays.push(...j);
        }
      } else if (mOffset === 0 && (r.status === 404 || r.status === 403)) {
        break;
      }
    } catch {
      if (mOffset === 0) break;
    }
  }

  if (apiWorked) {
    // Identify the primary Home city + state from the JSON feed, then find the college's own stated ZIP/address on-site
    const homeCounts = new Map<string, { city: string; region: string; count: number }>();
    for (const day of allDays) {
      for (const ev of day?.events || []) {
        if (cleanStr(ev?.location_indicator || "").toUpperCase() !== "H") continue;
        const pl = parseSidearmLocation(ev.location || "");
        if (!pl.city || !pl.region) continue;
        const k = `${pl.city.toLowerCase()}|${pl.region.toUpperCase()}`;
        const cur = homeCounts.get(k) || { city: pl.city, region: pl.region, count: 0 };
        cur.count++;
        homeCounts.set(k, cur);
      }
    }
    const primaryHome = [...homeCounts.values()].sort((a, b) => b.count - a.count)[0];
    let campusPostal: { city: string; region: string; address: string } | null = null;

    if (primaryHome) {
      const fromHome = extractCampusPostalFromHtml(html, primaryHome.city, primaryHome.region);
      if (fromHome) {
        campusPostal = { city: primaryHome.city, region: primaryHome.region, address: fromHome.address };
      } else {
        // Check the college's own /facilities and /staff-directory pages (1-2 lightweight fetches max)
        for (const path of ["/facilities", "/staff-directory"]) {
          if (cfg.deadline && Date.now() > cfg.deadline) break;
          try {
            const pr = await fetch(`${origin}${path}`, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(8000) });
            res.pagesFetched++;
            if (!pr.ok) continue;
            const found = extractCampusPostalFromHtml(await pr.text(), primaryHome.city, primaryHome.region);
            if (found) {
              campusPostal = { city: primaryHome.city, region: primaryHome.region, address: found.address };
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const parsed = parseSidearmCalendarPayload(allDays, { origin, sourceUrl: cfg.url, schoolName, campusPostal });
    res.events = parsed.events;
    res.spawns = parsed.spawns;
    res.notes.push(
      `SIDEARM school="${schoolName}" months=${months} events=${res.events.length} opponentSpawns=${res.spawns.length}` +
        (campusPostal ? ` campusPostal="${campusPostal.address}"` : "")
    );
    return res;
  }

  // Fallback: composite iCal feed (`/calendar.ashx/calendar.ics`)
  try {
    const icsUrl = `${origin}/calendar.ashx/calendar.ics`;
    const r = await fetch(icsUrl, { headers: { ...UA, Accept: "text/calendar" }, signal: AbortSignal.timeout(15000) });
    res.pagesFetched++;
    if (r.ok) {
      const ics = await r.text();
      const evs = parseICalEvents(ics, icsUrl).filter((e) => !/\bat\b/i.test(e.title));
      for (const e of evs) e.strategy = "adapter_sidearm";
      res.events = evs;
      res.notes.push(`SIDEARM iCal fallback school="${schoolName}" events=${evs.length}`);
    }
  } catch {
    res.notes.push("SIDEARM API & iCal fallback both failed");
  }
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 2: PrestoSports (Small College / NAIA / NJCAA / D3 Athletics)
// ---------------------------------------------------------------------------

/** Detect a genuine PrestoSports athletic website (never a generic .edu page). */
export function isPrestoSite(html: string): boolean {
  if (!html) return false;
  return (
    /prestosports\.com|ps-cdn\.|presto-sports/i.test(html) &&
    /\/composite|\/sports\/[a-z0-9-]+\/schedule|schedule-event|composite-box/i.test(html) &&
    !isSidearmSite(html)
  );
}

/** Pure parser for PrestoSports `/composite` HTML schedule pages (home & neutral events only). */
export function parsePrestoCompositeHtml(
  html: string,
  opts: { origin: string; sourceUrl: string; schoolName?: string; campusLocation?: { city?: string; region?: string; address?: string } }
): { events: ExtractedEvent[]; spawns: SpawnCandidate[] } {
  const $ = cheerio.load(html);
  const events: ExtractedEvent[] = [];
  const spawns: SpawnCandidate[] = [];
  const seen = new Set<string>();
  const ownHost = new URL(opts.origin).hostname.replace(/^www\./, "").toLowerCase();

  let currentDate = "";
  const yearNow = new Date().getUTCFullYear();

  $(".event-group, .schedule-date, .composite-day, tr, .event-row, .event-box").each((_, el) => {
    const $el = $(el);
    // Date heading check
    if ($el.is(".schedule-date") || $el.hasClass("date-header") || $el.find(".date-title").length) {
      const dtText = cleanStr($el.find(".date-title").first().text() || $el.text());
      const d = parseHumanDateString(dtText);
      if (d) currentDate = d.toISOString().slice(0, 10);
    }

    const isEventRow =
      $el.hasClass("event-row") ||
      $el.hasClass("event-box") ||
      $el.hasClass("schedule-event") ||
      ($el.is("tr") && ($el.hasClass("event") || $el.find(".opponent, .team-name").length > 0));
    if (!isEventRow) return;

    const rawDateAttr = $el.attr("data-date") || $el.find("time[datetime]").attr("datetime") || "";
    const rowDateText = cleanStr($el.find(".date, .event-date").first().text());
    let eventDate = isoDateFromSource(rawDateAttr) || (rowDateText ? isoDateFromSource(rowDateText) : null) || currentDate;
    if (!eventDate && rowDateText) {
      const d = parseHumanDateString(`${rowDateText}, ${yearNow}`);
      if (d) eventDate = d.toISOString().slice(0, 10);
    }
    if (!eventDate || isClearlyPast(eventDate)) return;

    const sport = cleanStr($el.find(".sport, .sport-name, .event-sport").first().text());
    const opp = cleanStr($el.find(".opponent, .opponent-name, .team-name").first().text());
    const statusText = cleanStr($el.find(".status, .time, .event-time, .result").first().text());
    const locText = cleanStr($el.find(".location, .event-location, .venue").first().text());

    // Spawn opponent link if present
    $el.find("a[href^='http']").each((__, a) => {
      const sp = normalizeSpawnUrl($(a).attr("href"), ownHost);
      if (sp) spawns.push({ name: opp || new URL(sp).hostname, url: sp, kind: "organizer", foundOn: opts.sourceUrl, eventTitle: `${sport} ${opp}`.trim() });
    });

    const rowTxt = cleanStr($el.text());
    if (/cancel|postpone/i.test(statusText)) return;
    if ($el.hasClass("away") || /\baway\b/i.test($el.attr("class") || "") || isAwayGameTitle(opp || rowTxt)) return;

    const schoolLabel = cleanStr(opts.schoolName || "");
    const cleanOpp = opp.replace(/^(?:vs\.?|versus)\s+/i, "");
    const title = cleanStr(
      schoolLabel && sport && cleanOpp
        ? `${schoolLabel} ${sport} vs. ${cleanOpp}`
        : sport && cleanOpp
        ? `${sport} vs. ${cleanOpp}`
        : cleanOpp || rowTxt.slice(0, 100)
    );
    if (!title || title.length < 3 || isNonEventTitle(title) || isInternalTeamActivity(title)) return;

    const startTime = parseSidearmTime(statusText);
    const parsedLoc = parseSidearmLocation(locText);
    const city = parsedLoc.city || opts.campusLocation?.city;
    const region = parsedLoc.region || opts.campusLocation?.region;
    const address = opts.campusLocation?.address;
    if (!city && !address) return;

    const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${(city || "").toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);

    events.push({
      title,
      details: "",
      category: categorizeEvent(title, `${sport} college athletics`, parsedLoc.venue),
      venue: parsedLoc.venue || (schoolLabel ? `${schoolLabel} Athletics` : ""),
      startTime,
      eventDate,
      city,
      region,
      country: parsedLoc.country || (region ? "US" : undefined),
      address,
      sourceUrl: opts.sourceUrl,
      officialInfoUrl: opts.sourceUrl,
      organizerName: schoolLabel ? `${schoolLabel} Athletics` : undefined,
      strategy: "adapter_presto",
    });
  });

  return { events, spawns };
}

export async function prestoAthletics(cfg: { url: string; html?: string; deadline?: number }): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const origin = new URL(cfg.url).origin;
  let html = cfg.html || "";
  if (!html) {
    try {
      const r = await fetch(cfg.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (r.ok) html = await r.text();
    } catch {
      return res;
    }
  }
  const schoolName = extractSchoolNameFromHtml(html);

  // Try composite iCal first if exposed openly, then /composite HTML
  for (const ep of ["/composite?print=ical", "/composite"]) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    try {
      const r = await fetch(`${origin}${ep}`, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (!r.ok) continue;
      const body = await r.text();
      if (/BEGIN:VCALENDAR/i.test(body)) {
        const evs = parseICalEvents(body, `${origin}${ep}`).filter((e) => !isAwayGameTitle(e.title));
        for (const e of evs) e.strategy = "adapter_presto";
        if (evs.length) {
          res.events = evs;
          res.notes.push(`Presto iCal school="${schoolName}" events=${evs.length}`);
          return res;
        }
      } else if (ep === "/composite") {
        const parsed = parsePrestoCompositeHtml(body, { origin, sourceUrl: `${origin}/composite`, schoolName });
        res.events = parsed.events;
        res.spawns = parsed.spawns;
        res.notes.push(`Presto HTML school="${schoolName}" events=${res.events.length} spawns=${res.spawns.length}`);
        return res;
      }
    } catch {
      // ignore
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 3: Localist / Concept3D (University Master Campus Calendars)
// ---------------------------------------------------------------------------

/** Detect a Localist / Concept3D campus calendar from its HTML build signals. */
export function isLocalistSite(html: string): boolean {
  if (!html) return false;
  return /Localist Community Event Platform|localist-images\.azureedge\.net|localist\.com\/|concept3d\.com\/localist/i.test(html);
}

/** Pure parser for Localist `/api/2/events` JSON response. */
export function parseLocalistEventsPayload(json: any, origin: string): ExtractedEvent[] {
  const items: any[] = Array.isArray(json?.events) ? json.events : [];
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const wrapper of items) {
    const ev = wrapper?.event || wrapper;
    if (!ev || typeof ev !== "object") continue;

    const exp = String(ev.experience || "").toLowerCase();
    if (exp === "virtual" || ev.status === "cancelled" || ev.status === "canceled") continue;

    const title = cleanStr(ev.title || "");
    if (!title || title.length < 3 || title.length > 250) continue;
    if (isNonEventTitle(title) || isInternalTeamActivity(title) || CAMPUS_ADMIN_NOISE_RE.test(title)) continue;

    const details = cleanHtmlEntitiesAndTags(ev.description_text || ev.description || "");
    const venue = cleanStr(ev.location_name || ev.location || "");
    const officialUrl = cleanStr(ev.url || ev.localist_url || "") || origin;

    if (isOnlineOrVirtualEvent(title, details, venue, officialUrl)) continue;

    const geo = ev.geo && typeof ev.geo === "object" ? ev.geo : {};
    const street = cleanStr(geo.street || "");
    const city = cleanStr(geo.city || "");
    const region = cleanStr(geo.state || "");
    const country = cleanStr(geo.country || "");
    const zip = cleanStr(geo.zip || "");
    const lat = toNum(geo.latitude);
    const lon = toNum(geo.longitude);
    const rawAddr = cleanStr(ev.address || "");
    const address =
      rawAddr ||
      (street ? joinAddress(street, city, [region, zip].filter(Boolean).join(" "), country) : "");

    if (!address && !city && (lat === undefined || lon === undefined)) continue;

    const filterLabels = [
      ...(Array.isArray(ev.filters?.event_types) ? ev.filters.event_types.map((f: any) => f?.name || "") : []),
      ...(Array.isArray(ev.tags) ? ev.tags : []),
    ]
      .filter(Boolean)
      .join(" ");

    const instances: any[] = Array.isArray(ev.event_instances) && ev.event_instances.length ? ev.event_instances : [];
    const datesToEmit = instances.length
      ? instances.map((w) => w?.event_instance || w).filter((x) => x?.start)
      : ev.first_date
      ? [{ start: ev.first_date, all_day: Boolean(ev.all_day) }]
      : [];

    for (const inst of datesToEmit) {
      const startIso = String(inst.start || "").trim();
      const eventDate = isoDateFromSource(startIso);
      if (!eventDate || isClearlyPast(eventDate)) continue;
      const startTime = inst.all_day ? "All Day" : formatTimeFromDate(startIso);

      const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${(venue || address).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({
        title,
        details: details.slice(0, 2000),
        category: categorizeEvent(title, `${filterLabels} ${details}`, venue),
        venue,
        startTime,
        eventDate,
        city: city || undefined,
        region: region || undefined,
        country: country || undefined,
        address: address || undefined,
        lat: lat !== undefined && lon !== undefined ? lat : undefined,
        lon: lat !== undefined && lon !== undefined ? lon : undefined,
        sourceUrl: cleanStr(ev.localist_url || "") || origin,
        officialInfoUrl: officialUrl,
        eventFlyerUrl: cleanStr(ev.photo_url || "") || undefined,
        organizerName: cleanStr((ev.departments || [])[0]?.name || (ev.groups || [])[0]?.name || "") || undefined,
        strategy: "adapter_localist",
      });
    }
  }

  return out;
}

export async function localistCalendar(cfg: {
  url: string;
  daysAhead?: number;
  maxPages?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const origin = new URL(cfg.url).origin;
  const days = Math.max(1, Math.min(cfg.daysAhead ?? 365, 370));
  const maxPages = cfg.maxPages ?? 25;
  const seen = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    const ep = `${origin}/api/2/events?days=${days}&pp=100&page=${page}`;
    try {
      const r = await fetch(ep, { headers: { ...UA, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
      res.pagesFetched++;
      if (!r.ok) break;
      const json = await r.json();
      const batch = parseLocalistEventsPayload(json, origin);
      for (const ev of batch) {
        const k = `${ev.title.toLowerCase()}|${ev.eventDate}|${ev.startTime}|${(ev.venue || ev.address || "").toLowerCase()}`;
        if (!seen.has(k)) {
          seen.add(k);
          res.events.push(ev);
        }
      }
      const totalPages = Number(json?.page?.total || 1);
      if (page >= totalPages || !json?.events?.length) break;
    } catch {
      break;
    }
  }

  res.notes.push(`Localist origin=${origin} pages=${res.pagesFetched} events=${res.events.length}`);
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 4: LiveWhale (University Master Campus Calendars)
// ---------------------------------------------------------------------------

/** Detect a LiveWhale university calendar purely from its HTML build signals. */
export function isLiveWhaleSite(html: string): boolean {
  if (!html) return false;
  return /livewhale|lw_cal|\/live\/(?:resource|calendar|json)\//i.test(html);
}

/** Pure parser for LiveWhale `/live/json/events` JSON response (`{ data: [...] }` or `[...]`). */
export function parseLiveWhaleEventsPayload(
  json: any,
  origin: string,
  campusLoc?: { city?: string; region?: string; country?: string; address?: string } | null
): ExtractedEvent[] {
  const items: any[] = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const ev of items) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.is_canceled || ev.is_online) continue;

    const title = cleanStr(ev.title || "");
    if (!title || title.length < 3 || title.length > 250) continue;
    if (isNonEventTitle(title) || isInternalTeamActivity(title) || CAMPUS_ADMIN_NOISE_RE.test(title)) continue;

    const details = cleanHtmlEntitiesAndTags(ev.description || ev.summary || "");
    const venue = cleanStr(ev.location_title || ev.location || "");
    const evUrl = cleanStr(ev.url || "") || origin;
    if (isOnlineOrVirtualEvent(title, details, venue, evUrl)) continue;

    const startIso = String(ev.date_iso || ev.date_utc || "").trim();
    const eventDate = isoDateFromSource(startIso);
    if (!eventDate || isClearlyPast(eventDate)) continue;

    const startTime = ev.is_all_day ? "All Day" : formatTimeFromDate(startIso) || parseStartTime(String(ev.date_time || ""));

    const lat = toNum(ev.location_latitude);
    const lon = toNum(ev.location_longitude);
    const hasCoords = lat !== undefined && lon !== undefined;
    if (!hasCoords && !campusLoc?.city && (!venue || !/\d/.test(venue))) continue;

    const typeLabels = Array.isArray(ev.event_types) ? ev.event_types.join(" ") : "";
    const groupTitle = cleanStr(ev.group_title || "");

    const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${venue.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let flyer: string | undefined;
    if (typeof ev.thumbnail === "string" && ev.thumbnail) flyer = ev.thumbnail;
    else if (typeof ev.image === "string" && ev.image) flyer = ev.image;
    else if (ev.image && typeof ev.image === "object" && ev.image.url) flyer = String(ev.image.url);
    if (flyer && flyer.startsWith("/")) {
      try { flyer = new URL(flyer, origin).href; } catch { flyer = undefined; }
    }

    out.push({
      title,
      details: details.slice(0, 2000),
      category: categorizeEvent(title, `${typeLabels} ${groupTitle} ${details}`, venue),
      venue,
      startTime,
      eventDate,
      city: campusLoc?.city,
      region: campusLoc?.region,
      country: campusLoc?.country,
      address: campusLoc?.address,
      lat: hasCoords ? lat : undefined,
      lon: hasCoords ? lon : undefined,
      sourceUrl: evUrl,
      officialInfoUrl: evUrl,
      eventFlyerUrl: flyer,
      organizerName: groupTitle || undefined,
      strategy: "adapter_livewhale",
    });
  }

  return out;
}

export async function liveWhaleCalendar(cfg: {
  url: string;
  html?: string;
  daysAhead?: number;
  maxPages?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const origin = new URL(cfg.url).origin;
  const days = Math.max(1, Math.min(cfg.daysAhead ?? 365, 365));
  const maxPages = cfg.maxPages ?? 20;
  const seen = new Set<string>();

  let html = cfg.html || "";
  if (!html) {
    try {
      const hr = await fetch(cfg.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(10000) });
      res.pagesFetched++;
      if (hr.ok) html = await hr.text();
    } catch { /* ignore */ }
  }
  const campusLoc = extractCampusCityRegionFromHtml(html);

  const baseEp = `${origin}/live/json/events/start_date/today/end_date/+${days}days/response_fields/location,image,summary,description,event_types,group_title`;
  for (let page = 1; page <= maxPages; page++) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    const ep = page === 1 ? baseEp : `${baseEp}?page=${page}`;
    try {
      const r = await fetch(ep, { headers: { ...UA, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
      res.pagesFetched++;
      if (!r.ok) break;
      const json = await r.json();
      const batch = parseLiveWhaleEventsPayload(json, origin, campusLoc);
      for (const ev of batch) {
        const k = `${ev.title.toLowerCase()}|${ev.eventDate}|${ev.startTime}|${ev.venue.toLowerCase()}`;
        if (!seen.has(k)) {
          seen.add(k);
          res.events.push(ev);
        }
      }
      const totalPages = Number(json?.meta?.total_pages || 1);
      if (page >= totalPages || !json?.links?.next) break;
    } catch {
      break;
    }
  }

  res.notes.push(`LiveWhale origin=${origin} pages=${res.pagesFetched} events=${res.events.length}${campusLoc?.city ? ` campus=${campusLoc.city},${campusLoc.region}` : ""}`);
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 5: Trumba (University Master Campus Calendars)
// ---------------------------------------------------------------------------

/** Extract the Trumba calendar `webName` embedded in a university calendar page (or direct trumba.com URL). */
export function extractTrumbaWebName(url: string, html: string): string | null {
  try {
    const u = new URL(url);
    if (/(?:^|\.)trumba\.com$/i.test(u.hostname)) {
      const m = u.pathname.match(/^\/calendars\/([a-z0-9_-]+)(?:\.(?:json|ics|rss))?$/i);
      if (m) return m[1];
    }
  } catch {
    // ignore
  }
  if (!html || !/trumba\.com/i.test(html)) return null;
  const direct = html.match(/trumba\.com\/calendars\/([a-z0-9_-]+)/i);
  if (direct) return direct[1];
  const spud = html.match(/webName\s*:\s*["']([a-z0-9_-]+)["']/i);
  if (spud) return spud[1];
  return null;
}

/** Pure parser for Trumba `https://www.trumba.com/calendars/{webName}.json` array. */
export function parseTrumbaEventsPayload(
  items: any[],
  sourceUrl: string,
  campusLoc?: { city?: string; region?: string; country?: string; address?: string } | null
): ExtractedEvent[] {
  if (!Array.isArray(items)) return [];
  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const ev of items) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.canceled) continue;

    const title = cleanStr(ev.title || "");
    if (!title || title.length < 3 || title.length > 250) continue;
    if (isNonEventTitle(title) || isInternalTeamActivity(title) || CAMPUS_ADMIN_NOISE_RE.test(title)) continue;

    const details = cleanHtmlEntitiesAndTags(ev.description || "");
    const rawLocHtml = String(ev.location || "");
    const venue = cleanHtmlEntitiesAndTags(rawLocHtml);
    const officialUrl = cleanStr(ev.webLink || ev.permaLinkUrl || "") || sourceUrl;
    if (isOnlineOrVirtualEvent(title, details, venue, officialUrl)) continue;

    const startIso = String(ev.startDateTime || "").trim();
    const eventDate = isoDateFromSource(startIso);
    if (!eventDate || isClearlyPast(eventDate)) continue;
    const startTime = ev.allDay ? "All Day" : formatTimeFromDate(startIso);

    // Extract Google Maps lat/lon embedded inside Trumba's location HTML or customFields
    let lat: number | undefined;
    let lon: number | undefined;
    const customText = Array.isArray(ev.customFields)
      ? ev.customFields.map((f: any) => `${f?.label || ""}: ${f?.value || ""}`).join(" ")
      : "";
    const coordMatch = `${rawLocHtml} ${customText}`.match(/maps\.google\.com\/maps\?q=(-?\d{1,2}\.\d{3,}),\s*(-?\d{1,3}\.\d{3,})/i);
    if (coordMatch) {
      lat = toNum(coordMatch[1]);
      lon = toNum(coordMatch[2]);
    }

    // Street address if written in customFields or venue
    let address: string | undefined;
    const addrMatch = cleanHtmlEntitiesAndTags(`${rawLocHtml} ${customText}`).match(
      /\b(\d{1,5}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,5}\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Way|Pkwy|Parkway|Pl|Place)\.?,\s*[A-Za-z .'-]+,\s*[A-Z]{2}\s+\d{5})\b/i
    );
    if (addrMatch) address = cleanStr(addrMatch[1]);
    if (!address && campusLoc?.address) address = campusLoc.address;

    const hasCoords = lat !== undefined && lon !== undefined;
    if (!address && !campusLoc?.city && !hasCoords) continue;

    const key = `${title.toLowerCase()}|${eventDate}|${startTime}|${venue.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const flyer = cleanStr(ev.detailImage?.url || ev.eventImage?.url || "") || undefined;
    const catHint = `${ev.categoryCalendar || ""} ${ev.template || ""}`;

    out.push({
      title,
      details: details.slice(0, 2000),
      category: categorizeEvent(title, `${catHint} ${details}`, venue),
      venue,
      startTime,
      eventDate,
      city: campusLoc?.city,
      region: campusLoc?.region,
      country: campusLoc?.country,
      address,
      lat: hasCoords ? lat : undefined,
      lon: hasCoords ? lon : undefined,
      sourceUrl,
      officialInfoUrl: officialUrl,
      eventFlyerUrl: flyer,
      strategy: "adapter_trumba",
    });
  }

  return out;
}

export async function trumbaCalendar(cfg: { url: string; html?: string; webName?: string }): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let html = cfg.html || "";
  let webName = cfg.webName || extractTrumbaWebName(cfg.url, html);

  if (!html) {
    try {
      const r = await fetch(cfg.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
      res.pagesFetched++;
      if (r.ok) {
        html = await r.text();
        if (!webName) webName = extractTrumbaWebName(cfg.url, html);
      }
    } catch {
      if (!webName) return res;
    }
  }
  if (!webName) {
    res.notes.push("No Trumba webName found");
    return res;
  }

  const campusLoc = extractCampusCityRegionFromHtml(html);
  const ep = `https://www.trumba.com/calendars/${encodeURIComponent(webName)}.json`;
  try {
    const r = await fetch(ep, { headers: { ...UA, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    res.pagesFetched++;
    if (r.ok) {
      const items = await r.json();
      res.events = parseTrumbaEventsPayload(items, cfg.url, campusLoc);
      res.notes.push(`Trumba webName=${webName} raw=${Array.isArray(items) ? items.length : 0} events=${res.events.length}${campusLoc?.city ? ` campus=${campusLoc.city},${campusLoc.region}` : ""}`);
    }
  } catch {
    res.notes.push(`Trumba fetch failed for ${webName}`);
  }
  return res;
}
