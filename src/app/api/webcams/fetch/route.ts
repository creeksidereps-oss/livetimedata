import { NextResponse } from "next/server";
import { sql } from "@vercel/postgres";
import { normalizeAdminRegion } from "@/lib/geoIdentity";

export const runtime = "edge";

async function fetchExactCityCams(
  cityName: string,
  stateFull: string,
  stateCode: string,
  countryName: string,
  limit?: number
): Promise<any[]> {
  if (!cityName) return [];

  const { rows } = await sql`
    SELECT * FROM webcams
    WHERE (
      city_name ILIKE ${cityName}
      OR TRANSLATE(LOWER(city_name), 'áéíóúüñàèìòùâêîôûãõç', 'aeiouunaeiouaeiouaoc')
         = TRANSLATE(LOWER(${cityName}), 'áéíóúüñàèìòùâêîôûãõç', 'aeiouunaeiouaeiouaoc')
    )
      AND status IN ('live', 'approved')
    ORDER BY display_order DESC, view_count DESC
    LIMIT 60
  `;

  const reqFull = stateFull.toLowerCase();
  const reqCode = stateCode.toLowerCase();
  const reqCountry = (countryName || "").trim().toLowerCase();

  const filtered = rows.filter((row: any) => {
    const rowStateRaw = String(row.state_name || "").trim();
    const rowCountryRaw = String(row.country || "").trim();
    const rowStateLower = rowStateRaw.toLowerCase();
    const rowCountryLower = rowCountryRaw.toLowerCase();

    // If the request specifies a state/province, never match rows from a DIFFERENT state.
    if (reqFull) {
      if (rowStateLower) {
        const rowNorm = normalizeAdminRegion(rowStateRaw, rowCountryRaw || countryName);
        const rFull = (rowNorm.fullName || rowStateRaw).toLowerCase();
        const rCode = (rowNorm.code || "").toLowerCase();

        const stateMatches =
          rowStateLower === reqFull ||
          (reqCode && rowStateLower === reqCode) ||
          rFull === reqFull ||
          (reqCode && rCode && rCode === reqCode) ||
          (reqCode && rFull === reqCode) ||
          (rCode && rCode === reqFull);

        if (!stateMatches) {
          // Allow rows where legacy ingestion put the country name into state_name (e.g. 'United Kingdom')
          if (!(reqCountry && rowStateLower === reqCountry)) {
            return false;
          }
        }
      } else if (reqCountry && rowCountryLower && rowCountryLower !== reqCountry) {
        return false;
      }
      return true;
    }

    // No state specified: check country if both are present
    if (reqCountry && rowCountryLower && rowCountryLower !== reqCountry) {
      return false;
    }
    return true;
  });

  return limit ? filtered.slice(0, limit) : filtered;
}

