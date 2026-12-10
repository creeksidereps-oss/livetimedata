// src/lib/yardsales/saleHouseCrawler.ts
//
// Dedicated crawler for `sale_house_sources` (auction houses & estate sale companies).
// Runs ONLY inside `/api/cron/scrape-yardsales` (never regular `/api/cron/spider-lifecycle`).
//
// Rules enforced:
//  - $0 paid AI spend (zero Gemini / Search Grounding calls).
//  - In-person only: skips online-only / internet-only auctions.
//  - Physical numeric street address required on every listing (never inherits/defaults a city/state).
//  - Real dates only (never defaults to today, never fabricates start times).
//  - Returns ScrapedYardSale[] so caller routes every item through publishEvent({ origin: "yardsale", kind: "sale" }).

import * as cheerio from "cheerio";
import { cleanYardSaleText, absoluteUrl, type ScrapedYardSale } from "@/lib/yardsales/scraper";

export interface SaleHouseSourceRow {
  id: number;
  company_name: string;
  business_type: string;
  schedule_url: string;
  schedule_type: string | null;
  website_url: string | null;
  city_name: string | null;
  admin1: string | null;
  country_code: string | null;
}

const UA = "Mozilla/5.0 (compatible; LiveTimeDataSaleBot/1.0; +https://www.livetimedata.com)";
const STREET_NUM_RE = /\b\d{1,6}\s+[A-Za-z0-9#.'-]{2,}/;
const ONLINE_ONLY_RE = /\b(online[\s-]+only|internet[\s-]+only|virtual\s+auction|online\s+bidding\s+only|shipping\s+only)\b/i;

const MONTH_MAP: Record<string, string> = {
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
  dec: "12", december: "12",
};

function parseIsoDate(raw?: string): { date: string; time?: string } {
  if (!raw) return { date: "" };
  const s = String(raw).trim();
  const isoM = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}):(\d{2}))?/);
  if (isoM) {
    let time: string | undefined;
    if (isoM[2] && isoM[3]) {
      const h = parseInt(isoM[2], 10);
      const min = isoM[3];
      if (h >= 0 && h <= 23 && !(h === 0 && min === "00")) {
        const ampm = h >= 12 ? "PM" : "AM";
        const h12 = h % 12 === 0 ? 12 : h % 12;
        time = `${h12}:${min} ${ampm}`;
      }
    }
    return { date: isoM[1], time };
  }
  return { date: "" };
}

