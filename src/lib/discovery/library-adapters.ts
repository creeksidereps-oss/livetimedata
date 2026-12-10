// src/lib/discovery/library-adapters.ts
//
// Reusable, $0 plain-HTTP adapters for public library & municipal calendar platforms:
//   1. Springshare LibCal (`libcal_calendar`)
//      - Powers hundreds of US public & academic libraries (25+ systems in NC alone).
//      - Paginates `/ajax/calendar/list?c={calId}&date=0000-00-00&perpage=100&page={p}`.
//      - Reads branch street addresses from the library's own linked website (or explicit cfg.branches).
//   2. LibraryMarket LibraryCalendar (`librarycalendar`)
//      - Powers public libraries nationwide (`*.librarycalendar.com` / Drupal `lc_event`).
//      - Reads structured branch addresses directly from the page's `.field--name-field-lc-address` blocks,
//        then fetches `/events/feed/json` (in-person only, filtering out `online_address`).
//   3. CivicPlus Calendar (`civicplus_calendar`)
//      - Powers municipal & county libraries (`Calendar.aspx?CID=...`).
//      - Fetches `/common/modules/iCalendar/iCalendar.aspx?catID={CID}&feed=calendar` and parses via parseICalEvents.
//   4. Google Calendar Embed (`google_calendar_embed`)
//      - Extracts public `src=` calendar IDs from Google Calendar embed URLs or iframes (ignoring holiday calendars)
//        and fetches `https://calendar.google.com/calendar/ical/{id}/public/basic.ics`.
//   5. BiblioCommons (`bibliocommons_events`)
//      - Powers major metro library systems (`*.bibliocommons.com/v2/events`).
//      - Paginates `https://gateway.bibliocommons.com/v2/libraries/{slug}/events` with full branch addresses & lat/lon.
//
// Strict rules enforced across all adapters (GEMINI.md):
//   - $0 plain HTTP only (no AI, no Google Grounding, no headless browser).
//   - Current & future events only (eventDate >= today).
//   - In-person only (drops online/virtual/Zoom/Webex programs).
//   - Location Integrity: NEVER defaults city/state/country; branch addresses come strictly from the source's own
//     feed or the library's own published website.
//   - True information only: never fabricates start times, dates, venues, or descriptions.

import * as cheerio from "cheerio";
import type { ExtractedEvent } from "@/lib/events/crawl/types";
import {
  categorizeEvent,
  cleanHtmlEntitiesAndTags,
  cleanStr,
  isClearlyPast,
  isNonEventTitle,
  isOnlineOrVirtualEvent,
  joinAddress,
  parseStartTime,
  toNum,
} from "@/lib/events/crawl/helpers";
import { parseICalEvents } from "@/lib/events/crawl/parsers";
import { looksLikeStreetAddress, normalizeVenueName } from "@/lib/events/crawl/venueLocation";
import type { AdapterResult } from "./adapters";

const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

export interface LibraryBranchAddress {
  branchId?: string;
  name: string;
  street?: string;
  city?: string;
  region?: string;
  postal?: string;
  country?: string;
  address: string;
  lat?: number;
  lon?: number;
  url?: string;
}

/** Library administrative/closure titles that are not public programs/events. */
const LIBRARY_ADMIN_NOISE_RE =
  /\b(library closed|libraries closed|all branches closed|closed for|holiday closing|holiday closure|staff development day|in-?service day|system maintenance|catalog maintenance|board of trustees meeting|library board meeting|friends of the library board)\b/i;

function todayIso(tz = "America/New_York"): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function addMonthsIso(baseIso: string, months: number): string {
  const [y, m, d] = baseIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1 + months, d || 1));
  return dt.toISOString().slice(0, 10);
}

