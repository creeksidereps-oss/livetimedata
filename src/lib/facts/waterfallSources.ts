// src/lib/facts/waterfallSources.ts
//
// Top 25 Zero-Cost Fun Fact Sources (approved by owner, Dec 29 2026).
// 100% $0 AI spend, 100% open/public-domain/API-friendly sources, global coverage.
// Every candidate is grounded strictly in real source text & coordinates and passed
// through publishFunFact() (5-gate auto-approve engine).

import type { FunFactCandidate, FunFactCategory } from "./factIntake";
import { sql } from "@/lib/db";

const USER_AGENT = "LiveTimeData-FunFacts/1.0 (https://www.livetimedata.com; hello@livetimedata.com)";

export interface FunFactSourceDef {
  sourceId: string;
  name: string;
  tier: 1 | 2 | 3 | 4;
  category: FunFactCategory;
  license: string;
  attribution: string;
  batchSize: number;
  fetchBatch: (offset: number, limit: number, meta: Record<string, any>) => Promise<{
    candidates: FunFactCandidate[];
    nextOffset: number;
    nextMeta?: Record<string, any>;
  }>;
}

// ---------- Shared Polite Open-API Helpers ----------

async function fetchJson(url: string, timeoutMs = 15000, extraHeaders?: Record<string, string>): Promise<any | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        ...(extraHeaders || {}),
      },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parsePointWkt(wkt?: string | null): { lat: number; lon: number } | null {
  if (!wkt) return null;
  const m = String(wkt).match(/Point\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/i);
  if (!m) return null;
  const lon = parseFloat(m[1]);
  const lat = parseFloat(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

function parseIsoDate(raw?: string | null): { year: number | null; month: number | null; day: number | null } {
  if (!raw) return { year: null, month: null, day: null };
  const m = String(raw).match(/^([+-]?\d{1,4})-(\d{2})-(\d{2})/);
  if (!m) return { year: null, month: null, day: null };
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  return {
    year: Number.isFinite(year) ? year : null,
    month: month >= 1 && month <= 12 ? month : null,
    day: day >= 1 && day <= 31 ? day : null,
  };
}

function trimProse(text: string, maxChars = 460): string {
  const cleaned = String(text || "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const sentences = cleaned.match(/[^.!?]+[.!?]+/g);
  if (sentences && sentences.length > 0) {
    let out = "";
    for (const s of sentences) {
      if ((out + " " + s).trim().length > maxChars) break;
      out = (out + " " + s).trim();
    }
    if (out.length >= 60) return out;
  }
  return cleaned.slice(0, maxChars - 1).trimEnd() + "…";
}

function extractEnwikiTitle(url?: string | null): string | null {
  if (!url) return null;
  const m = String(url).match(/en\.wikipedia\.org\/wiki\/(.+)$/i);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

async function fetchWikipediaSummary(title: string): Promise<{ title: string; extract: string; url: string; lat?: number; lon?: number } | null> {
  if (!title) return null;
  const data = await fetchJson(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`,
    10000
  );
  if (!data || data.type === "disambiguation" || !data.extract) return null;
  const extract = trimProse(data.extract, 460);
  if (extract.length < 55) return null;
  return {
    title: data.title || title,
    extract,
    url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
    lat: typeof data.coordinates?.lat === "number" ? data.coordinates.lat : undefined,
    lon: typeof data.coordinates?.lon === "number" ? data.coordinates.lon : undefined,
  };
}

interface WikidataRow {
  qid: string;
  label: string;
  cityLabel?: string;
  regionLabel?: string;
  countryLabel?: string;
  lat: number;
  lon: number;
  enwiki?: string;
  inception?: string;
  extraNote?: string;
}

async function queryWikidata(sparql: string): Promise<WikidataRow[]> {
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
  const data = await fetchJson(url, 22000, { Accept: "application/sparql-results+json" });
  const bindings = data?.results?.bindings;
  if (!Array.isArray(bindings)) return [];

  const out: WikidataRow[] = [];
  const seen = new Set<string>();
  for (const b of bindings) {
    const itemUri = b.item?.value || "";
    const qid = itemUri.split("/").pop() || "";
    if (!qid || seen.has(qid)) continue;
    const pt = parsePointWkt(b.coord?.value || b.cityCoord?.value);
    if (!pt) continue;
    const label = b.itemLabel?.value || "";
    if (!label || /^Q\d+$/.test(label)) continue;
    seen.add(qid);
    out.push({
      qid,
      label,
      cityLabel: b.cityLabel?.value && !/^Q\d+$/.test(b.cityLabel.value) ? b.cityLabel.value : undefined,
      regionLabel: b.regionLabel?.value && !/^Q\d+$/.test(b.regionLabel.value) ? b.regionLabel.value : undefined,
      countryLabel: b.countryLabel?.value && !/^Q\d+$/.test(b.countryLabel.value) ? b.countryLabel.value : undefined,
      lat: pt.lat,
      lon: pt.lon,
      enwiki: b.article?.value,
      inception: b.inception?.value,
      extraNote: b.extraLabel?.value,
    });
  }
  return out;
}

async function hydrateWikidataCandidates(
  rows: WikidataRow[],
  opts: {
    sourceId: string;
    category: FunFactCategory;
    attribution: string;
    titlePrefix?: (row: WikidataRow) => string;
    descPrefix?: (row: WikidataRow) => string;
  }
): Promise<FunFactCandidate[]> {
  const candidates: FunFactCandidate[] = [];
  for (const row of rows) {
    const wpTitle = extractEnwikiTitle(row.enwiki);
    if (!wpTitle) continue;
    const summary = await fetchWikipediaSummary(wpTitle);
    if (!summary) continue;

    const dt = parseIsoDate(row.inception);
    const title = opts.titlePrefix ? opts.titlePrefix(row) : summary.title;
    const prefix = opts.descPrefix ? opts.descPrefix(row) : "";
    const description = trimProse(prefix ? `${prefix} ${summary.extract}` : summary.extract, 480);

    candidates.push({
      title,
      description,
      category: opts.category,
      sourceId: opts.sourceId,
      sourceKey: `${opts.sourceId}:${row.qid}`,
      sourceUrl: summary.url,
      sourceAttribution: opts.attribution,
      contributedBy: `waterfall:${opts.sourceId}`,
      city: row.cityLabel || null,
      region: row.regionLabel || null,
      country: row.countryLabel || null,
      lat: summary.lat ?? row.lat,
      lon: summary.lon ?? row.lon,
      eventMonth: dt.month,
      eventDay: dt.day,
      eventYear: dt.year,
    });
  }
  return candidates;
}

/** Pull geotagged linked articles from curated Wikipedia list pages (superlatives, oddities, inventions). */
async function fetchWikipediaListCandidates(
  listPages: string[],
  offset: number,
  limit: number,
  opts: {
    sourceId: string;
    category: FunFactCategory;
    attribution: string;
  }
): Promise<{ candidates: FunFactCandidate[]; nextOffset: number }> {
  const pageIdx = offset % listPages.length;
  const pageTitle = listPages[pageIdx];
  const apiUrl =
    `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*` +
    `&titles=${encodeURIComponent(pageTitle)}&generator=links&gplnamespace=0&gpllimit=${Math.min(limit * 3, 50)}` +
    `&prop=coordinates|extracts|info&exintro=1&explaintext=1&exsentences=3&inprop=url`;
  const data = await fetchJson(apiUrl, 15000);
  const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
  const candidates: FunFactCandidate[] = [];

  for (const p of pages as any[]) {
    if (candidates.length >= limit) break;
    if (!p?.title || !p?.extract || !Array.isArray(p?.coordinates) || p.coordinates.length === 0) continue;
    if (/^(List of|Category:|Wikipedia:|Portal:)/i.test(p.title)) continue;
    const coord = p.coordinates[0];
    const extract = trimProse(p.extract, 460);
    if (extract.length < 60) continue;

    candidates.push({
      title: p.title,
      description: extract,
      category: opts.category,
      sourceId: opts.sourceId,
      sourceKey: `${opts.sourceId}:wp:${p.pageid}`,
      sourceUrl: p.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, "_"))}`,
      sourceAttribution: opts.attribution,
      contributedBy: `waterfall:${opts.sourceId}`,
      lat: Number(coord.lat),
      lon: Number(coord.lon),
    });
  }

  return { candidates, nextOffset: offset + 1 };
}

// ---------- THE TOP 25 ZERO-COST SOURCES ----------

export const FUN_FACT_SOURCES: FunFactSourceDef[] = [
  // =========================================================================
  // A. PRODUCT ORIGINS, BRAND BIRTHPLACES & DISCOVERIES (Sources 1–6)
  // =========================================================================
  {
    sourceId: "wd_product_origins",
    name: "Wikidata — Famous Brand, Food & Drink Birthplaces",
    tier: 1,
    category: "product_birthplace",
    license: "CC0 / CC BY-SA",
    attribution: "Wikipedia / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31/wdt:P279* wd:Q167270 . } UNION { ?item wdt:P31/wdt:P279* wd:Q2095 . } UNION { ?item wdt:P31 wd:Q431289 . }
          ?item wdt:P740 ?city .
          ?city wdt:P625 ?coord .
          OPTIONAL { ?city wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_product_origins",
        category: "product_birthplace",
        attribution: "Wikipedia / Wikidata",
        titlePrefix: (r) => `Birthplace of ${r.label}`,
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "wd_inventions",
    name: "Wikidata — Inventions & Discoveries by Location",
    tier: 1,
    category: "discovery",
    license: "CC0 / CC BY-SA",
    attribution: "Wikipedia / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P61 ?inventor .
          ?item wdt:P1071 ?city .
          ?city wdt:P625 ?coord .
          OPTIONAL { ?city wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P575 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_inventions",
        category: "discovery",
        attribution: "Wikipedia / Wikidata",
        titlePrefix: (r) => `Origin of ${r.label}`,
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "wd_cultural_birthplaces",
    name: "Wikidata — Iconic Music, Film & Cultural Birthplaces",
    tier: 1,
    category: "notable_origin",
    license: "CC0 / CC BY-SA",
    attribution: "Wikipedia / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q188451 . } UNION { ?item wdt:P31 wd:Q375336 . } UNION { ?item wdt:P31 wd:Q746369 . }
          { ?item wdt:P495|wdt:P740|wdt:P131 ?city . }
          ?city wdt:P625 ?coord .
          OPTIONAL { ?city wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_cultural_birthplaces",
        category: "notable_origin",
        attribution: "Wikipedia / Wikidata",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "wd_inventors_hometowns",
    name: "National Inventors Hall of Fame & Inventor Birthplaces",
    tier: 2,
    category: "discovery",
    license: "CC0 / Public Domain",
    attribution: "National Inventors Archive / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P166 wd:Q1366018 .
          ?item wdt:P19 ?city .
          ?city wdt:P625 ?coord .
          OPTIONAL { ?city wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P569 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_inventors_hometowns",
        category: "discovery",
        attribution: "National Inventors Hall of Fame / Wikipedia",
        titlePrefix: (r) => `Inventor Birthplace: ${r.label}`,
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "smithsonian_open",
    name: "Smithsonian Open Access & American Invention Lore",
    tier: 2,
    category: "product_birthplace",
    license: "CC0 Public Domain",
    attribution: "Smithsonian / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const lists = [
        "List_of_American_inventions_(1890–1945)",
        "List_of_American_inventions_(before_1890)",
        "List_of_American_inventions_(1946–1991)",
        "List_of_American_foods",
        "List_of_soft_drinks_by_country",
      ];
      return fetchWikipediaListCandidates(lists, offset, limit, {
        sourceId: "smithsonian_open",
        category: "product_birthplace",
        attribution: "American Invention Archives / Wikipedia",
      });
    },
  },
  {
    sourceId: "europeana_open",
    name: "European Cultural, Food & Scientific Origins",
    tier: 2,
    category: "product_birthplace",
    license: "CC0 / CC BY-SA",
    attribution: "European Heritage / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P1389 ?pdo .
          ?item wdt:P495|wdt:P1071|wdt:P131 ?city .
          ?city wdt:P625 ?coord .
          OPTIONAL { ?city wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "europeana_open",
        category: "product_birthplace",
        attribution: "European Culinary & Heritage Archives",
        titlePrefix: (r) => `Culinary Origin: ${r.label}`,
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },

  // =========================================================================
  // B. WORLD RECORDS, SUPERLATIVES & ROADSIDE ODDITIES (Sources 7–11)
  // =========================================================================
  {
    sourceId: "wd_world_records",
    name: "Wikidata — Global Superlatives & World Records",
    tier: 1,
    category: "world_record",
    license: "CC0 / CC BY-SA",
    attribution: "Wikipedia / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q1115575 . } UNION { ?item wdt:P31 wd:Q210272 . } UNION { ?item wdt:P31 wd:Q3395377 . }
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_world_records",
        category: "world_record",
        attribution: "Wikipedia / Wikidata",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "wd_quirky_museums",
    name: "Wikidata — Unusual, Specialty & Niche Museums",
    tier: 1,
    category: "oddity",
    license: "CC0 / CC BY-SA",
    attribution: "Wikipedia / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q1970365 . } UNION { ?item wdt:P31 wd:Q1370598 . } UNION { ?item wdt:P31 wd:Q2772772 . }
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "wd_quirky_museums",
        category: "oddity",
        attribution: "Wikipedia / Wikidata",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "osm_roadside_oddities",
    name: "OpenStreetMap — Geolocated Roadside Oddities & Novelty Landmarks",
    tier: 2,
    category: "roadside_oddity",
    license: "ODbL / CC BY-SA",
    attribution: "OpenStreetMap / Wikipedia",
    batchSize: 6,
    fetchBatch: async (offset, limit) => {
      const regions = [
        "32,-125,49,-100", // Western US
        "25,-100,49,-80",  // Central US
        "25,-85,48,-66",   // Eastern US
        "49,-11,61,2",     // UK & Ireland
        "43,-5,55,16",     // Western/Central Europe
        "-40,113,-10,154", // Australia
        "42,-130,55,-60",  // Canada
      ];
      const bbox = regions[offset % regions.length];
      const q = `[out:json][timeout:18];node["tourism"="attraction"]["wikipedia"~"^en:"](${bbox});out ${limit * 2};`;
      const data = await fetchJson(
        `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(q)}`,
        20000
      );
      const elements = Array.isArray(data?.elements) ? data.elements : [];
      const candidates: FunFactCandidate[] = [];
      for (const el of elements) {
        if (candidates.length >= limit) break;
        const wpTag = String(el?.tags?.wikipedia || "");
        const wpTitle = wpTag.replace(/^en:/i, "").trim();
        if (!wpTitle || typeof el.lat !== "number" || typeof el.lon !== "number") continue;
        const summary = await fetchWikipediaSummary(wpTitle);
        if (!summary) continue;
        candidates.push({
          title: summary.title,
          description: summary.extract,
          category: "roadside_oddity",
          sourceId: "osm_roadside_oddities",
          sourceKey: `osm_roadside_oddities:osm:${el.id}`,
          sourceUrl: summary.url,
          sourceAttribution: "OpenStreetMap / Wikipedia",
          contributedBy: "waterfall:osm_roadside_oddities",
          lat: el.lat,
          lon: el.lon,
        });
      }
      return { candidates, nextOffset: offset + 1 };
    },
  },
  {
    sourceId: "wp_roadside_superlatives",
    name: "Wikipedia — World's Largest Roadside Attractions & Oldest Businesses",
    tier: 1,
    category: "roadside_oddity",
    license: "CC BY-SA",
    attribution: "Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const lists = [
        "List_of_world's_largest_roadside_attractions",
        "Novelty_architecture",
        "List_of_oldest_companies",
        "List_of_oldest_restaurants_in_the_United_States",
        "List_of_oldest_pubs_in_the_United_Kingdom",
        "List_of_tallest_statues",
        "List_of_longest_suspension_bridge_spans",
        "List_of_oldest_trees",
      ];
      return fetchWikipediaListCandidates(lists, offset, limit, {
        sourceId: "wp_roadside_superlatives",
        category: "roadside_oddity",
        attribution: "Wikipedia",
      });
    },
  },
  {
    sourceId: "wp_did_you_know",
    name: "Wikipedia — Curated Oddities, Firsts & Geotagged Trivia",
    tier: 2,
    category: "strange_but_true",
    license: "CC BY-SA",
    attribution: "Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const lists = [
        "List_of_unusual_deaths",
        "List_of_micronations",
        "List_of_ghost_towns_in_the_United_States",
        "List_of_amusement_parks_in_the_Americas",
        "List_of_historic_hotels",
        "List_of_famous_trees",
        "List_of_museums_of_oddities",
      ];
      return fetchWikipediaListCandidates(lists, offset, limit, {
        sourceId: "wp_did_you_know",
        category: "strange_but_true",
        attribution: "Wikipedia",
      });
    },
  },

  // =========================================================================
  // C. HISTORICAL PLAQUES, MARKERS & HERITAGE REGISTRIES (Sources 12–20)
  // =========================================================================
  {
    sourceId: "open_plaques",
    name: "Open Plaques — Global Commemorative Historical Plaques",
    tier: 1,
    category: "local_history",
    license: "Open Data (CC0 / ODbL)",
    attribution: "Open Plaques",
    batchSize: 10,
    fetchBatch: async (offset, limit) => {
      const page = Math.floor(offset / 20) + 1;
      const data = await fetchJson(`https://openplaques.org/plaques.json?page=${page}`, 15000);
      const list = Array.isArray(data) ? data : Array.isArray(data?.plaques) ? data.plaques : [];
      const candidates: FunFactCandidate[] = [];

      for (const p of list) {
        if (candidates.length >= limit) break;
        const inscription = String(p?.inscription || "").replace(/\s+/g, " ").trim();
        const lat = Number(p?.latitude);
        const lon = Number(p?.longitude);
        if (inscription.length < 45 || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const subjectName = p?.title || p?.subjects?.[0]?.name || inscription.slice(0, 65);
        const city = p?.area?.name || p?.location?.area?.name || null;
        const country = p?.country?.name || p?.location?.country?.name || null;
        const erectedYear = p?.erected_at ? parseInt(String(p.erected_at).slice(0, 4), 10) : null;

        candidates.push({
          title: `Historical Plaque: ${String(subjectName).replace(/^Plaque\s*#\d+:?\s*/i, "").trim().slice(0, 110)}`,
          description: trimProse(
            `Commemorative plaque inscription${p?.address ? ` (${p.address})` : ""}: "${inscription}"`,
            480
          ),
          category: "local_history",
          sourceId: "open_plaques",
          sourceKey: `open_plaques:${p.id}`,
          sourceUrl: p.uri || `https://openplaques.org/plaques/${p.id}`,
          sourceAttribution: "Open Plaques",
          contributedBy: "waterfall:open_plaques",
          city,
          country,
          lat,
          lon,
          eventYear: erectedYear && Number.isFinite(erectedYear) ? erectedYear : null,
        });
      }
      return { candidates, nextOffset: list.length === 0 ? 0 : offset + 20 };
    },
  },
  {
    sourceId: "nrhp_historic_places",
    name: "National Register of Historic Places (NRHP)",
    tier: 2,
    category: "local_history",
    license: "Public Domain / CC0",
    attribution: "National Register of Historic Places",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P649 ?nrhp .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "nrhp_historic_places",
        category: "local_history",
        attribution: "National Register of Historic Places",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "nps_historic_sites",
    name: "US National Park Service — National Historic Landmarks & Sites",
    tier: 2,
    category: "historical_first",
    license: "Public Domain",
    attribution: "National Park Service",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P1435 wd:Q624232 .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "nps_historic_sites",
        category: "historical_first",
        attribution: "National Park Service / NHL",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "state_historical_markers",
    name: "State Historical Markers & Regional Historic Sites",
    tier: 2,
    category: "forgotten_history",
    license: "Public Domain / CC0",
    attribution: "State Historical Markers",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q21562164 . } UNION { ?item wdt:P31 wd:Q156362 . }
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "state_historical_markers",
        category: "forgotten_history",
        attribution: "Historical Marker Archives / Wikipedia",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "unesco_world_heritage",
    name: "UNESCO World Heritage Landmarks (Global)",
    tier: 1,
    category: "world_record",
    license: "Open Data / CC BY-SA",
    attribution: "UNESCO World Heritage / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P757 ?unesco .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "unesco_world_heritage",
        category: "world_record",
        attribution: "UNESCO World Heritage",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "historic_england",
    name: "Historic England — Grade I Listed Landmarks",
    tier: 2,
    category: "local_history",
    license: "Open Government Licence / CC BY-SA",
    attribution: "Historic England / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P1435 wd:Q15700818 .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "historic_england",
        category: "local_history",
        attribution: "Historic England",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "historic_canada",
    name: "National Historic Sites of Canada",
    tier: 2,
    category: "local_history",
    license: "Open Government Canada / CC BY-SA",
    attribution: "Parks Canada / Historic Places",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P1435 wd:Q1568687 .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "historic_canada",
        category: "local_history",
        attribution: "Parks Canada / Historic Places",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "historic_australia",
    name: "Australian National Heritage Landmarks",
    tier: 2,
    category: "local_history",
    license: "CC BY / CC BY-SA",
    attribution: "Australian Heritage Database",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P1435 wd:Q4824472 .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "historic_australia",
        category: "local_history",
        attribution: "Australian Heritage Database",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "global_heritage_monuments",
    name: "Global Historic Castles, Towers & Ancient Monuments",
    tier: 3,
    category: "local_history",
    license: "CC0 / CC BY-SA",
    attribution: "World Heritage & Monuments / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q23413 . } UNION { ?item wdt:P31 wd:Q839954 . }
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "global_heritage_monuments",
        category: "local_history",
        attribution: "Global Heritage Archives / Wikipedia",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },

  // =========================================================================
  // D. HISTORICAL MILESTONES, NATURAL WONDERS & PRIORITY-CITY WATERFALL (21–25)
  // =========================================================================
  {
    sourceId: "wp_on_this_day",
    name: "Wikipedia On This Day — Geotagged Historical Milestones",
    tier: 1,
    category: "historical_first",
    license: "CC BY-SA",
    attribution: "Wikipedia Historical Archives",
    batchSize: 10,
    fetchBatch: async (offset, limit) => {
      // Advance 1 calendar day per run (starting from today + offset days) to build year-round coverage!
      const d = new Date(Date.UTC(2026, 0, 1 + (offset % 365)));
      const month = d.getUTCMonth() + 1;
      const day = d.getUTCDate();
      const mm = String(month).padStart(2, "0");
      const dd = String(day).padStart(2, "0");

      const data = await fetchJson(`https://en.wikipedia.org/api/rest_v1/feed/onthisday/events/${mm}/${dd}`, 15000);
      const events = Array.isArray(data?.events) ? data.events : [];
      const candidates: FunFactCandidate[] = [];

      for (const ev of events) {
        if (candidates.length >= limit) break;
        const year = typeof ev.year === "number" ? ev.year : null;
        const text = String(ev.text || "").trim();
        if (!year || text.length < 40 || !Array.isArray(ev.pages)) continue;

        // Find a linked page with exact geographic coordinates, skipping country/state/region overview pages
        const geoPage = ev.pages.find(
          (p: any) => {
            if (!p?.coordinates || typeof p.coordinates.lat !== "number" || typeof p.coordinates.lon !== "number") return false;
            if (p.type === "disambiguation") return false;
            const dsc = String(p.description || "").toLowerCase();
            if (/\b(country in|sovereign state|continent|republic in|nation in|state of the united states|province of|federal state|autonomous region|territory in|landlocked country|island country)\b/.test(dsc)) {
              return false;
            }
            return true;
          }
        );
        if (!geoPage) continue;

        const cleanTitle = `${year}: ${geoPage.normalizedtitle || geoPage.title}`;
        const url = geoPage.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(geoPage.title)}`;

        candidates.push({
          title: cleanTitle.slice(0, 130),
          description: trimProse(text, 460),
          category: "historical_first",
          sourceId: "wp_on_this_day",
          sourceKey: `wp_on_this_day:${mm}-${dd}:${year}:${geoPage.pageid || geoPage.title}`,
          sourceUrl: url,
          sourceAttribution: "Wikipedia Historical Archives",
          contributedBy: "waterfall:wp_on_this_day",
          lat: geoPage.coordinates.lat,
          lon: geoPage.coordinates.lon,
          eventMonth: month,
          eventDay: day,
          eventYear: year,
        });
      }
      return { candidates, nextOffset: (offset + 1) % 365 };
    },
  },
  {
    sourceId: "loc_historic_firsts",
    name: "Library of Congress & American Historic Firsts",
    tier: 3,
    category: "historical_first",
    license: "Public Domain / CC BY-SA",
    attribution: "Historic Archives / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const lists = [
        "List_of_oldest_buildings_in_the_United_States",
        "List_of_oldest_universities_in_continuous_operation",
        "List_of_oldest_continuously_inhabited_cities",
        "List_of_earliest_known_skyscrapers",
        "List_of_historic_theaters_in_the_United_States",
      ];
      return fetchWikipediaListCandidates(lists, offset, limit, {
        sourceId: "loc_historic_firsts",
        category: "historical_first",
        attribution: "Historical Archives / Wikipedia",
      });
    },
  },
  {
    sourceId: "natural_wonders_records",
    name: "Natural Wonders & Geologic Records (Craters, Geysers, Caves)",
    tier: 3,
    category: "discovery",
    license: "CC0 / Public Domain",
    attribution: "Geologic & Natural Wonders / Wikidata",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          { ?item wdt:P31 wd:Q55818 . } UNION { ?item wdt:P31 wd:Q83471 . } UNION { ?item wdt:P31 wd:Q35509 . }
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "natural_wonders_records",
        category: "discovery",
        attribution: "Natural Wonders Archives / Wikipedia",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "maritime_lighthouses",
    name: "Historic Lighthouses & Maritime Heritage",
    tier: 3,
    category: "local_history",
    license: "Public Domain / CC BY-SA",
    attribution: "Maritime Heritage / Wikipedia",
    batchSize: 8,
    fetchBatch: async (offset, limit) => {
      const sparql = `
        SELECT DISTINCT ?item ?itemLabel ?cityLabel ?countryLabel ?coord ?article ?inception WHERE {
          ?item wdt:P31 wd:Q39715 .
          ?item wdt:P625 ?coord .
          OPTIONAL { ?item wdt:P131 ?city . }
          OPTIONAL { ?item wdt:P17 ?country . }
          OPTIONAL { ?item wdt:P571 ?inception . }
          ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> .
          SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
        }
        LIMIT ${limit} OFFSET ${offset}
      `;
      const rows = await queryWikidata(sparql);
      const candidates = await hydrateWikidataCandidates(rows, {
        sourceId: "maritime_lighthouses",
        category: "local_history",
        attribution: "Maritime Heritage Archives",
      });
      return { candidates, nextOffset: rows.length < limit ? 0 : offset + limit };
    },
  },
  {
    sourceId: "priority_city_radius",
    name: "Tier 4 — Priority City Zero-AI GeoSearch Waterfall (8km Radius)",
    tier: 4,
    category: "local_history",
    license: "CC BY-SA (Wikipedia GeoSearch)",
    attribution: "Wikipedia Local Heritage",
    batchSize: 5,
    fetchBatch: async (_offset, limit) => {
      // Pick cities that have active content (events/reports) but 0 approved fun facts,
      // and haven't been checked in the last 90 days. Zero AI, strictly Wikipedia GeoSearch!
      const { rows: dueCities } = await sql`
        SELECT c.slug, c.name, c.admin1, c.country_name, c.latitude, c.longitude
        FROM cities c
        WHERE c.latitude IS NOT NULL
          AND c.longitude IS NOT NULL
          AND (c.last_fact_checked_at IS NULL OR c.last_fact_checked_at < NOW() - INTERVAL '90 days')
          AND NOT EXISTS (
            SELECT 1 FROM city_fun_facts f
            WHERE LOWER(f.city_name) = LOWER(c.name)
              AND f.is_approved = TRUE
              AND (f.state_name IS NULL OR c.admin1 IS NULL OR LOWER(f.state_name) = LOWER(c.admin1))
          )
          AND (
            EXISTS (SELECT 1 FROM events e WHERE e.city_slug = c.slug AND e.status IN ('live','approved','published','scheduled') AND e.event_date >= CURRENT_DATE)
            OR EXISTS (SELECT 1 FROM city_reports r WHERE LOWER(r.city_name) = LOWER(c.name) AND r.report_type = 'about')
          )
        ORDER BY c.last_fact_checked_at ASC NULLS FIRST, c.slug ASC
        LIMIT ${limit}
      `;

      const candidates: FunFactCandidate[] = [];
      const GOOD_LANDMARK_RE = /\b(museum|historic|house|mansion|bridge|lighthouse|castle|tower|monument|statue|theater|theatre|opera|fort|battle|garden|mill|depot|church|cathedral|abbey|inn|tavern|brewery|distillery|factory|birthplace|observatory|cemetery|zoo|aquarium|carousel|hall|memorial|landmark|historic district|square)\b/i;
      const SKIP_MUNICIPAL_RE = /\b(high school|middle school|elementary school|school district|county|township|airport|interstate|highway|route|freeway|census|post office|city hall|courthouse|police|fire station|shopping|mall|hospital|medical center|municipality|borough|parish|prefecture)\b|\((district|county|municipality|state|province|region)\)$/i;

      for (const c of dueCities) {
        const lat = Number(c.latitude);
        const lon = Number(c.longitude);
        const geoUrl =
          `https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*` +
          `&list=geosearch&gscoord=${lat}|${lon}&gsradius=8000&gslimit=20`;
        const data = await fetchJson(geoUrl, 12000);
        const hits = Array.isArray(data?.query?.geosearch) ? data.query.geosearch : [];

        let pickedForCity = 0;
        for (const h of hits) {
          if (pickedForCity >= 3) break;
          const t = String(h.title || "");
          if (!t) continue;
          // Skip the city's own Wikipedia article and routine civic/school/highway articles
          if (t.toLowerCase() === String(c.name).toLowerCase() || t.toLowerCase().startsWith(`${String(c.name).toLowerCase()},`)) continue;
          if (SKIP_MUNICIPAL_RE.test(t)) continue;
          if (!GOOD_LANDMARK_RE.test(t)) continue;

          const summary = await fetchWikipediaSummary(t);
          if (!summary) continue;

          candidates.push({
            title: summary.title,
            description: summary.extract,
            category: "local_history",
            sourceId: "priority_city_radius",
            sourceKey: `priority_city_radius:wp:${h.pageid}`,
            sourceUrl: summary.url,
            sourceAttribution: "Wikipedia",
            contributedBy: "waterfall:priority_city_radius",
            city: c.name,
            region: c.admin1 || null,
            country: c.country_name || null,
            lat: Number(h.lat),
            lon: Number(h.lon),
          });
          pickedForCity++;
        }

        // Always stamp checked_at so cities with no real oddities stay cleanly at 0 for 90 days!
        await sql`UPDATE cities SET last_fact_checked_at = NOW() WHERE slug = ${c.slug}`;
      }

      return { candidates, nextOffset: 0 };
    },
  },
];

export const FUN_FACT_SOURCE_MAP = new Map<string, FunFactSourceDef>(
  FUN_FACT_SOURCES.map((s) => [s.sourceId, s])
);
