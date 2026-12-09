// src/lib/discovery/school-club-adapters.ts
//
// Reusable, $0 plain-HTTP platform adapters for K-12 sports, drama/fine arts, and academic/youth club competitions:
//   1. Bound (gobound.com)          — High school & middle school sports (~15-20+ sports, incl. dance/cheer) + band/drama/fine arts across 33 states.
//   2. Tabroom (tabroom.com)        — Middle school & high school Speech & Debate / Forensics tournaments nationwide & globally.
//   3. US Chess (new.uschess.org)   — Scholastic (K-12) & club chess tournaments nationwide.
//
// Rules enforced strictly in every adapter:
//   - $0 plain HTTP only (no AI, no Google Grounding, no headless browser, no login/WAF bypass).
//   - Current & future events only (eventDate >= today).
//   - In-person only (strictly drops online/virtual tournaments & events).
//   - True information only: never fabricates start times, dates, venues, or locations.
//     Missing/TBA time -> "" (routed to pending_review by publishEvent).
//   - Home / host venues only on school calendars so away games never land in the wrong city.

import * as cheerio from "cheerio";
import type { ExtractedEvent } from "@/lib/events/crawl/types";
import {
  categorizeEvent,
  cleanHtmlEntitiesAndTags,
  cleanStr,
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
import type { AdapterResult, SpawnCandidate } from "./adapters";

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

const todayStr = () => new Date().toISOString().slice(0, 10);

async function pool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (i < items.length) {
        const x = items[i++];
        try {
          await fn(x);
        } catch {
          // per-item errors handled inside fn
        }
      }
    })
  );
}

/** Format a UTC ISO instant into local YYYY-MM-DD and 12h time in the event's own IANA timezone. */
export function formatInstantInZone(isoUtc: string, timeZone: string): { date: string; time: string } | null {
  if (!isoUtc || !timeZone) return null;
  const d = new Date(isoUtc);
  if (isNaN(d.getTime())) return null;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value])
    );
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    const h = parseInt(parts.hour, 10);
    const m = parseInt(parts.minute, 10);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return { date, time: "" };
    if (h === 0 && m === 0) return { date, time: "" };
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return { date, time: `${h12}:${String(m).padStart(2, "0")} ${ampm}` };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Adapter 1: Bound (gobound.com) — High School & Middle School Sports + Fine Arts
// ---------------------------------------------------------------------------

/** Revive a Nuxt 3 `__NUXT_DATA__` devalue array into a plain JS object. */
export function parseNuxtDataArray(arr: any[]): any {
  if (!Array.isArray(arr) || !arr.length) return null;
  const cache = new Map<number, any>();
  const revive = (idx: any): any => {
    if (typeof idx !== "number") return idx;
    if (cache.has(idx)) return cache.get(idx);
    const raw = arr[idx];
    if (raw === null || typeof raw !== "object") return raw;
    if (Array.isArray(raw)) {
      if (raw[0] === "ShallowReactive" || raw[0] === "Reactive" || raw[0] === "Ref") {
        const v = revive(raw[1]);
        cache.set(idx, v);
        return v;
      }
      if (raw[0] === "Date") return raw[1];
      if (raw[0] === "Set") return Array.isArray(raw[1]) ? raw[1].map(revive) : [];
      const out: any[] = [];
      cache.set(idx, out);
      for (const el of raw) out.push(revive(el));
      return out;
    }
    const out: Record<string, any> = {};
    cache.set(idx, out);
    for (const [k, v] of Object.entries(raw)) out[k] = revive(v);
    return out;
  };
  return revive(0);
}

export type BoundSchoolMeta = {
  idSchool: string;
  name: string;
  mascot?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  primaryLogo?: string;
  timeZone?: string;
};

export type BoundVenue = {
  IDVenue?: string;
  Name?: string;
  Address?: string;
  City?: string;
  State?: string;
  Zipcode?: string;
  Latitude?: number;
  Longitude?: number;
  Facilities?: { Name?: string; NameDisplay?: string }[];
};