export async function POST(req: Request) {
  try {
    const { cityName, stateName, countryName } = await req.json();

    // The Concentric Circle Fetching Logic
    
    const isKingsMountain = cityName ? cityName.toLowerCase().trim() === 'kings mountain' : false;
    const normRegion = stateName ? normalizeAdminRegion(stateName, countryName) : { fullName: "", code: "" };
    const stateFull = normRegion.fullName || String(stateName || "").trim();
    const stateCode = normRegion.code || "";

    // Priority 1: Exact City Matches FIRST, then State/Region Matches for Row 1
    let exactCityMatches: any[] = [];
    let regional: any[] = [];
    if (cityName) {
      exactCityMatches = await fetchExactCityCams(cityName, stateFull, stateCode, countryName || "", 12);
      regional = [...exactCityMatches];
    }
    
    // Then fill the remaining with state matches ONLY if the city has no exact matches
    if (!isKingsMountain && exactCityMatches.length === 0 && stateFull && regional.length < 24) {
      const needed = 24 - regional.length;
      const { rows: stateRows } = stateCode
        ? await sql`
            SELECT * FROM webcams 
            WHERE (state_name ILIKE ${stateFull} OR state_name ILIKE ${stateCode})
            AND state_name IS NOT NULL AND state_name != ''
            AND city_name NOT ILIKE ${cityName}
            AND status IN ('live', 'approved')
            ORDER BY display_order DESC, view_count DESC LIMIT ${needed}
          `
        : await sql`
            SELECT * FROM webcams 
            WHERE (state_name ILIKE ${stateFull} OR state_name ILIKE ${countryName || ''})
            AND state_name IS NOT NULL AND state_name != ''
            AND city_name NOT ILIKE ${cityName}
            AND status IN ('live', 'approved')
            ORDER BY display_order DESC, view_count DESC LIMIT ${needed}
          `;
      regional = [...regional, ...stateRows];
    }

    // Priority 2: Country Matches for Row 2
    let countryData: any[] = [];
    if (!isKingsMountain && countryName) {
      const { rows } = await sql`
        SELECT * FROM webcams 
        WHERE (country ILIKE ${countryName} AND country IS NOT NULL AND country != '')
        AND status IN ('live', 'approved')
        ORDER BY display_order DESC, view_count DESC LIMIT 24
      `;
      countryData = rows;
    }

    // Build Row 1 (Local Webcams) - Exact matches if available
    let row1 = exactCityMatches.length > 0 ? exactCityMatches : [...regional].slice(0, 12);

    // Fallback for Row 2: Popular Themed Collections if country doesn't have enough
    if (!isKingsMountain && countryData.length < 12) {
      const needed = 12 - countryData.length;
      const { rows: themedCams } = await sql`
        SELECT * FROM webcams 
        WHERE status IN ('live', 'approved') AND kind IN ('beach', 'wildlife', 'airport-cam', 'traffic')
        ORDER BY view_count DESC LIMIT 50
      `;
      const additional = themedCams.filter((r: any) => !countryData.some(g => g.id === r.id)).slice(0, needed);
      countryData = [...countryData, ...additional];
    }

    // Build Row 2 (Country/Themed Grid) - 12 Items Max
    // Filter out items already in Row 1
    let row2 = isKingsMountain ? [] : countryData.filter(r => !row1.some(l => l.id === r.id)).slice(0, 12);
    
    let local = row1;
    regional = row2;

    // Priority 3: Global Most Popular (The 3rd Row)
    const excludedIds = new Set([...local.map((r: any) => r.id), ...(regional.map((r: any) => r.id))]);

    let global: any[] = [];
    
    if (!isKingsMountain) {
      // First: Try to get manually curated 'global-curated' cams specific to this country
      if (countryName) {
        const { rows: countryCurated } = await sql`
          SELECT * FROM webcams 
          WHERE status = 'live' AND kind = 'global-curated' AND country ILIKE ${'%' + countryName + '%'}
          ORDER BY id DESC LIMIT 24
        `;
        global = countryCurated.filter((r: any) => !excludedIds.has(r.id)).slice(0, 12);
      }
      
      // Fallback 1: Try to get manually curated 'global-curated' cams from anywhere
      if (global.length < 12) {
        const { rows: generalCurated } = await sql`
          SELECT * FROM webcams 
          WHERE status = 'live' AND kind = 'global-curated'
          ORDER BY id DESC LIMIT 36
        `;
        const needed = 12 - global.length;
        const additional = generalCurated
          .filter((r: any) => !excludedIds.has(r.id) && !global.some(g => g.id === r.id))
          .slice(0, needed);
        global = [...global, ...additional];
      }

      // Fallback 2: Fill the rest with the most popular global cams
      if (global.length < 12) {
        const needed = 12 - global.length;
        const { rows: popularGlobal } = await sql`
          SELECT * FROM webcams 
          WHERE status = 'live'
          ORDER BY view_count DESC LIMIT 50
        `;
        const additional = popularGlobal
          .filter((r: any) => !excludedIds.has(r.id) && !global.some(g => g.id === r.id))
          .slice(0, needed);
        global = [...global, ...additional];
      }
    }

    // Premium 360 Tour for this specific city
    const { rows: tourRows } = await sql`
      SELECT * FROM webcams 
      WHERE city_name ILIKE ${cityName} AND kind = '360_tour' AND status = 'live'
      ORDER BY id DESC LIMIT 1
    `;
    const featuredTour = tourRows.length > 0 ? tourRows[0] : null;

    // Right Rail Cams (wildlife-cam, weather-cam, etc.)
    // Fetch exact city webcams first (respecting state/country boundaries so same-name cities in other states never leak).
    let rightRailCams: any[] = [];
    if (cityName) {
      rightRailCams = await fetchExactCityCams(cityName, stateFull, stateCode, countryName || "");
    }

    // Smart Lazy Loading Scraper:
    // If the city has fewer than 5 webcams, check when it was last scraped.
    // If never scraped OR last scrape was >= 7 days ago, trigger the live scraper automatically!
    if (!isKingsMountain && rightRailCams.length < 5 && cityName) {
      try {
        const { rows: scrapeCheck } = await sql`
          SELECT MAX(created_at) as last_scraped 
          FROM webcams 
          WHERE city_name ILIKE ${cityName}
        `;
        const lastScraped = scrapeCheck[0]?.last_scraped;
        let shouldScrape = false;

        if (!lastScraped) {
          shouldScrape = true;
        } else {
          const daysSinceScrape = (Date.now() - new Date(lastScraped).getTime()) / (1000 * 60 * 60 * 24);
          if (daysSinceScrape >= 7) {
            shouldScrape = true;
          }
        }

        if (shouldScrape) {
          const scraperUrl = new URL('/api/admin/scraper/webcams', req.url);
          const scrapeRes = await fetch(scraperUrl.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cityName, stateName: stateFull || stateName })
          });
          if (scrapeRes.ok) {
            const newlyScraped = await fetchExactCityCams(cityName, stateFull, stateCode, countryName || "");
            if (newlyScraped.length > 0) {
              rightRailCams = newlyScraped;
              if (local.length === 0) local = newlyScraped.slice(0, 12);
            }
          }
        }
      } catch (err) {
        console.error("Auto-scrape failed during webcam fetch:", err);
      }
    }

    // Fallback to state/region or country ONLY when the city has zero webcams of its own.
    // As soon as 1+ webcams exist for this city, the fallback is automatically disabled.
    if (!isKingsMountain && rightRailCams.length === 0 && (stateFull || countryName)) {
      if (stateFull) {
        const { rows: stateFallbacks } = stateCode
          ? await sql`
              SELECT * FROM webcams 
              WHERE (state_name ILIKE ${stateFull} OR state_name ILIKE ${stateCode})
                AND status IN ('live', 'approved')
              ORDER BY display_order DESC, view_count DESC
              LIMIT 24
            `
          : await sql`
              SELECT * FROM webcams 
              WHERE (state_name ILIKE ${stateFull} OR state_name ILIKE ${countryName || ''})
                AND status IN ('live', 'approved')
              ORDER BY display_order DESC, view_count DESC
              LIMIT 24
            `;
        rightRailCams = stateFallbacks;
      }
      if (rightRailCams.length === 0 && countryName) {
        const { rows: countryFallbacks } = await sql`
          SELECT * FROM webcams 
          WHERE country ILIKE ${countryName} AND status IN ('live', 'approved')
          ORDER BY display_order DESC, view_count DESC
          LIMIT 24
        `;
        rightRailCams = countryFallbacks;
      }
    }

    // Filter out useless "current time" livestreams and deduplicate webcams
    const filterAndDedupeCams = (cams: any[]) => {
      const seenStreams = new Set<string>();
      const seenTitles = new Set<string>();
      const result: any[] = [];

      for (const c of cams) {
        if (!c) continue;
        const t = (c.title || "").toLowerCase().trim();
        if (t.includes("what time is it") || t.includes("current time in") || t.includes("current time")) {
          continue;
        }

        // Extract clean key from YouTube embed or image URL
        let streamKey = "";
        const embed = c.embed_url || "";
        const ytMatch = embed.match(/(?:youtube\.com\/embed\/|youtu\.be\/|v=)([^?&]+)/i);
        if (ytMatch) {
          streamKey = `yt:${ytMatch[1].toLowerCase()}`;
        } else if (c.embed_url) {
          streamKey = c.embed_url.trim().toLowerCase();
        } else if (c.image_url) {
          streamKey = c.image_url.trim().toLowerCase();
        }

        if (streamKey && seenStreams.has(streamKey)) {
          continue;
        }
        if (t && seenTitles.has(t)) {
          continue;
        }

        if (streamKey) seenStreams.add(streamKey);
        if (t) seenTitles.add(t);
        result.push(c);
      }
      return result;
    };

    return NextResponse.json({ 
      ok: true, 
      local: filterAndDedupeCams(local), 
      regional: filterAndDedupeCams(regional), 
      global: filterAndDedupeCams(global), 
      featuredTour, 
      rightRailCams: filterAndDedupeCams(rightRailCams) 
    });
  } catch (error: any) {
    console.error("Webcam Fetch Error:", error);
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
}