/** Format "HH:MM" or "HH:MM:SS" 24-hour local time into "h:mm AM/PM". Returns "" for 00:00:00 (unstated/midnight). */
function format24hTime(hhmm: string): string {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return "";
  const h = parseInt(m[1], 10);
  const min = m[2];
  if (h === 0 && min === "00") return ""; // midnight placeholder on all-day / unstated time
  if (h > 23) return "";
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${min} ${ap}`;
}

/** Parse a US/standard postal address string like "201 N Tradd St, Statesville, NC 28677" into parts. */
export function parsePostalAddressLine(raw: string): Omit<LibraryBranchAddress, "name"> | null {
  const clean = cleanStr(raw).replace(/\s+/g, " ").trim();
  if (!looksLikeStreetAddress(clean)) return null;

  // Match "Street, City, ST 12345" or "Street City, ST 12345"
  const withComma = clean.match(/^(.+?),\s*([A-Za-z][A-Za-z .'-]{1,35}),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)?(?:\s*,?\s*(US|USA|United States))?$/i);
  if (withComma) {
    const street = withComma[1].trim();
    const city = withComma[2].trim();
    const region = withComma[3].toUpperCase();
    const postal = (withComma[4] || "").trim();
    return {
      street,
      city,
      region,
      postal: postal || undefined,
      country: "US",
      address: joinAddress(street, city, [region, postal].filter(Boolean).join(" ")),
    };
  }

  // Match "304 South Main Street Mooresville, NC 28115" (no comma between street suffix and city)
  const noComma = clean.match(
    /^(\d{1,5}\s+[A-Za-z0-9 .'-]{2,45}?\s+(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Ln|Lane|Ct|Court|Way|Hwy|Highway|Pkwy|Parkway|Pl|Place|Cir|Circle|Trl|Trail|Sq|Square)\.?)\s+([A-Za-z][A-Za-z .'-]{1,30}),\s*([A-Z]{2})\s*(\d{5}(?:-\d{4})?)?$/i
  );
  if (noComma) {
    const street = noComma[1].trim();
    const city = noComma[2].trim();
    const region = noComma[3].toUpperCase();
    const postal = (noComma[4] || "").trim();
    return {
      street,
      city,
      region,
      postal: postal || undefined,
      country: "US",
      address: joinAddress(street, city, [region, postal].filter(Boolean).join(" ")),
    };
  }

  return null;
}

/**
 * Extract branch addresses stated directly on a library's own HTML page (e.g. footer blocks, locations table).
 * Associates each found street address with its nearest heading/strong label or city name.
 */
export function extractBranchAddressesFromHtml(html: string): LibraryBranchAddress[] {
  if (!html) return [];
  const $ = cheerio.load(html);
  const out: LibraryBranchAddress[] = [];
  const seenAddr = new Set<string>();

  const add = (name: string, parts: Omit<LibraryBranchAddress, "name">, branchId?: string) => {
    const key = parts.address.toLowerCase();
    if (seenAddr.has(key)) return;
    seenAddr.add(key);
    out.push({ branchId, name: cleanStr(name) || parts.city || "Library", ...parts });
  };

  // Build optional Drupal LibraryCalendar branch ID -> branch name lookup from selector buttons/options
  const lcBranchNameById = new Map<string, string>();
  $("select option[value], button[data-branch], a[data-branch], [data-branch-id]").each((_, el) => {
    const $el = $(el);
    const id = ($el.attr("value") || $el.attr("data-branch") || $el.attr("data-branch-id") || "").trim();
    const txt = cleanStr($el.text());
    if (/^\d+$/.test(id) && txt && txt.length >= 2 && txt.length <= 80 && !/^(all|any|select)/i.test(txt) && !lcBranchNameById.has(id)) {
      lcBranchNameById.set(id, txt);
    }
  });

  // 1. LibraryCalendar / Drupal structured `.field--name-field-lc-address` blocks
  $(".field--name-field-lc-address, .address[translate='no']").each((_, el) => {
    const $el = $(el);
    const street = cleanStr($el.find(".address-line1").first().text());
    const city = cleanStr($el.find(".locality").first().text());
    const region = cleanStr($el.find(".administrative-area").first().text());
    const postal = cleanStr($el.find(".postal-code").first().text());
    const country = cleanStr($el.find(".country").first().text());
    if (!street || !city) return;

    const branchBox = $el.closest("[data-branch]");
    const branchId = branchBox.attr("data-branch")?.trim() || undefined;
    const label =
      (branchId && lcBranchNameById.get(branchId)) ||
      cleanStr($el.closest("[data-branch-name]").attr("data-branch-name")) ||
      cleanStr(branchBox.find("h1, h2, h3, h4, .field--name-name, .lc-branch-title").first().text()) ||
      city;

    add(
      label,
      {
        street,
        city,
        region: region || undefined,
        postal: postal || undefined,
        country: /united states/i.test(country) ? "US" : country || undefined,
        address: joinAddress(street, city, [region, postal].filter(Boolean).join(" ")),
      },
      branchId
    );
  });

  // 2. General HTML text blocks containing street + City, ST ZIP (e.g. CivicPlus footers, Iredell homepage)
  if (!out.length) {
    const addrRe =
      /\b\d{1,5}\s+[A-Za-z0-9 .'-]{2,45}?\s+(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Ln|Lane|Ct|Court|Way|Hwy|Highway|Pkwy|Parkway|Pl|Place|Cir|Circle|Trl|Trail|Sq|Square)\.?,?\s+[A-Za-z][A-Za-z .'-]{1,30},\s*[A-Z]{2}\s*\d{5}(?:-\d{4})?\b/gi;

    $("li, p, div, address, section, td").each((_, el) => {
      const $el = $(el);
      if ($el.children("div, section, table, ul, ol").length > 2) return;
      const clone = $el.clone();
      clone.find("br").replaceWith(", ");
      const txt = cleanStr(clone.text());
      if (txt.length > 350) return;
      const matches = txt.match(addrRe);
      if (!matches) return;
      for (const m of matches) {
        const parsed = parsePostalAddressLine(m);
        if (!parsed) continue;
        // Try to find a nearby heading/strong/prev-sibling/prev-li label for the branch name
        const ownLabel = cleanStr($el.find("strong, b, h2, h3, h4").first().text());
        const prevLabel = cleanStr($el.prev().find("strong, b, h2, h3, h4").first().text() || $el.prev("h2, h3, h4, p").text());
        const prevLiLabel = cleanStr($el.closest("li").prev("li").find("strong, b, h2, h3, h4").first().text());
        const parentLabel = cleanStr($el.closest("ol, ul, section, .col, .widgetBody").find("h2, h3, h4, strong").first().text());
        const validLabel = (s: string) => s && s.length >= 3 && s.length <= 80 && !/\d{5}/.test(s) && !/phone|hours|monday|tues|wed|thurs|friday|contact/i.test(s);
        let label = [ownLabel, prevLabel, prevLiLabel, parentLabel].find(validLabel) || "";
        if (!label && parsed.city) label = `${parsed.city} Library`;
        add(label, parsed);
      }
    });
  }

  return out;
}

/** Match an event's branch / campus name to a known branch address for that library system. */
export function matchLibraryBranch(
  branchText: string | undefined,
  branches: LibraryBranchAddress[],
  extraHint?: string
): LibraryBranchAddress | null {
  if (!branches.length) return null;
  if (branches.length === 1 && !branchText) return branches[0];

  const hay = normalizeVenueName([branchText, extraHint].filter(Boolean).join(" "));
  if (!hay) return branches.length === 1 ? branches[0] : null;

  // 1. Exact or token match on branch name
  for (const b of branches) {
    const bn = normalizeVenueName(b.name);
    if (!bn) continue;
    if (hay === bn || hay.includes(bn) || bn.includes(hay)) return b;
  }

  // 2. Match by distinctive branch keyword or city name (e.g., "Troutman Branch Library" -> city "Troutman", "West Branch" -> "West")
  for (const b of branches) {
    const cityNorm = normalizeVenueName(b.city);
    if (cityNorm && cityNorm.length >= 4 && hay.includes(cityNorm)) {
      // If multiple branches share the same city (e.g. Mooresville Main vs West Branch), require branch qualifier match first
      const sameCity = branches.filter((x) => normalizeVenueName(x.city) === cityNorm);
      if (sameCity.length === 1) return b;
    }
  }

  // 3. Token overlap score (handles "West Branch" vs "Mooresville Public Library West Branch", "Main Library" vs "Main")
  const stop = new Set(["library", "public", "county", "branch", "regional", "system", "programs", "events", "room", "meeting", "community"]);
  const hayTokens = hay.split(" ").filter((t) => t.length >= 3 && !stop.has(t));
  let best: LibraryBranchAddress | null = null;
  let bestScore = 0;
  for (const b of branches) {
    const bTokens = normalizeVenueName(`${b.name} ${b.street || ""} ${b.city || ""}`)
      .split(" ")
      .filter((t) => t.length >= 3 && !stop.has(t));
    let score = 0;
    for (const t of hayTokens) {
      if (bTokens.includes(t)) score++;
    }
    // Bonus for "main" matching Main / headquarters street
    if (/\bmain\b/.test(hay) && /\bmain\b/i.test(`${b.name} ${b.street || ""}`)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = b;
    }
  }

  return bestScore > 0 ? best : null;
}

/** Pick an accurate LiveTimeData category for a public library program (never "Nightlife & Social"). */
function categorizeLibraryEvent(title: string, details: string, rawCategories?: string, audience?: string): string {
  const combined = `${title} ${rawCategories || ""} ${audience || ""}`;
  if (/\b(story\s*time|storytime|toddler|babies|baby|preschool|lapsit|kids|children|lego|teen|tweens?|youth|family|pokemon|pok[eé]mon|anime|minecraft|homeschool)\b/i.test(combined)) {
    return "Kids & Family";
  }
  if (/\b(book\s*club|book\s*group|book\s*lovers|reading\s*group|author\s*talk|poetry|writer|writing\s*group|literacy)\b/i.test(combined)) {
    return "Education & Workshops";
  }
  if (/\b(craft|knit|crochet|yarn|needle|quilting|sewing|paint|watercolor|art|music|concert|movie|film|cinema|theater|theatre)\b/i.test(combined)) {
    return "Arts & Culture";
  }
  if (/\b(computer|tech|excel|workshop|class|resume|job|genealogy|esl|english|citizenship|tax|tutor|homework|stem|coding|code\s*club)\b/i.test(combined)) {
    return "Education & Workshops";
  }
  if (/\b(yoga|tai\s*chi|walking|fitness|health|meditation|wellness)\b/i.test(combined)) {
    return "Health & Wellness";
  }
  if (/\b(chess|mahjong|mah\s*jongg|board\s*game|bridge|scrabble|trivia|bingo|game\s*night|gaming|club)\b/i.test(combined)) {
    return "Community & Civic";
  }
  const fallback = categorizeEvent(title, details, "Public Library");
  return fallback === "Nightlife & Social" ? "Community & Civic" : fallback;
}

// ---------------------------------------------------------------------------
// 1. Springshare LibCal Adapter (`libcal_calendar`)
// ---------------------------------------------------------------------------

export function isLibCalSite(url: string, html?: string): boolean {
  if (/\.libcal\.com(\/|$)/i.test(url) || /\/libcal\./i.test(url) || /^https?:\/\/libcal\./i.test(url)) return true;
  if (html && /static-assets-[a-z-]+\.libcal\.com|LibCal_public\.min\.css|springy\.libcal/i.test(html)) return true;
  return false;
}

/** Find the library's main website origin linked from a LibCal header/nav (so we can read its published branch addresses). */
function findParentLibraryHomeFromLibCal(html: string, libcalOrigin: string): string | null {
  const $ = cheerio.load(html);
  const candidates: string[] = [];
  $("header a[href], nav a[href], .s-lc-public-header a[href], .breadcrumb a[href], footer a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (!/^https?:\/\//i.test(href)) return;
    try {
      const u = new URL(href);
      if (u.origin === libcalOrigin) return;
      if (/libcal\.com|springshare\.com|libguides\.com|google\.|facebook\.|instagram\.|twitter\.|youtube\.|x\.com|linkedin\.|vimeo\.|addthis/i.test(u.hostname)) return;
      candidates.push(u.origin);
    } catch { /* ignore */ }
  });
  return candidates[0] || null;
}

export async function libcalEvents(cfg: {
  url: string;
  html?: string;
  calendarId?: number | string;
  monthsAhead?: number;
  deadline?: number;
  parentSiteUrl?: string;
  branches?: LibraryBranchAddress[];
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let origin = "";
  let calId = cfg.calendarId !== undefined ? String(cfg.calendarId) : "-1";
  try {
    const u = new URL(cfg.url);
    origin = u.origin;
    const qpCid = u.searchParams.get("cid") || u.searchParams.get("cal_id") || u.searchParams.get("c");
    if (cfg.calendarId === undefined && qpCid && /^-?\d+$/.test(qpCid)) {
      // Prefer -1 (all public calendars on the system) unless the URL explicitly isolates a single calendar on api3.libcal.com
      if (/api\d*\.libcal\.com/i.test(u.hostname)) calId = qpCid;
    }
  } catch {
    res.notes.push("invalid LibCal URL");
    return res;
  }

  // 1. Discover branch street addresses from cfg.branches, the LibCal page itself, or the linked library website
  let branches: LibraryBranchAddress[] = cfg.branches ? [...cfg.branches] : [];
  if (!branches.length) {
    let pageHtml = cfg.html || "";
    if (!pageHtml) {
      const homeR = await fetch(origin, { headers: UA, signal: AbortSignal.timeout(12000) }).catch(() => null);
      if (homeR && homeR.ok) {
        res.pagesFetched++;
        pageHtml = await homeR.text();
      }
    }
    branches = extractBranchAddressesFromHtml(pageHtml);
    if (!branches.length) {
      const parentUrl = cfg.parentSiteUrl || findParentLibraryHomeFromLibCal(pageHtml, origin);
      if (parentUrl) {
        const pR = await fetch(parentUrl, { headers: UA, signal: AbortSignal.timeout(12000) }).catch(() => null);
        if (pR && pR.ok) {
          res.pagesFetched++;
          const pHtml = await pR.text();
          branches = extractBranchAddressesFromHtml(pHtml);
          if (branches.length) res.notes.push(`discovered ${branches.length} branch addresses from ${parentUrl}`);
        }
      }
    }
  }

  const today = todayIso();
  const maxDate = addMonthsIso(today, cfg.monthsAhead ?? 6);
  const perPage = 100;
  let page = 1;
  let totalExpected = Infinity;
  const seenIds = new Set<string>();

  while (page <= 30) {
    if (cfg.deadline && Date.now() > cfg.deadline) {
      res.notes.push(`stopped at page ${page} due to deadline`);
      break;
    }
    const apiUrl = `${origin}/ajax/calendar/list?c=${encodeURIComponent(calId)}&date=0000-00-00&perpage=${perPage}&page=${page}`;
    const r = await fetch(apiUrl, {
      headers: { ...UA, Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    res.pagesFetched++;
    if (!r || !r.ok) {
      res.notes.push(`LibCal API page ${page} returned ${r?.status ?? "fetch_error"}`);
      break;
    }
    const json: any = await r.json().catch(() => null);
    const items: any[] = Array.isArray(json?.results) ? json.results : [];
    if (!items.length) break;
    if (typeof json.total_results === "number") totalExpected = json.total_results;

    let hitBeyondHorizon = false;
    for (const item of items) {
      const key = `${item.id || ""}_${item.startdt || item.ymd || ""}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key);

      const title = cleanHtmlEntitiesAndTags(item.title || "");
      if (!title || isNonEventTitle(title) || LIBRARY_ADMIN_NOISE_RE.test(title)) continue;

      // Strict In-Person Only enforcement
      const details = cleanHtmlEntitiesAndTags(item.shortdesc || item.description || "");
      const campus = cleanStr(item.campus || "");
      const room = cleanStr(item.location || "");
      const calName = cleanStr(item.calendar || "");
      if (item.online_event === true || isOnlineOrVirtualEvent(title, details, `${campus} ${room} ${calName}`, item.url)) {
        continue;
      }

      // Parse date (prefer startdt "YYYY-MM-DD HH:MM:SS", else ymd "YYYYMMDD")
      let eventDate = "";
      if (typeof item.startdt === "string" && /^\d{4}-\d{2}-\d{2}/.test(item.startdt)) {
        eventDate = item.startdt.slice(0, 10);
      } else if (typeof item.ymd === "string" && /^\d{8}$/.test(item.ymd)) {
        eventDate = `${item.ymd.slice(0, 4)}-${item.ymd.slice(4, 6)}-${item.ymd.slice(6, 8)}`;
      }
      if (!eventDate || eventDate < today || isClearlyPast(eventDate)) continue;
      if (eventDate > maxDate) {
        hitBeyondHorizon = true;
        continue;
      }

      // Parse start time (never fabricate)
      let startTime = "";
      if (item.all_day === true) {
        startTime = "All Day";
      } else if (typeof item.start === "string" && item.start.trim()) {
        startTime = parseStartTime(item.start) || cleanStr(item.start);
      } else if (typeof item.startdt === "string" && item.startdt.length >= 16) {
        startTime = format24hTime(item.startdt.slice(11, 16));
      }

      // Resolve branch address strictly from the system's verified branch list (zero guessing!)
      const branchMatch = matchLibraryBranch(campus || calName, branches, room);
      const venueName = campus || (room && !/^(meeting room|program room|storytime room|community room|auditorium)$/i.test(room) ? room : "") || branchMatch?.name || calName;
      const fullVenue = room && venueName && !venueName.toLowerCase().includes(room.toLowerCase()) ? `${venueName} - ${room}` : venueName;

      const rawCats = Array.isArray(item.categories_arr)
        ? item.categories_arr.map((c: any) => c?.name).filter(Boolean).join(", ")
        : String(item.categories || "");
      const rawAud = Array.isArray(item.audiences)
        ? item.audiences.map((a: any) => a?.name).filter(Boolean).join(", ")
        : "";

      res.events.push({
        title,
        details,
        category: categorizeLibraryEvent(title, details, rawCats, rawAud),
        venue: fullVenue,
        startTime,
        eventDate,
        city: branchMatch?.city,
        region: branchMatch?.region,
        country: branchMatch?.country,
        address: branchMatch?.address,
        lat: branchMatch?.lat,
        lon: branchMatch?.lon,
        sourceUrl: origin,
        officialInfoUrl: typeof item.url === "string" && item.url.startsWith("http") ? item.url : origin,
        eventFlyerUrl: typeof item.featured_image === "string" && /^https?:\/\//i.test(item.featured_image) ? item.featured_image : undefined,
        organizerName: campus || calName || undefined,
        strategy: "adapter_libcal",
        locationProvenance: branchMatch ? "venue_site" : undefined,
      });
    }

    if (hitBeyondHorizon || page * perPage >= totalExpected || items.length < perPage) break;
    page++;
  }

  res.notes.push(`LibCal extracted ${res.events.length} upcoming in-person events (${branches.length} branches mapped)`);
  return res;
}