/** Detect whether a URL + HTML body is a Bound school page (gobound.com/{state}/schools/{slug}...). */
export function isBoundSchoolUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(?:^|\.)gobound\.com$/i.test(u.hostname) && /^\/[a-z]{2}\/schools\/[^/?#]+/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** Detect whether a URL is a Bound state directory page (gobound.com/{state}/schools). */
export function isBoundStateDirectoryUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(?:^|\.)gobound\.com$/i.test(u.hostname) && /^\/[a-z]{2}\/schools\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** Extract school calendar hub links from a Bound state directory page (/{state}/schools). */
export function extractBoundDirectorySchools(html: string, pageUrl: string): string[] {
  const $ = cheerio.load(html);
  let stateSlug = "";
  try {
    stateSlug = new URL(pageUrl).pathname.split("/").filter(Boolean)[0] || "";
  } catch {
    return [];
  }
  if (!stateSlug) return [];
  const out = new Set<string>();
  const prefix = `/${stateSlug.toLowerCase()}/schools/`;
  $(`a[href*="${prefix}"]`).each((_, a) => {
    const href = ($(a).attr("href") || "").trim();
    const idx = href.toLowerCase().indexOf(prefix);
    if (idx < 0) return;
    const rest = href.slice(idx + prefix.length).split(/[/?#]/)[0];
    if (!rest || rest === "schools") return;
    out.add(`https://www.gobound.com${prefix}${rest}/calendar`);
  });
  return [...out];
}

/** Extract Bound school ID and metadata from a school page's `__NUXT_DATA__` payload. */
export function extractBoundSchoolMetaFromHtml(html: string): BoundSchoolMeta | null {
  const $ = cheerio.load(html);
  const raw = $("#__NUXT_DATA__").html();
  if (!raw) return null;
  let arr: any[];
  try {
    arr = JSON.parse(raw);
  } catch {
    return null;
  }
  const root = parseNuxtDataArray(arr);
  const data = root?.data;
  if (!data || typeof data !== "object") return null;

  let schoolObj: any = null;
  let timeZone = "";
  for (const [k, v] of Object.entries(data)) {
    if (!v || typeof v !== "object") continue;
    if (/^school-[a-z]{2}-/i.test(k) && (v as any).IDSchool) {
      schoolObj = v;
    }
    if (/^GET \/api\/states\/[^/]+$/i.test(k) && (v as any).TimeZone) {
      timeZone = String((v as any).TimeZone);
    }
  }
  if (!schoolObj?.IDSchool) return null;
  return {
    idSchool: String(schoolObj.IDSchool),
    name: cleanStr(schoolObj.Name || ""),
    mascot: cleanStr(schoolObj.Mascot || "") || undefined,
    address: cleanStr(schoolObj.Address || "") || undefined,
    city: cleanStr(schoolObj.City || "") || undefined,
    state: cleanStr(schoolObj.State || "") || undefined,
    zip: cleanStr(schoolObj.ZipCode || schoolObj.Zipcode || "") || undefined,
    primaryLogo: cleanStr(schoolObj.PrimaryLogo || schoolObj.LargeLogo || "") || undefined,
    timeZone: timeZone || undefined,
  };
}

function normVenueKey(s: string): string {
  return cleanStr(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Build a lookup from venue/facility display names to verified BoundVenue records. */
function buildVenueLookup(venues: BoundVenue[]): Map<string, BoundVenue> {
  const map = new Map<string, BoundVenue>();
  for (const v of venues) {
    if (!v || typeof v !== "object") continue;
    if (v.Name) map.set(normVenueKey(v.Name), v);
    for (const f of v.Facilities || []) {
      if (f?.NameDisplay) map.set(normVenueKey(f.NameDisplay), v);
      if (f?.Name) map.set(normVenueKey(f.Name), v);
    }
  }
  return map;
}

/**
 * Pure parser for Bound `/api/schools/{id}/events` JSON + `/api/schools/{id}/venues` JSON.
 * Strictly emits ONLY home / hosted events whose location is verified via the school's own venues
 * (or school address when explicitly hosted by this school), preventing away-game wrong-city placement.
 */
export function parseBoundEventsPayload(
  rawEvents: any[],
  venues: BoundVenue[],
  school: BoundSchoolMeta,
  sourceUrl: string
): ExtractedEvent[] {
  const venueMap = buildVenueLookup(venues);
  const defaultSchoolVenue =
    venues.find((v) => v.Address && v.City && v.State) ||
    (school.address && school.city && school.state
      ? { Name: school.name, Address: school.address, City: school.city, State: school.state, Zipcode: school.zip }
      : null);

  const out: ExtractedEvent[] = [];
  const seen = new Set<string>();

  for (const parent of rawEvents || []) {
    if (!parent || typeof parent !== "object") continue;
    if (parent.Status && String(parent.Status).toLowerCase() !== "active") continue;

    const parentEntities: any[] = Array.isArray(parent.Entities) ? parent.Entities : [];
    const schoolIsParentHost = parentEntities.some(
      (e) => String(e?.EntityID || "").toLowerCase() === school.idSchool.toLowerCase() && Boolean(e?.HomeFlag)
    );

    const subs: any[] = Array.isArray(parent.Events) && parent.Events.length ? parent.Events : [parent];

    for (const sub of subs) {
      if (!sub || typeof sub !== "object") continue;
      if (sub.Status && String(sub.Status).toLowerCase() !== "active") continue;
      if (sub.DateIsTbd || sub.ForfeitFlag) continue;

      const startIso = String(sub.StartDateTime || parent.StartDateTime || "").trim();
      if (!startIso) continue;
      const tz = String(sub.Timezone || school.timeZone || "").trim();
      const local = tz ? formatInstantInZone(startIso, tz) : null;
      const eventDate = local?.date || isoDateFromSource(startIso);
      if (!eventDate || isClearlyPast(eventDate)) continue;

      let startTime = sub.TimeIsTba ? "" : local?.time || "";
      if (!startTime && !sub.TimeIsTba && typeof parent.TimesDisplay === "string") {
        startTime = parseStartTime(parent.TimesDisplay);
      }

      // Check whether this sub-event is hosted at THIS school's venue (Home / Host only).
      const venueDisp = cleanStr(sub.VenueLocationsDisplay || sub.FacilityLocationsDisplay || "");
      const matchedVenue = venueDisp ? venueMap.get(normVenueKey(venueDisp)) : undefined;

      const teams: any[] = Array.isArray(sub.Teams) ? sub.Teams : [];
      const schoolTeamIsHome = teams.some((t) => {
        const hostId = String(t?.HostSchoolID || "").toLowerCase();
        const coops: string[] = Array.isArray(t?.CoopSchoolIDs) ? t.CoopSchoolIDs.map((x: any) => String(x).toLowerCase()) : [];
        const isThisSchool = hostId === school.idSchool.toLowerCase() || coops.includes(school.idSchool.toLowerCase());
        return isThisSchool && Boolean(t?.HomeFlag);
      });
      const subHostMatchesSchool = String(sub.HostID || "").toLowerCase() === school.idSchool.toLowerCase();

      // Strict home-game rule: keep only events at one of this school's own venues OR hosted by this school
      // (and never attach an away game at an opponent's school to this school's address).
      const isHomeEvent = Boolean(matchedVenue) || schoolTeamIsHome || subHostMatchesSchool || (schoolIsParentHost && !venueDisp);
      if (!isHomeEvent) continue;

      const resolvedVenue = matchedVenue || (schoolTeamIsHome || subHostMatchesSchool ? defaultSchoolVenue : null);
      if (!resolvedVenue || (!resolvedVenue.Address && !resolvedVenue.City)) continue;

      // Build clear, specific title (never generic "Event")
      const rawSubTitle = cleanStr(sub.Title || "");
      const rawShort = cleanStr(sub.ShortTitle || "");
      const rawParentTitle = cleanStr(parent.Title || "");
      const actName = cleanStr(sub.ActName || "");
      const level = cleanStr(sub.LevelDisplay || "");

      let title = "";
      if (rawShort && rawSubTitle && rawSubTitle.toLowerCase() !== "event" && !rawSubTitle.toLowerCase().includes(rawShort.toLowerCase())) {
        title = `${rawShort}: ${rawSubTitle}`;
      } else if (rawSubTitle && rawSubTitle.toLowerCase() !== "event") {
        title = actName && !rawSubTitle.toLowerCase().includes(actName.toLowerCase()) ? `${level ? level + " " : ""}${actName}: ${rawSubTitle}` : rawSubTitle;
      } else if (rawShort) {
        title = rawParentTitle && rawParentTitle.toLowerCase() !== "event" ? `${rawShort}: ${rawParentTitle}` : rawShort;
      } else if (rawParentTitle && rawParentTitle.toLowerCase() !== "event") {
        title = rawParentTitle;
      }
      title = cleanStr(title);
      if (!title || title.length < 3) continue;
      if (isNonEventTitle(title) || isInternalTeamActivity(title) || isAwayGameTitle(title)) continue;

      const details = cleanStr(sub.Caption || parent.Caption || "");
      const venueName = cleanStr(resolvedVenue.Name || venueDisp || school.name);
      const city = cleanStr(resolvedVenue.City || "");
      const region = cleanStr(resolvedVenue.State || "");
      const zip = cleanStr(resolvedVenue.Zipcode || "");
      const street = cleanStr(resolvedVenue.Address || "");
      const address = street ? joinAddress(street, city, [region, zip].filter(Boolean).join(" ")) : "";
      const lat = toNum(resolvedVenue.Latitude);
      const lon = toNum(resolvedVenue.Longitude);

      if (isOnlineOrVirtualEvent(title, details, venueName, sourceUrl)) continue;

      const dedupeKey = `${title.toLowerCase()}|${eventDate}|${startTime}|${venueName.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const graphic = cleanStr(parent.PrimaryLogo || sub.HostLogo || school.primaryLogo || sub.ActLogo || "") || undefined;
      const officialInfoUrl = cleanStr(sub.TicketLinkUrl || "") || sourceUrl;

      out.push({
        title,
        details,
        category: categorizeEvent(title, `${actName} ${details}`, venueName),
        venue: venueName,
        startTime,
        eventDate,
        city: city || undefined,
        region: region || undefined,
        country: region ? "US" : undefined,
        address: address || undefined,
        lat: lat !== undefined && lon !== undefined ? lat : undefined,
        lon: lat !== undefined && lon !== undefined ? lon : undefined,
        sourceUrl,
        officialInfoUrl,
        eventFlyerUrl: graphic,
        organizerName: school.name ? `${school.name}${school.mascot ? ` ${school.mascot}` : ""}` : undefined,
        strategy: "adapter_bound",
      });
    }
  }

  return out;
}

/**
 * Bound School Adapter: reads one Bound school calendar (all sports, dance/cheer, band/drama/fine arts)
 * over the configured look-ahead horizon (default 12 months, chunked in 90-day API windows).
 */
export async function boundSchoolEvents(cfg: {
  url: string;
  html?: string;
  monthsAhead?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let html = cfg.html || "";
  if (!html) {
    const r = await fetch(cfg.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(15000) });
    res.pagesFetched++;
    if (!r.ok) {
      res.notes.push(`Bound page HTTP ${r.status}`);
      return res;
    }
    html = await r.text();
  }

  const school = extractBoundSchoolMetaFromHtml(html);
  if (!school) {
    res.notes.push("Could not read Bound school metadata from __NUXT_DATA__");
    return res;
  }

  const origin = new URL(cfg.url).origin;
  let venues: BoundVenue[] = [];
  try {
    const vr = await fetch(`${origin}/api/schools/${school.idSchool}/venues`, {
      headers: { ...UA, Accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    res.pagesFetched++;
    if (vr.ok) {
      const j = await vr.json();
      if (Array.isArray(j)) venues = j;
    }
  } catch {
    res.notes.push("Failed fetching Bound school venues");
  }

  const months = Math.max(1, Math.min(cfg.monthsAhead ?? 12, 12));
  const totalDays = months * 30;
  const chunkDays = 90;
  const allRaw: any[] = [];
  const startMs = Date.now();

  for (let offset = 0; offset < totalDays; offset += chunkDays) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    const d0 = new Date(startMs + offset * 864e5).toISOString().slice(0, 10);
    const d1 = new Date(startMs + Math.min(offset + chunkDays, totalDays) * 864e5).toISOString().slice(0, 10);
    const ep = `${origin}/api/schools/${school.idSchool}/events?startDate=${d0}&endDate=${d1}&includePractices=false&ticket=false`;
    try {
      const er = await fetch(ep, { headers: { ...UA, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
      res.pagesFetched++;
      if (er.ok) {
        const data = await er.json();
        if (Array.isArray(data)) allRaw.push(...data);
      }
    } catch {
      res.notes.push(`Bound chunk failed: ${d0}..${d1}`);
    }
  }

  res.events = parseBoundEventsPayload(allRaw, venues, school, cfg.url);
  res.notes.push(`Bound school=${school.name} raw=${allRaw.length} venues=${venues.length} homeEvents=${res.events.length}`);
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 2: Tabroom (tabroom.com) — Middle & High School Speech & Debate
// ---------------------------------------------------------------------------

export function isTabroomCalendarUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(?:^|\.)tabroom\.com$/i.test(u.hostname) && /^\/index\/(?:index\.mhtml|circuit\/)/i.test(u.pathname);
  } catch {
    return false;
  }
}

export type TabroomListingRow = {
  title: string;
  dateRaw: string;
  eventDate: string;
  city: string;
  region: string;
  country: string;
  url: string;
};

/** Parse the Tabroom upcoming tournament table (pure, network-free). Keeps ONLY in-person ("P") future tournaments. */
export function parseTabroomListingTable(html: string, pageUrl: string, refYear = new Date().getUTCFullYear()): TabroomListingRow[] {
  const $ = cheerio.load(html);
  const out: TabroomListingRow[] = [];
  const today = todayStr();

  $("table tbody tr").each((_, tr) => {
    const tds = $(tr).find("td");
    if (tds.length < 5) return;
    const dateRaw = cleanStr(tds.eq(0).text());
    const linkEl = tds.eq(1).find("a[href]").first();
    const title = cleanStr(linkEl.text() || tds.eq(1).text());
    const href = linkEl.attr("href") || "";
    const city = cleanStr(tds.eq(2).text());
    const stateOrCountry = cleanStr(tds.eq(3).text());
    const mode = cleanStr(tds.eq(4).text()).toUpperCase();

    // Strictly in-person only: Tabroom marks P = In Person, O = Online, H = Hybrid
    if (mode !== "P") return;
    if (!title || !href || !dateRaw) return;
    if (isOnlineOrVirtualEvent(title, "", "", href)) return;

    // Parse "12/12" or "12/9 - 12/12" or "1/15/2027"
    const dm = dateRaw.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
    if (!dm) return;
    const mm = parseInt(dm[1], 10);
    const dd = parseInt(dm[2], 10);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return;
    let yyyy = dm[3] ? (dm[3].length === 2 ? 2000 + parseInt(dm[3], 10) : parseInt(dm[3], 10)) : refYear;
    let iso = `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    // Roll forward by 1 year if month/day is more than 60 days behind today (e.g. Dec listing showing Jan/Feb)
    if (!dm[3] && iso < today) {
      const diffDays = (Date.parse(today) - Date.parse(iso)) / 864e5;
      if (diffDays > 60) {
        yyyy = refYear + 1;
        iso = `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }
    }
    if (isClearlyPast(iso)) return;

    let abs = "";
    try {
      abs = new URL(href, pageUrl).href;
    } catch {
      return;
    }

    // Tabroom column 3 is 2-letter US/CA region or country code
    const region = /^[A-Z]{2}$/.test(stateOrCountry) ? stateOrCountry : "";
    const country = region ? "" : stateOrCountry;

    out.push({ title, dateRaw, eventDate: iso, city, region, country, url: abs });
  });

  return out;
}

/** Parse one Tabroom tournament detail page for venue name, street address (if stated), start time (if stated), country, and contact email. */
export function parseTabroomDetailHtml(html: string, row: TabroomListingRow): ExtractedEvent | null {
  const $ = cheerio.load(html);
  const mainText = cleanStr($(".main").first().text());
  const h5 = cleanStr($("h5").first().text());

  // Drop hybrid/online if invitation text explicitly says online-only
  if (/\b(?:online only|virtual tournament|held online only)\b/i.test(mainText)) return null;

  // Venue from sidebar Locations link (e.g. "Gotham Tech HS", "Jersey Village HS")
  let venue = "";
  const locLink = $('.sidenote a[href*="site_id="], .menu a[href*="site_id="]').first();
  if (locLink.length) venue = cleanStr(locLink.text());

  // Contact email from sidebar
  const mailHref = $('.sidenote a[href^="mailto:"], .menu a[href^="mailto:"]').first().attr("href") || "";
  const contactEmail = mailHref ? mailHref.replace(/^mailto:/i, "").split("?")[0].trim().toLowerCase() : undefined;

  // Parse exact city / region / country from header ("2026 — New York, NY/US")
  let city = row.city;
  let region = row.region;
  let country = row.country;
  const h5m = h5.match(/—\s*([^,]+),\s*([A-Z]{2})\/([A-Z]{2})\b/);
  if (h5m) {
    city = cleanStr(h5m[1]) || city;
    region = h5m[2] || region;
    country = h5m[3] || country;
  }

  // Exact street address only when explicitly written in the invitation text
  const addrMatch = mainText.match(/\b(\d{1,5}(?:-\d{1,5})?\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,5}\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Way|Pkwy|Parkway|Ct|Court|Hwy|Highway|Pl|Place)\.?,\s*[A-Za-z .'-]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?)\b/i);
  const address = addrMatch ? cleanStr(addrMatch[1]) : undefined;

  // Only take a start time if explicitly stated near schedule/round/registration keywords
  const timeHint = mainText.match(/(?:round\s*1|first\s*round|opening\s*ceremony|starts?\s*at|begins?\s*at|check-?in|registration)[^.]{0,60}/i)?.[0] || "";
  const startTime = timeHint ? parseStartTime(timeHint) : "";

  const details = mainText.slice(0, 1200);
  const title = row.title;
  if (isOnlineOrVirtualEvent(title, details, venue, row.url)) return null;

  return {
    title,
    details,
    category: "Sports & Recreation", // Competitive scholastic Speech & Debate tournament
    venue,
    startTime,
    eventDate: row.eventDate,
    city: city || undefined,
    region: region || undefined,
    country: country || undefined,
    address,
    sourceUrl: row.url,
    officialInfoUrl: row.url,
    contactEmail: contactEmail || undefined,
    strategy: "adapter_tabroom",
  };
}

export async function tabroomTournaments(cfg: {
  url?: string;
  html?: string;
  concurrency?: number;
  maxDetails?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const url = cfg.url || "https://www.tabroom.com/index/index.mhtml";
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };

  let html = cfg.html || "";
  if (!html) {
    const r = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(15000) });
    res.pagesFetched++;
    if (!r.ok) {
      res.notes.push(`Tabroom HTTP ${r.status}`);
      return res;
    }
    html = await r.text();
  }

  const rows = parseTabroomListingTable(html, url);
  res.notes.push(`Tabroom in-person future rows: ${rows.length}`);
  const toFetch = cfg.maxDetails ? rows.slice(0, cfg.maxDetails) : rows;

  await pool(toFetch, cfg.concurrency ?? 5, async (row) => {
    if (cfg.deadline && Date.now() > cfg.deadline) return;
    const dr = await fetch(row.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
    res.pagesFetched++;
    if (!dr.ok) return;
    const ev = parseTabroomDetailHtml(await dr.text(), row);
    if (ev) res.events.push(ev);
  });

  res.notes.push(`Tabroom parsed events: ${res.events.length}`);
  return res;
}

// ---------------------------------------------------------------------------
// Adapter 3: US Chess (new.uschess.org/upcoming-tournaments) — Scholastic & Club Chess
// ---------------------------------------------------------------------------

export function isUsChessUpcomingUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(?:^|\.)uschess\.org$/i.test(u.hostname) && /^\/upcoming-tournaments\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}

export type UsChessListingRow = {
  title: string;
  url: string;
  city?: string;
  region?: string;
  listedDate?: string;
  summaryText: string;
};

/** Parse one page of US Chess `/upcoming-tournaments` HTML (pure, network-free). */
export function parseUsChessListingPage(html: string, pageUrl: string): { rows: UsChessListingRow[]; nextUrl: string | null } {
  const $ = cheerio.load(html);
  const rows: UsChessListingRow[] = [];

  $(".views-row").each((_, el) => {
    const $el = $(el);
    const a = $el.find("h2 a[href], h3 a[href], a[href^='/']").first();
    const title = cleanStr(a.text());
    const href = a.attr("href") || "";
    if (!title || !href) return;
    const txt = cleanStr($el.text());

    // Early online filter on listing text
    if (/\b(online\s+(?:chess|tournament|event|rated|blitz|rapid|scholastic|qu[ai]ds?)|lichess\.org|chess\.com|uscf[- ]online|rated online)\b/i.test(`${title} ${txt}`)) {
      return;
    }

    let abs = "";
    try {
      abs = new URL(href, pageUrl).href;
    } catch {
      return;
    }

    // Extract next occurrence date printed on card (e.g. "Tuesday, December 15, 2026")
    const dateMatch = txt.match(/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})\b/);
    let listedDate: string | undefined;
    if (dateMatch) {
      const d = parseHumanDateString(dateMatch[1]);
      if (d) listedDate = d.toISOString().slice(0, 10);
    }

    // Extract "City, State" immediately following title when present (do not swallow trailing weekday name)
    const afterTitle = txt.startsWith(title) ? txt.slice(title.length).trim() : txt;
    const locMatch = afterTitle.match(
      /^([A-Za-z .'-]{2,40}),\s*([A-Z][a-z]+(?:\s+(?!Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday\b)[A-Z][a-z]+)?)\b/
    );

    rows.push({
      title,
      url: abs,
      city: locMatch ? cleanStr(locMatch[1]) : undefined,
      region: locMatch ? cleanStr(locMatch[2]) : undefined,
      listedDate,
      summaryText: txt,
    });
  });

  const nextHref = $('a[rel="next"], .pager__item--next a').first().attr("href") || "";
  let nextUrl: string | null = null;
  if (nextHref) {
    try {
      nextUrl = new URL(nextHref, pageUrl).href;
    } catch {
      nextUrl = null;
    }
  }
  return { rows, nextUrl };
}

/** Parse one US Chess tournament detail page (pure, network-free). */
export function parseUsChessDetailHtml(html: string, row: UsChessListingRow): { event: ExtractedEvent | null; spawn?: SpawnCandidate } {
  const $ = cheerio.load(html);
  const main = $("main").first();
  const mainText = cleanStr(main.text());
  if (!mainText) return { event: null };

  // Explicit US Chess "Online Event: Yes" flag -> strictly skip; strip "Online Event: No" before generic online check
  if (/Online Event:\s*Yes\b/i.test(mainText)) return { event: null };
  const textForOnlineCheck = mainText.replace(/Online Event:\s*No\b/gi, "");

  const title = cleanStr(main.find("h1").first().text()) || row.title;
  if (isOnlineOrVirtualEvent(title, textForOnlineCheck, "", row.url)) return { event: null };

  // Structured address from Drupal `.address` block
  const addressEl = main.find(".address, p.address").first();
  const rawAddress = cleanStr(addressEl.text());

  // Venue name is typically shown in the subtitle right under h1 before date
  let venue = "";
  const venueCandidate = cleanStr(main.find("h2, .field--name-field-site-name, .field--name-field-event-venue").first().text());
  if (venueCandidate && !/^(event overview|organizer overview|sections)/i.test(venueCandidate)) {
    venue = venueCandidate;
  }
  if (!venue) {
    const siteMatch = mainText.match(/\bSite:\s*([^,\n]{3,70})/i);
    if (siteMatch) venue = cleanStr(siteMatch[1]);
  }
  if (/lichess\.org|chess\.com|online/i.test(venue)) return { event: null };

  // Event date: prefer the upcoming listed date from the directory card; fall back to single date on detail page
  let eventDate = row.listedDate || "";
  if (!eventDate) {
    const dm = mainText.match(/\b([A-Z][a-z]+\s+\d{1,2},\s+20\d{2})\b/);
    if (dm) {
      const d = parseHumanDateString(dm[1]);
      if (d) eventDate = d.toISOString().slice(0, 10);
    }
  }
  if (!eventDate || isClearlyPast(eventDate)) return { event: null };

  // Parse confirmed start time from Event Overview (never fabricate)
  const overviewMatch = mainText.match(/Event Overview([\s\S]*?)(?:Address:|Organizer Overview|$)/i);
  const overviewText = cleanStr(overviewMatch ? overviewMatch[1] : mainText.slice(0, 1000));
  const timeBlock =
    overviewText.match(/(?:rounds?|round\s*1|games?\s*start|start\s*time|event\s*1|play\s*begins|registration)[^.]{0,80}/i)?.[0] ||
    overviewText.slice(0, 300);
  const startTime = parseStartTime(timeBlock);

  // Organizer details + optional website spawn
  const orgSection = mainText.match(/Organizer Overview([\s\S]*)$/i)?.[1] || "";
  const phoneMatch = orgSection.match(/Phone:\s*([0-9()\-.\s+]{7,20})/i);
  const webMatch = orgSection.match(/Website:\s*(https?:\/\/[^\s]+)/i);
  const organizerWebsite = webMatch ? webMatch[1].replace(/[.,;)]+$/, "") : undefined;
  const organizerName = cleanStr(orgSection.split(/Email:|Phone:|Website:/i)[0] || "") || undefined;

  let spawn: SpawnCandidate | undefined;
  if (organizerWebsite && !/uschess\.org|facebook|instagram|twitter|x\.com|lichess|chess\.com/i.test(organizerWebsite)) {
    spawn = {
      name: organizerName || venue || title,
      url: organizerWebsite,
      kind: "organizer",
      foundOn: row.url,
      eventTitle: title,
    };
  }

  // Must have at least an address or city+region
  if (!rawAddress && !row.city) return { event: null, spawn };

  const ev: ExtractedEvent = {
    title,
    details: overviewText.slice(0, 1500),
    category: categorizeEvent(title, `chess tournament ${overviewText}`, venue),
    venue,
    startTime,
    eventDate,
    city: row.city || undefined,
    region: row.region || undefined,
    country: rawAddress && /United States/i.test(rawAddress) ? "US" : undefined,
    address: rawAddress || undefined,
    sourceUrl: row.url,
    officialInfoUrl: organizerWebsite || row.url,
    organizerName,
    organizerUrl: organizerWebsite,
    contactPhone: phoneMatch ? cleanStr(phoneMatch[1]) : undefined,
    strategy: "adapter_uschess",
  };
  return { event: ev, spawn };
}

export async function usChessTournaments(cfg: {
  url?: string;
  html?: string;
  maxPages?: number;
  maxDetails?: number;
  concurrency?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const startUrl = cfg.url || "https://new.uschess.org/upcoming-tournaments";
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const maxPages = cfg.maxPages ?? 8;

  const allRows: UsChessListingRow[] = [];
  const seenUrls = new Set<string>();
  let nextUrl: string | null = startUrl;
  let pageNum = 0;

  while (nextUrl && pageNum < maxPages) {
    if (cfg.deadline && Date.now() > cfg.deadline) break;
    let html = "";
    if (pageNum === 0 && cfg.html) {
      html = cfg.html;
    } else {
      const r = await fetch(nextUrl, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(15000) });
      res.pagesFetched++;
      if (!r.ok) break;
      html = await r.text();
    }
    const parsed = parseUsChessListingPage(html, nextUrl);
    for (const row of parsed.rows) {
      if (!seenUrls.has(row.url)) {
        seenUrls.add(row.url);
        allRows.push(row);
      }
    }
    nextUrl = parsed.nextUrl;
    pageNum++;
  }

  res.notes.push(`US Chess listing pages=${pageNum} in-person candidates=${allRows.length}`);
  const toFetch = cfg.maxDetails ? allRows.slice(0, cfg.maxDetails) : allRows;

  await pool(toFetch, cfg.concurrency ?? 5, async (row) => {
    if (cfg.deadline && Date.now() > cfg.deadline) return;
    const r = await fetch(row.url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(12000) });
    res.pagesFetched++;
    if (!r.ok) return;
    const { event, spawn } = parseUsChessDetailHtml(await r.text(), row);
    if (event) res.events.push(event);
    if (spawn) res.spawns.push(spawn);
  });

  res.notes.push(`US Chess parsed events=${res.events.length} spawns=${res.spawns.length}`);
  return res;
}