function parseHumanDate(text: string): { date: string; time?: string } {
  if (!text) return { date: "" };
  // Month DD, YYYY (e.g. "Dec 12, 2026" or "December 12, 2026")
  const m1 = text.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i);
  let date = "";
  if (m1) {
    const mon = MONTH_MAP[m1[1].toLowerCase()];
    const day = String(parseInt(m1[2], 10)).padStart(2, "0");
    if (mon) date = `${m1[3]}-${mon}-${day}`;
  } else {
    // MM/DD/YYYY
    const m2 = text.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/);
    if (m2) {
      const mon = parseInt(m2[1], 10);
      const day = parseInt(m2[2], 10);
      if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
        date = `${m2[3]}-${String(mon).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
    }
  }
  if (!date) return { date: "" };

  // Extract explicit time only if clearly stated with AM/PM
  const tM = text.match(/\b(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))\b/i);
  let time: string | undefined;
  if (tM) {
    time = tM[1].replace(/\./g, "").replace(/\s+/g, " ").toUpperCase();
    if (!time.includes(":")) {
      time = time.replace(/^(\d{1,2})\s*(AM|PM)$/, "$1:00 $2");
    }
  }
  return { date, time };
}

function parseUsStreetAddressBlock(text: string): {
  streetAddress: string;
  cityName: string;
  stateName: string;
  postalCode?: string;
} | null {
  // Match e.g. "1234 Main Street, Raleigh, NC 27601" or "850 NC Hwy 22 South, Ramseur, NC 27316"
  const m = text.match(
    /\b(\d{1,6}\s+[A-Za-z0-9#.'\-\/\s]{3,60}?(?:St\.?|Street|Rd\.?|Road|Ave\.?|Avenue|Blvd\.?|Boulevard|Dr\.?|Drive|Ln\.?|Lane|Ct\.?|Court|Cir\.?|Circle|Way|Hwy\.?|Highway|Pkwy\.?|Parkway|Pl\.?|Place|Trl\.?|Trail|Pike|Loop|Sq\.?|Square|Run|Pass|Turnpike|Route|Rt\.?\s*\d+)[A-Za-z0-9#.\-\s]{0,20}),\s*([A-Za-z][A-Za-z .'-]{1,32}),\s*([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?\b/
  );
  if (!m) return null;
  const street = cleanYardSaleText(m[1]);
  if (!STREET_NUM_RE.test(street)) return null;
  return {
    streetAddress: street,
    cityName: cleanYardSaleText(m[2]),
    stateName: m[3].trim(),
    postalCode: m[4]?.trim(),
  };
}

/** Strategy 1: Extract Schema.org JSON-LD Event / SaleEvent items */
function extractFromJsonLd($: cheerio.CheerioAPI, pageUrl: string, companyName: string): ScrapedYardSale[] {
  const results: ScrapedYardSale[] = [];

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    if (!raw || raw.length < 20) return;
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const queue: any[] = [];
    const pushItem = (x: any) => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) x.forEach(pushItem);
      else if (Array.isArray(x["@graph"])) x["@graph"].forEach(pushItem);
      else if (Array.isArray(x.itemListElement)) {
        x.itemListElement.forEach((li: any) => pushItem(li?.item || li));
      } else {
        queue.push(x);
      }
    };
    pushItem(parsed);

    for (const item of queue) {
      const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
      if (!types.some((t: any) => typeof t === "string" && /Event|SaleEvent/i.test(t))) continue;

      // Strictly reject online-only events
      const attendance = String(item.eventAttendanceMode || "");
      if (/OnlineEventAttendanceMode/i.test(attendance)) continue;

      const title = cleanYardSaleText(item.name);
      if (!title || ONLINE_ONLY_RE.test(title)) continue;

      const addr = item.location?.address;
      const streetAddress = cleanYardSaleText(typeof addr === "string" ? "" : addr?.streetAddress);
      const cityName = cleanYardSaleText(typeof addr === "string" ? "" : addr?.addressLocality);
      const stateName = cleanYardSaleText(typeof addr === "string" ? "" : addr?.addressRegion);
      const postalCode = cleanYardSaleText(typeof addr === "string" ? "" : addr?.postalCode);

      if (!streetAddress || !STREET_NUM_RE.test(streetAddress)) continue;
      if (!cityName) continue;

      const { date: startDate, time: startTime } = parseIsoDate(item.startDate);
      if (!startDate) continue;
      const { date: endDate } = parseIsoDate(item.endDate);

      const saleUrl = absoluteUrl(item.url || "", pageUrl) || pageUrl;
      const photoUrl = Array.isArray(item.image)
        ? (typeof item.image[0] === "string" ? item.image[0] : item.image[0]?.url)
        : (typeof item.image === "string" ? item.image : item.image?.url);

      const desc = cleanYardSaleText(item.description).slice(0, 800);
      if (ONLINE_ONLY_RE.test(desc) && !/\b(in-person|on-site|live auction|estate sale)\b/i.test(desc)) continue;

      results.push({
        title,
        url: saleUrl,
        streetAddress,
        cityName,
        stateName,
        postalCode: postalCode || undefined,
        startDate,
        endDate: endDate || undefined,
        startTime,
        description: desc,
        photoUrl: photoUrl ? absoluteUrl(photoUrl, pageUrl) : undefined,
        hostingEntity: cleanYardSaleText(item.organizer?.name) || companyName,
        source: `SaleHouse:${companyName}`,
      });
    }
  });

  return results;
}

/** Strategy 2: Extract HiBid LIVE / WEBCAST auctions ONLY (strictly excludes Internet-Only) */
function extractFromHiBidPage($: cheerio.CheerioAPI, pageUrl: string, companyName: string): ScrapedYardSale[] {
  const results: ScrapedYardSale[] = [];

  // HiBid renders auction cards inside app-auction-header / .auction-header / .card blocks
  $("app-auction-header, .auction-card, .auction-tile, .card").each((_, el) => {
    const card = $(el);
    const text = cleanYardSaleText(card.text());
    if (!text || text.length < 30) return;

    // MUST explicitly be a Live or Webcast auction; reject Internet-Only / Online-Only strictly!
    if (ONLINE_ONLY_RE.test(text) && !/\b(Live\s+Auction|Webcast\s+Auction|Live\s+Webcast|In-Person)\b/i.test(text)) {
      return;
    }
    if (!/\b(Live\s+Auction|Webcast\s+Auction|Live\s+Webcast|In-Person|On-Site)\b/i.test(text)) {
      return;
    }

    const titleEl = card.find("h2 a, h3 a, h4 a, .auction-title a, a[href*='/catalog/']").first();
    const title = cleanYardSaleText(titleEl.text());
    const href = titleEl.attr("href") || card.find("a[href*='/catalog/']").first().attr("href") || "";
    if (!title || !href) return;

    const parsedDate = parseHumanDate(text);
    if (!parsedDate.date) return;

    // Look for Google Maps address link or street address text inside the card
    let addrObj = parseUsStreetAddressBlock(text);
    if (!addrObj) {
      const mapHref = card.find("a[href*='maps.google.com']").first().attr("href") || "";
      const qM = mapHref.match(/[?&]q=([^&]+)/i);
      if (qM) {
        try {
          addrObj = parseUsStreetAddressBlock(decodeURIComponent(qM[1]));
        } catch {}
      }
    }
    if (!addrObj) return;

    const img = card.find("img").first().attr("src") || "";

    results.push({
      title,
      url: absoluteUrl(href, pageUrl),
      streetAddress: addrObj.streetAddress,
      cityName: addrObj.cityName,
      stateName: addrObj.stateName,
      postalCode: addrObj.postalCode,
      startDate: parsedDate.date,
      startTime: parsedDate.time,
      description: text.slice(0, 600),
      photoUrl: img ? absoluteUrl(img, pageUrl) : undefined,
      hostingEntity: companyName,
      source: `SaleHouse:${companyName}`,
    });
  });

  return results;
}

/** Strategy 3: Generic Direct Auction House / Estate Sale Card Extractor (BidWrangler, WordPress, custom HTML) */
function extractFromDirectWebsiteCards($: cheerio.CheerioAPI, pageUrl: string, companyName: string): ScrapedYardSale[] {
  const results: ScrapedYardSale[] = [];
  const seenUrls = new Set<string>();

  const cardSelectors = [
    "article",
    ".auction-item",
    ".auction-card",
    ".auction-listing",
    ".auction-row",
    ".sale-item",
    ".sale-card",
    ".event-item",
    ".tribe-events-calendar-list__event",
    "[class*='auction-']",
    "[class*='sale-']",
  ].join(", ");

  $(cardSelectors).each((_, el) => {
    const card = $(el);
    // Skip giant wrapper containers that hold the whole page
    const text = cleanYardSaleText(card.text());
    if (!text || text.length < 35 || text.length > 2500) return;
    if (ONLINE_ONLY_RE.test(text) && !/\b(live|in-person|on-site|estate sale)\b/i.test(text)) return;

    const parsedDate = parseHumanDate(text);
    if (!parsedDate.date) return;

    const addrObj = parseUsStreetAddressBlock(text);
    if (!addrObj) return;

    const linkEl = card.find("h1 a, h2 a, h3 a, h4 a, a[href*='auction'], a[href*='sale'], a[href*='event']").first();
    const title = cleanYardSaleText(
      linkEl.text() || card.find("h1, h2, h3, h4").first().text()
    );
    if (!title || title.length < 4 || title.length > 180) return;
    if (ONLINE_ONLY_RE.test(title)) return;

    const href = linkEl.attr("href") || "";
    const saleUrl = href ? absoluteUrl(href, pageUrl) : pageUrl;
    const dedupeKey = `${saleUrl}|${parsedDate.date}|${addrObj.streetAddress.toLowerCase()}`;
    if (seenUrls.has(dedupeKey)) return;
    seenUrls.add(dedupeKey);

    const img = card.find("img").first().attr("src") || "";

    results.push({
      title,
      url: saleUrl,
      streetAddress: addrObj.streetAddress,
      cityName: addrObj.cityName,
      stateName: addrObj.stateName,
      postalCode: addrObj.postalCode,
      startDate: parsedDate.date,
      startTime: parsedDate.time,
      description: text.slice(0, 800),
      photoUrl: img && !/^data:/i.test(img) ? absoluteUrl(img, pageUrl) : undefined,
      hostingEntity: companyName,
      source: `SaleHouse:${companyName}`,
    });
  });

  return results;
}

/**
 * Crawl a single `sale_house_sources` schedule URL and return verified in-person sales/auctions.
 * Every returned item has: real title, real date, real numeric physical street address, and real city/state from the listing itself.
 */
export async function crawlSaleHouseSource(source: SaleHouseSourceRow): Promise<{
  ok: boolean;
  status: number;
  sales: ScrapedYardSale[];
  error?: string;
}> {
  try {
    const res = await fetch(source.schedule_url, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      return { ok: false, status: res.status, sales: [], error: `HTTP ${res.status}` };
    }

    const html = await res.text();
    if (/cf-challenge|just a moment|challenge-platform|captcha/i.test(html.slice(0, 5000))) {
      return { ok: false, status: 403, sales: [], error: "Bot-Protected" };
    }

    const $ = cheerio.load(html);
    const pageUrl = res.url || source.schedule_url;
    const isHiBid = /hibid\.com/i.test(pageUrl);

    // 1. Always try Schema.org JSON-LD first (highest accuracy, works on EstateSales.net & many direct sites)
    let sales = extractFromJsonLd($, pageUrl, source.company_name);

    // 2. If HiBid, extract ONLY live/webcast auctions with physical street addresses
    if (sales.length === 0 && isHiBid) {
      sales = extractFromHiBidPage($, pageUrl, source.company_name);
    }

    // 3. Otherwise try direct website auction/sale card extractor
    if (sales.length === 0 && !isHiBid) {
      sales = extractFromDirectWebsiteCards($, pageUrl, source.company_name);
    }

    // Final deduplication within one company page
    const deduped: ScrapedYardSale[] = [];
    const seen = new Set<string>();
    for (const s of sales) {
      const k = `${s.title.toLowerCase()}|${s.startDate}|${(s.streetAddress || "").toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      deduped.push(s);
    }

    return { ok: true, status: res.status, sales: deduped };
  } catch (err: any) {
    return { ok: false, status: 0, sales: [], error: err?.name || err?.message || "Fetch failed" };
  }
}