// ---------------------------------------------------------------------------
// 2. LibraryMarket LibraryCalendar Adapter (`librarycalendar`)
// ---------------------------------------------------------------------------

export function isLibraryCalendarSite(url: string, html?: string): boolean {
  if (/\.librarycalendar\.com(\/|$)/i.test(url)) return true;
  if (html && /field--name-field-lc-address|lc-branch-selector|lc_calendar_embed|\/events\/feed\/json/i.test(html)) return true;
  return false;
}

export async function libraryCalendarEvents(cfg: {
  url: string;
  html?: string;
  monthsAhead?: number;
  deadline?: number;
  branches?: LibraryBranchAddress[];
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let origin = "";
  try {
    origin = new URL(cfg.url).origin;
  } catch {
    res.notes.push("invalid LibraryCalendar URL");
    return res;
  }

  // 1. Extract structured branch addresses directly from LibraryCalendar's built-in branch selector HTML
  let branches: LibraryBranchAddress[] = cfg.branches ? [...cfg.branches] : [];
  let pageHtml = cfg.html || "";
  if (!pageHtml) {
    const r = await fetch(`${origin}/events/upcoming`, { headers: UA, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (r && r.ok) {
      res.pagesFetched++;
      pageHtml = await r.text();
    }
  }
  if (!branches.length && pageHtml) {
    branches = extractBranchAddressesFromHtml(pageHtml);
    if (branches.length) res.notes.push(`discovered ${branches.length} structured LibraryCalendar branches from page HTML`);
  }
  // Extract library system name from page <title> (e.g. "Upcoming Events | Mooresville Public Library" -> "Mooresville Public Library")
  let systemName = "";
  if (pageHtml) {
    const $p = cheerio.load(pageHtml);
    const titleParts = cleanStr($p("title").first().text()).split(/\s*[|\-–—]\s*/).map((s) => s.trim()).filter(Boolean);
    systemName = titleParts.find((p) => /library|libraries/i.test(p)) || (titleParts.length > 1 ? titleParts[titleParts.length - 1] : "");
  }

  // 2. Fetch the official JSON feed (`/events/feed/json`)
  const feedUrl = `${origin}/events/feed/json`;
  const r = await fetch(feedUrl, {
    headers: { ...UA, Accept: "application/json" },
    signal: AbortSignal.timeout(25000),
  }).catch(() => null);
  res.pagesFetched++;

  if (!r || !r.ok) {
    res.notes.push(`LibraryCalendar JSON feed returned ${r?.status ?? "fetch_error"}`);
    return res;
  }

  const items: any = await r.json().catch(() => null);
  if (!Array.isArray(items)) {
    res.notes.push("LibraryCalendar JSON feed did not return an array");
    return res;
  }

  const today = todayIso();
  const maxDate = addMonthsIso(today, cfg.monthsAhead ?? 6);
  const seen = new Set<string>();

  for (const item of items) {
    if (item.public === false || item.published === false) continue;
    const title = cleanHtmlEntitiesAndTags(item.title || "");
    if (!title || isNonEventTitle(title) || LIBRARY_ADMIN_NOISE_RE.test(title)) continue;

    const details = cleanHtmlEntitiesAndTags(item.description || "");
    const branchVals = item.branch && typeof item.branch === "object" ? Object.values(item.branch).map(String) : [];
    const roomVals = item.room && typeof item.room === "object" ? Object.values(item.room).map(String) : [];
    const branchLabel = branchVals.join(", ");
    const roomLabel = roomVals.join(", ");

    // Strict In-Person Only enforcement
    if (
      (typeof item.online_address === "string" && item.online_address.trim().length > 0) ||
      /\b(online|virtual|zoom|webinar)\b/i.test(branchLabel) ||
      isOnlineOrVirtualEvent(title, details, `${branchLabel} ${roomLabel}`, item.url)
    ) {
      continue;
    }

    // Parse start_date ("YYYY-MM-DD HH:MM:SS")
    const rawStart = String(item.start_date || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(rawStart)) continue;
    const eventDate = rawStart.slice(0, 10);
    if (eventDate < today || isClearlyPast(eventDate) || eventDate > maxDate) continue;

    const startTime = rawStart.length >= 16 ? format24hTime(rawStart.slice(11, 16)) : "";

    const rawProg = item.program_type && typeof item.program_type === "object" ? Object.values(item.program_type).join(", ") : "";
    const rawAge = item.age_group && typeof item.age_group === "object" ? Object.values(item.age_group).join(", ") : "";
    const category = categorizeLibraryEvent(title, details, rawProg, rawAge);
    const officialInfoUrl = typeof item.url === "string" && item.url.startsWith("http") ? item.url : `${origin}/events/upcoming`;
    const flyer = typeof item.image === "string" && /^https?:\/\//i.test(item.image) ? item.image : undefined;
    const contactEmail = typeof item.contact_email === "string" && item.contact_email.includes("@") ? item.contact_email.trim() : undefined;
    const contactPhone = typeof item.contact_phone === "string" && item.contact_phone.trim() ? item.contact_phone.trim() : undefined;

    // Determine physical branch targets
    let targets: { venue: string; addr: LibraryBranchAddress | null; provenance: "event" | "venue_site" }[] = [];
    const qualifyBranch = (bName: string) => {
      if (!bName) return systemName;
      if (!systemName) return bName;
      const bn = bName.toLowerCase();
      const sn = systemName.toLowerCase();
      if (bn.includes(sn) || sn.includes(bn)) return bName;
      if (/^(main|west|east|north|south|central|downtown)\b/i.test(bName) && !/public library|county library/i.test(bName)) {
        return `${systemName} - ${bName}`;
      }
      return bName;
    };

    // Case A: Off-site event with explicit offsite_address in the JSON (often multi-line: "Venue\nStreet\nCity, ST ZIP\nUnited States")
    if (item.offsite_address && typeof item.offsite_address === "string" && item.offsite_address.trim()) {
      const rawLines = item.offsite_address
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .split(/\r?\n/)
        .map((l: string) => cleanStr(l))
        .filter((l: string) => l && !/^united states$/i.test(l));
      let offVenue = branchLabel && !/^off\s*site$/i.test(branchLabel) ? branchLabel : "";
      const addrLines = [...rawLines];
      if (addrLines.length >= 2 && !/^\d/.test(addrLines[0])) {
        if (!offVenue) offVenue = addrLines.shift()!;
        else addrLines.shift();
      }
      const joinedAddr = addrLines.join(", ");
      const parsed = parsePostalAddressLine(joinedAddr);
      targets.push({
        venue: offVenue || joinedAddr.split(",")[0],
        addr: parsed ? { name: offVenue || "Off Site", ...parsed } : { name: offVenue || "Off Site", address: joinedAddr },
        provenance: "event",
      });
    } else if (/^(both|all)\s+locations?$/i.test(branchLabel) && branches.length > 0 && branches.length <= 4) {
      // Case B: Explicitly held at all branches (e.g. Mooresville "Both Locations") -> emit one row per verified branch
      for (const b of branches) {
        targets.push({ venue: qualifyBranch(b.name), addr: b, provenance: "venue_site" });
      }
    } else {
      // Case C: Standard branch event -> match exact Drupal branchId first, then branch label
      const branchKeys = item.branch && typeof item.branch === "object" ? Object.keys(item.branch) : [];
      const matchedById = branchKeys.length ? branches.find((b) => b.branchId && branchKeys.includes(b.branchId)) || null : null;
      const matched = matchedById || matchLibraryBranch(branchLabel, branches, roomLabel);
      const baseVenue = qualifyBranch(branchLabel || matched?.name || "");
      const venue = roomLabel && baseVenue && !baseVenue.toLowerCase().includes(roomLabel.toLowerCase()) ? `${baseVenue} - ${roomLabel}` : baseVenue || roomLabel;
      targets.push({ venue, addr: matched, provenance: "venue_site" });
    }

    for (const t of targets) {
      const dedupeKey = `${item.id || title}|${eventDate}|${startTime}|${t.venue}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      res.events.push({
        title,
        details,
        category,
        venue: t.venue,
        startTime,
        eventDate,
        city: t.addr?.city,
        region: t.addr?.region,
        country: t.addr?.country,
        address: t.addr?.address,
        lat: t.addr?.lat,
        lon: t.addr?.lon,
        sourceUrl: feedUrl,
        officialInfoUrl,
        eventFlyerUrl: flyer,
        contactEmail,
        contactPhone,
        strategy: "adapter_librarycalendar",
        locationProvenance: t.addr ? t.provenance : undefined,
      });
    }
  }

  res.notes.push(`LibraryCalendar extracted ${res.events.length} upcoming in-person events (${branches.length} branches mapped)`);
  return res;
}

// ---------------------------------------------------------------------------
// 3. CivicPlus Calendar Adapter (`civicplus_calendar`)
// ---------------------------------------------------------------------------

export function isCivicPlusCalendarUrl(url: string, html?: string): boolean {
  if (/\/calendar\.aspx\b/i.test(url)) return true;
  if (html && /\/common\/modules\/iCalendar\/iCalendar\.aspx|RSSFeed\.aspx\?ModID=58|cp-Calendar/i.test(html)) return true;
  return false;
}

export async function civicPlusLibraryEvents(cfg: {
  url: string;
  html?: string;
  cid?: string;
  branches?: LibraryBranchAddress[];
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let origin = "";
  let cid = cfg.cid || "";
  try {
    const u = new URL(cfg.url);
    origin = u.origin;
    if (!cid) {
      cid = u.searchParams.get("CID") || u.searchParams.get("cid") || u.searchParams.get("catID") || "";
    }
  } catch {
    res.notes.push("invalid CivicPlus URL");
    return res;
  }

  let pageHtml = cfg.html || "";
  if (!cid || !cfg.branches?.length) {
    if (!pageHtml) {
      const r = await fetch(cfg.url, { headers: UA, signal: AbortSignal.timeout(12000) }).catch(() => null);
      if (r && r.ok) {
        res.pagesFetched++;
        pageHtml = await r.text();
      }
    }
    if (!cid && pageHtml) {
      const m = pageHtml.match(/(?:iCalendar\.aspx\?[^"']*catID=|Calendar\.aspx\?[^"']*CID=|RSSFeed\.aspx\?ModID=58&(?:amp;)?CID=)(\d+)/i);
      if (m) cid = m[1];
    }
  }

  if (!cid) {
    res.notes.push("could not determine CivicPlus calendar CID");
    return res;
  }

  const branches = cfg.branches?.length ? cfg.branches : extractBranchAddressesFromHtml(pageHtml);
  const icalUrl = `${origin}/common/modules/iCalendar/iCalendar.aspx?catID=${encodeURIComponent(cid)}&feed=calendar`;
  const r = await fetch(icalUrl, {
    headers: { ...UA, Accept: "text/calendar,*/*;q=0.5" },
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  res.pagesFetched++;

  if (!r || !r.ok) {
    res.notes.push(`CivicPlus iCal returned ${r?.status ?? "fetch_error"}`);
    return res;
  }
  const ics = await r.text();
  if (!/BEGIN:VCALENDAR/i.test(ics)) {
    res.notes.push("CivicPlus response was not valid VCALENDAR");
    return res;
  }

  const parsed = parseICalEvents(ics, icalUrl);
  for (const ev of parsed) {
    if (LIBRARY_ADMIN_NOISE_RE.test(ev.title)) continue;
    if (!ev.address && !ev.city && branches.length) {
      const matched = matchLibraryBranch(ev.venue, branches, ev.details);
      if (matched) {
        ev.city = matched.city;
        ev.region = matched.region;
        ev.country = matched.country;
        ev.address = matched.address;
        ev.locationProvenance = "venue_site";
        if (!ev.venue) ev.venue = matched.name;
      }
    }
    ev.category = categorizeLibraryEvent(ev.title, ev.details, ev.category);
    ev.strategy = "adapter_civicplus";
    res.events.push(ev);
  }

  res.notes.push(`CivicPlus iCal (CID=${cid}) extracted ${res.events.length} upcoming in-person events`);
  return res;
}

// ---------------------------------------------------------------------------
// 4. Google Calendar Embed Adapter (`google_calendar_embed`)
// ---------------------------------------------------------------------------

/** Decode public Google Calendar IDs from embed URLs or iframe HTML (skipping holiday/contact calendars). */
export function extractGoogleCalendarIds(url: string, html?: string): string[] {
  const urls: string[] = [];
  if (/calendar\.google\.com\/calendar\/embed/i.test(url)) urls.push(url);
  if (html) {
    for (const m of html.matchAll(/https?:\/\/calendar\.google\.com\/calendar\/embed\?[^"'\s<>]+/gi)) {
      urls.push(m[0].replace(/&amp;/g, "&").replace(/&#038;/g, "&"));
    }
  }
  const ids = new Set<string>();
  for (const raw of urls) {
    try {
      const u = new URL(raw);
      for (const s of u.searchParams.getAll("src")) {
        let decoded = s.trim();
        // Google Calendar embed `src=` is often URL-safe base64 without padding (unless it already contains `@`)
        if (decoded && !decoded.includes("@")) {
          try {
            const b64 = decoded.replace(/-/g, "+").replace(/_/g, "/");
            const candidate = Buffer.from(b64, "base64").toString("utf8").trim();
            if (candidate.includes("@")) decoded = candidate;
          } catch { /* keep as-is */ }
        }
        if (!decoded.includes("@")) continue;
        if (/holiday@group\.v\.calendar\.google\.com|contacts@group\.v\.calendar\.google\.com/i.test(decoded)) continue;
        ids.add(decoded);
      }
    } catch { /* ignore */ }
  }
  return [...ids];
}

export async function googleCalendarEmbedEvents(cfg: {
  url: string;
  html?: string;
  calendarIds?: string[];
  branches?: LibraryBranchAddress[];
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  let pageHtml = cfg.html || "";
  if (!pageHtml && !/calendar\.google\.com/i.test(cfg.url) && !cfg.calendarIds?.length) {
    const r = await fetch(cfg.url, { headers: UA, signal: AbortSignal.timeout(12000) }).catch(() => null);
    if (r && r.ok) {
      res.pagesFetched++;
      pageHtml = await r.text();
    }
  }

  const ids = cfg.calendarIds?.length ? cfg.calendarIds : extractGoogleCalendarIds(cfg.url, pageHtml);
  if (!ids.length) {
    res.notes.push("no public Google Calendar IDs found");
    return res;
  }

  const branches = cfg.branches?.length ? cfg.branches : extractBranchAddressesFromHtml(pageHtml);
  const seen = new Set<string>();

  for (const calId of ids) {
    const icsUrl = `https://calendar.google.com/calendar/ical/${encodeURIComponent(calId)}/public/basic.ics`;
    const r = await fetch(icsUrl, {
      headers: { ...UA, Accept: "text/calendar,*/*;q=0.5" },
      signal: AbortSignal.timeout(20000),
    }).catch(() => null);
    res.pagesFetched++;
    if (!r || !r.ok) {
      res.notes.push(`Google iCal ${calId} returned ${r?.status ?? "fetch_error"}`);
      continue;
    }
    const ics = await r.text();
    if (!/BEGIN:VCALENDAR/i.test(ics)) continue;

    const parsed = parseICalEvents(ics, icsUrl);
    for (const ev of parsed) {
      if (LIBRARY_ADMIN_NOISE_RE.test(ev.title)) continue;
      if (!ev.address && !ev.city && branches.length) {
        const matched = matchLibraryBranch(ev.venue, branches, ev.details);
        if (matched) {
          ev.city = matched.city;
          ev.region = matched.region;
          ev.country = matched.country;
          ev.address = matched.address;
          ev.locationProvenance = "venue_site";
          if (!ev.venue) ev.venue = matched.name;
        }
      }
      const key = `${ev.title}|${ev.eventDate}|${ev.startTime}|${ev.venue}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ev.category = categorizeLibraryEvent(ev.title, ev.details, ev.category);
      ev.strategy = "adapter_google_calendar";
      res.events.push(ev);
    }
  }

  res.notes.push(`Google Calendar (${ids.length} feeds) extracted ${res.events.length} upcoming in-person events`);
  return res;
}

// ---------------------------------------------------------------------------
// 5. BiblioCommons Events Adapter (`bibliocommons_events`)
// ---------------------------------------------------------------------------

export function extractBiblioCommonsSlug(url: string): string | null {
  const m = url.match(/^https?:\/\/([a-z0-9-]+)\.bibliocommons\.com\/v2\/events/i);
  return m ? m[1].toLowerCase() : null;
}

export async function biblioCommonsEvents(cfg: {
  url: string;
  slug?: string;
  monthsAhead?: number;
  deadline?: number;
}): Promise<AdapterResult> {
  const res: AdapterResult = { events: [], spawns: [], notes: [], pagesFetched: 0, ongoing: [] };
  const slug = cfg.slug || extractBiblioCommonsSlug(cfg.url);
  if (!slug) {
    res.notes.push("could not determine BiblioCommons library slug");
    return res;
  }

  const today = todayIso();
  const maxDate = addMonthsIso(today, cfg.monthsAhead ?? 3);
  const limit = 50;
  let page = 1;
  let totalPages = 1;
  const seen = new Set<string>();

  while (page <= totalPages && page <= 40) {
    if (cfg.deadline && Date.now() > cfg.deadline) {
      res.notes.push(`BiblioCommons stopped at page ${page} due to deadline`);
      break;
    }
    const apiUrl = `https://gateway.bibliocommons.com/v2/libraries/${encodeURIComponent(slug)}/events?page=${page}&limit=${limit}`;
    const r = await fetch(apiUrl, {
      headers: { ...UA, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    res.pagesFetched++;
    if (!r || !r.ok) {
      res.notes.push(`BiblioCommons API page ${page} returned ${r?.status ?? "fetch_error"}`);
      break;
    }
    const json: any = await r.json().catch(() => null);
    const itemIds: string[] = Array.isArray(json?.events?.items) ? json.events.items : [];
    if (!itemIds.length) break;
    totalPages = Number(json?.events?.pagination?.pages || 1);

    const eventsMap = json?.entities?.events || {};
    const locationsMap = json?.entities?.locations || {};
    const nonBranchMap = json?.entities?.nonBranchLocations || {};
    const imagesMap = json?.entities?.images || {};

    let allPastHorizon = true;
    for (const id of itemIds) {
      if (seen.has(id)) continue;
      seen.add(id);

      const ev = eventsMap[id];
      const def = ev?.definition;
      if (!def || def.isCancelled) continue;

      const title = cleanHtmlEntitiesAndTags(def.title || "");
      if (!title || isNonEventTitle(title) || LIBRARY_ADMIN_NOISE_RE.test(title)) continue;

      const details = cleanHtmlEntitiesAndTags(def.description || "");
      const startRaw = String(def.start || "");
      if (!/^\d{4}-\d{2}-\d{2}/.test(startRaw)) continue;
      const eventDate = startRaw.slice(0, 10);
      if (eventDate <= maxDate) allPastHorizon = false;
      if (eventDate < today || isClearlyPast(eventDate) || eventDate > maxDate) continue;

      // Resolve branch or non-branch physical location
      const loc = def.branchLocationId ? locationsMap[def.branchLocationId] : def.nonBranchLocationId ? nonBranchMap[def.nonBranchLocationId] : null;
      const venueName = cleanStr(loc?.name || "");

      // Strict In-Person Only enforcement
      if (
        def.isVirtual ||
        def.isOnline ||
        !loc ||
        /\b(online|virtual|zoom|webinar)\b/i.test(venueName) ||
        isOnlineOrVirtualEvent(title, details, venueName)
      ) {
        continue;
      }

      const startTime = startRaw.length >= 16 ? format24hTime(startRaw.slice(11, 16)) : "";
      const addrObj = loc.address || {};
      const street = cleanStr([addrObj.number, addrObj.street].filter(Boolean).join(" "));
      const city = cleanStr(addrObj.city || "");
      const region = cleanStr(addrObj.state || "");
      const zip = cleanStr(addrObj.zip || "");
      const country = cleanStr(addrObj.country || "");
      const address = joinAddress(street, city, [region, zip].filter(Boolean).join(" "));
      const lat = toNum(loc?.mapLocation?.centrePoint?.lat);
      const lon = toNum(loc?.mapLocation?.centrePoint?.lng);
      const phone = Array.isArray(loc.branchContacts) ? loc.branchContacts.find((c: any) => c.contactType === "phone")?.value : undefined;
      const imgObj = def.featuredImageId ? imagesMap[def.featuredImageId] : null;
      const flyer = imgObj?.url || imgObj?.original || undefined;

      res.events.push({
        title,
        details,
        category: categorizeLibraryEvent(title, details),
        venue: venueName,
        venueUrl: typeof loc.webUrl === "string" ? loc.webUrl : undefined,
        startTime,
        eventDate,
        city: city || undefined,
        region: region || undefined,
        country: country || undefined,
        address: address || undefined,
        lat,
        lon,
        contactPhone: phone || undefined,
        sourceUrl: `https://${slug}.bibliocommons.com/v2/events`,
        officialInfoUrl: `https://${slug}.bibliocommons.com/events/${id}`,
        eventFlyerUrl: typeof flyer === "string" && /^https?:\/\//i.test(flyer) ? flyer : undefined,
        strategy: "adapter_bibliocommons",
        locationProvenance: "event",
      });
    }

    if (allPastHorizon || itemIds.length < limit) break;
    page++;
  }

  res.notes.push(`BiblioCommons (${slug}) extracted ${res.events.length} upcoming in-person events across ${page} page(s)`);
  return res;
}
