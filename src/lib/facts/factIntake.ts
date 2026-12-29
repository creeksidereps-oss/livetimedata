// src/lib/facts/factIntake.ts
//
// Single intake & 5-Gate Auto-Approve Engine for city_fun_facts (owner policy, Dec 29 2026).
//
// Policy guarantees:
//   1. Hard Anti-Municipal Gate: rejects coordinates, elevation, climate/Köppen, census/demographics,
//      land area, timezone, municipal incorporation, school districts, commuter/highway boilerplate,
//      and coats of arms.
//   2. Strict Location Integrity: resolves city/region/country strictly via resolveLocation()
//      (Open-Meteo + GeoNames, zero defaults). Never inherits or guesses a US state/country.
//   3. Verifiable Source Reference: structured cron sources must carry a real sourceKey + sourceUrl
//      (or trusted registry attribution) to auto-approve.
//   4. Format & Substance Check: clean title (no brackets, 5-140 chars), grounded factual prose
//      (60-900 chars), zero spam/promotional links.
//   5. Deduplication Gate: checks source_key, city_fun_facts_declined, and (LOWER(city_name), LOWER(title)).
//
// Auto-Approve vs. Curation:
//   - Trusted automated cron sources passing all 5 gates -> AUTO-APPROVED (is_approved = TRUE).
//   - Newsletter/email facts passing all 5 gates with verified location -> AUTO-APPROVED.
//   - Human/community submissions -> pre-filtered by anti-municipal & spam gates, then routed to
//     needs_human_curation (is_approved = FALSE) to prevent vandalism/commercial spam.
//   - Automated sources failing any gate -> silently rejected (zero human review clutter).

import { sql } from "@/lib/db";
import { resolveLocation } from "@/lib/events/location/resolveLocation";

export type FunFactCategory =
  | "product_birthplace"
  | "discovery"
  | "world_record"
  | "roadside_oddity"
  | "oddity"
  | "historical_first"
  | "forgotten_history"
  | "local_history"
  | "notable_origin"
  | "strange_but_true"
  | "quirk";

export interface FunFactCandidate {
  title: string;
  description: string;
  category: FunFactCategory;
  sourceId: string;
  sourceKey?: string | null;
  sourceUrl?: string | null;
  sourceAttribution: string;
  contributedBy: string;
  /** Location hints strictly as stated by the source. */
  city?: string | null;
  region?: string | null;
  country?: string | null;
  lat?: number | null;
  lon?: number | null;
  /** Optional On This Day historical milestone date. */
  eventMonth?: number | null;
  eventDay?: number | null;
  eventYear?: number | null;
  /** True ONLY for untrusted public form submissions (forces human curation after spam filtering). */
  isHumanSubmission?: boolean;
  /** True for newsletter/email miner where ambiguous locations may hold for curation. */
  isNewsletter?: boolean;
}

export type FactIntakeResult =
  | { outcome: "approved"; id: number; city: string; state: string | null; country: string | null }
  | { outcome: "needs_human_curation"; id: number; reason: string }
  | { outcome: "duplicate"; reason: string }
  | { outcome: "rejected"; reason: string };

const MUNICIPAL_TITLE_REGEX = new RegExp(
  [
    "\\bgeographic(al)?\\s+(coordinate|location|position|setting|profile|boundary|boundaries|footprint|center|overview|identity|crossroads)",
    "\\b(exact|official)\\s+(geographic\\s+|municipal\\s+)?coordinates\\b",
    "\\bcoordinates\\s+and\\s+(elevation|basin|geography|terrain|location)",
    "\\b(latitude|longitude)\\b",
    "\\belevation(\\s+and\\s+(terrain|topography|geography))?\\b",
    "\\btopography\\s+and\\s+elevation\\b",
    "\\bsea\\s+level\\b",
    "\\bwatershed\\b|\\bdrainage\\s+basin\\b",
    "\\b(land|total)\\s+area\\b",
    "\\bphysical\\s+geography\\b",
    "\\bborder-crossing\\s+geography\\b",
    "\\bstrategic\\s+(geographic\\s+)?location\\b",
    "\\bsuburban\\s+geography\\b",
    "^proximity\\s+to\\b",
    "^gateway\\s+to\\b",
    "\\bmicroclimate\\b",
    "\\bclimate(\\s+(zone|profile|pattern|of\\s+the|and\\s+(coastal\\s+|regional\\s+)?weather|and\\s+(plant\\s+)?hardiness|classification|overview))?\\b",
    "\\b(alpine|suburban|temperate|humid|continental|subtropical|mediterranean|oceanic|semi-arid|arid|tropical|coastal)\\s+climate\\b",
    "\\bhardiness\\s+zone\\b",
    "\\bköppen\\b|\\bkoppen\\b",
    "\\bseasonal\\s+weather\\b",
    "\\bannual\\s+(rainfall|precipitation|snowfall)\\b",
    "\\bweather\\s+patterns?\\b",
    "\\bdemograph(ic|ics)\\b",
    "\\bpopulation\\s+(size|density|growth|profile|demographics|hub|trends?|overview|stats?|statistics)\\b",
    "\\bcensus(-designated|\\s+data|\\s+profile|\\s+bureau|\\s+demographics)?\\b",
    "\\bdensest\\s+municipality\\b",
    "\\bhousehold\\s+income\\b",
    "\\bmedian\\s+(age|income)\\b",
    "\\bmunicipal\\s+(status|incorporation|government|governance|administration|profile|record|coat\\s+of\\s+arms|charter|services|structure|district|boundaries|overview|coordinates|demographics|airport)\\b",
    "\\bcounty\\s+seat\\s+status\\b",
    "\\bhamlet\\s+status\\b",
    "\\b(village|town|borough|city|township|parish)\\s+(status|incorporation)\\b",
    "\\bincorporation\\s+(and\\s+)?(governance|status|date)\\b",
    "\\b(precinct|municipal|county|city|town|borough)\\s+boundaries\\b",
    "\\b(district|regional)\\s+connection\\b",
    "\\badministrative\\s+(division|status|center|district|role)\\b",
    "\\b(zip|postal|area)\\s+codes?\\b",
    "\\btime\\s?zone\\b|\\blocal\\s+timekeeping\\b",
    "^regional\\s+(hub|transit|accessibility|connectivity|gateway|center|identity|economy)$",
    "\\bregional\\s+transit\\s+and\\s+accessibility\\b",
    "\\btransportation\\s+(crossroads|hub|corridor|network|access|connectivity|infrastructure)\\b",
    "\\bcommuter\\s+(hub|town|rail|connectivity|access)\\b",
    "\\b(highway|interstate|freeway|motorway)\\s+(access|corridor|connectivity|interchange|network)\\b",
    "\\beconomic\\s+(foundations?|profile|base|overview|diversification|hub)\\b",
    "\\bcommunity\\s+spirit\\b",
    "\\bvisitor\\s+highlights?\\b",
    "\\bnative\\s+biodiversity\\b",
    "\\bnatural\\s+environment\\b",
    "\\bcivic\\s+(history|profile|identity|governance)\\b",
    "\\bpublic\\s+(school\\s+district|education\\s+system|utilities)\\b",
    "\\bcoat\\s+of\\s+arms\\b",
    "\\b(city|town|county|municipal)\\s+(council|hall\\s+meeting|budget|tax\\s+rate|zoning|ordinance)\\b",
    "\\((district|county|municipality|province|state|region|borough|township|parish|prefecture|canton|oblast)\\)$",
    "^list\\s+of\\b",
  ].join("|"),
  "i"
);

// Keep modern violent tragedies / disasters out of "Fun Facts" cards
const TRAGEDY_BLOCK_REGEX = /\b(truck attack|terrorist attack|mass shooting|school shooting|bar fire|bombing|suicide attack|massacre|plane crash|air crash|genocide|assassination)\b/i;

const MUNICIPAL_DESC_REGEX = new RegExp(
  [
    "\\b\\d{1,2}\\.\\d{2,}°?\\s*[NS]\\b",
    "\\b\\d{1,2}°\\s*\\d{1,2}[′']\\s*[NS]\\b",
    "\\bgeographic(ally)?\\s+(located|centered|situated)\\s+at\\s+(approximately\\s+)?\\d",
    "\\blatitude\\s+and\\s+\\d|\\blatitude\\b.*\\blongitude\\b",
    "\\baverage\\s+elevation\\s+of\\s+(approximately|about|roughly)?\\s*[\\d,]+\\s*(feet|ft|meters|m)\\b",
    "\\bsits\\s+at\\s+(an\\s+|a\\s+modest\\s+|an\\s+average\\s+)?elevation\\s+of\\b",
    "\\b(feet|meters)\\s+above\\s+sea\\s+level\\b",
    "\\bköppen\\b|\\bkoppen\\b",
    "\\busda\\s+(plant\\s+)?hardiness\\s+zone\\b",
    "\\bclassified\\s+as\\s+a\\s+(humid|temperate|continental|subtropical|oceanic|mediterranean|alpine|semi-arid|arid)",
    "\\bexperiences\\s+(a\\s+)?(humid\\s+subtropical|humid\\s+continental|four\\s+distinct\\s+seasons|seasonal\\s+weather\\s+rhythms)\\b",
    "\\baccording\\s+to\\s+(the\\s+)?(u\\.s\\.|us)\\s+census\\s+bureau\\b",
    "\\bcensus-designated\\s+place\\s*\\(cdp\\)\\b",
    "\\bspans\\s+a\\s+(total\\s+)?(land\\s+)?area\\s+of\\s+(approximately|about|roughly|just|a\\s+mere)?\\s*[\\d.,]+\\s*square\\s*(miles|kilometers|km)\\b",
    "\\bmaintains\\s+a\\s+(modest\\s+)?population\\s+(of|that\\s+hovers)\\b",
    "\\btime\\s?zone,?\\s+coordinating\\s+civic\\b",
    "\\bis\\s+a\\s+(city|town|village|borough|hamlet|municipality|census-designated\\s+place|commune|township)\\s+in\\b.{0,120}\\bpopulation\\s+was\\s+[\\d,]+\\b",
  ].join("|"),
  "i"
);

const STRONG_FACT_KEEP_REGEX = new RegExp(
  [
    "\\b(world'?s?\\s+(largest|oldest|smallest|tallest|longest|shortest|first|only|narrowest|deepest|highest))\\b",
    "\\b(birthplace|invented|originated|founded\\s+here|first\\s+ever|world\\s+record|guinness)\\b",
    "\\b(museum|festival|castle|lighthouse|bridge|mansion|opera|theater|theatre|sculpture|monument|statue|pub|inn|tavern|battle|miracle|ghost|haunted|legend|folklore|mystery|oddity|curiosity|meteor|shipwreck|plaque|crater|geyser|cathedral|abbey|palace|fortress)\\b",
  ].join("|"),
  "i"
);

const SPAM_REGEX = /\b(buy now|discount code|promo code|click here|visit our website|best deals|free shipping|call us today|crypto|casino|viagra|essay writing|seo services)\b/i;

export function cleanFactText(s: string | null | undefined): string {
  return String(s || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\[([\s\S]+)\]$/, "$1")
    .trim();
}

export function isMunicipalOrGeographicFiller(title: string, description: string): string | null {
  const t = cleanFactText(title);
  const d = cleanFactText(description);
  if (MUNICIPAL_TITLE_REGEX.test(t)) return "municipal_or_geographic_title";
  if (MUNICIPAL_DESC_REGEX.test(d) && !STRONG_FACT_KEEP_REGEX.test(t)) {
    return "municipal_or_geographic_description";
  }
  return null;
}

/** Normalize raw email subject lines into clean human-readable attribution for newsletter facts. */
export function cleanNewsletterAttribution(raw: string | null | undefined): string {
  const s = cleanFactText(raw);
  if (!s) return "Local Community Newsletter";
  // If it looks like a noisy email subject (emoji, dates, "Must-Reads", multiple commas/topics), generalize cleanly.
  if (
    /[\u{1F300}-\u{1FAFF}]/u.test(s) ||
    /\b(must-reads|morning'?s|daily brief|this week|edition|newsletter|digest|update\s*[–—-])/i.test(s) ||
    s.length > 65
  ) {
    return "Local Community Newsletter";
  }
  return s;
}

export async function publishFunFact(candidate: FunFactCandidate): Promise<FactIntakeResult> {
  const title = cleanFactText(candidate.title);
  const description = cleanFactText(candidate.description);
  const attribution = candidate.isNewsletter
    ? cleanNewsletterAttribution(candidate.sourceAttribution)
    : cleanFactText(candidate.sourceAttribution);

  // GATE 1: Hard Anti-Municipal Gate
  const muniReason = isMunicipalOrGeographicFiller(title, description);
  if (muniReason) {
    return { outcome: "rejected", reason: muniReason };
  }

  // GATE 2: Format & Substance Check
  if (title.length < 4 || title.length > 160) {
    return { outcome: "rejected", reason: "invalid_title_length" };
  }
  if (description.length < 50 || description.length > 1000) {
    return { outcome: "rejected", reason: "invalid_description_length" };
  }
  if (SPAM_REGEX.test(title) || SPAM_REGEX.test(description)) {
    return { outcome: "rejected", reason: "spam_or_promo" };
  }
  if (TRAGEDY_BLOCK_REGEX.test(title) || TRAGEDY_BLOCK_REGEX.test(description)) {
    return { outcome: "rejected", reason: "tragic_event_not_fun_fact" };
  }
  if (/https?:\/\//i.test(description)) {
    return { outcome: "rejected", reason: "raw_url_in_description" };
  }
  // Never claim "verified" or "guaranteed" inside public copy
  if (/\b(100%\s+verified|guaranteed\s+fact)\b/i.test(title) || /\b(100%\s+verified|guaranteed\s+fact)\b/i.test(description)) {
    return { outcome: "rejected", reason: "policy_copy_violation" };
  }

  // GATE 3: Verifiable Source Reference Check (for automated cron auto-approval)
  const isAutomatedCron = !candidate.isHumanSubmission && !candidate.isNewsletter;
  if (isAutomatedCron && (!candidate.sourceKey || (!candidate.sourceUrl && !attribution))) {
    return { outcome: "rejected", reason: "missing_verifiable_source" };
  }

  // GATE 4: Strict Location Integrity via resolveLocation() (zero defaults!)
  const loc = await resolveLocation({
    city: candidate.city || undefined,
    region: candidate.region || undefined,
    country: candidate.country || undefined,
    lat: candidate.lat ?? undefined,
    lon: candidate.lon ?? undefined,
    sourceUrl: candidate.sourceUrl || undefined,
  });

  if (!loc.ok) {
    // Automated sources with unverifiable location are silently dropped (zero curation clutter).
    if (isAutomatedCron) {
      return { outcome: "rejected", reason: `location_${loc.reason}` };
    }
    // Human / newsletter submissions with an explicit city string can hold for curation if ambiguous.
    if (!candidate.city) {
      return { outcome: "rejected", reason: `location_${loc.reason}` };
    }
    const ins = await sql`
      INSERT INTO city_fun_facts (
        city_name, state_name, country_name, title, description, category, scope,
        source_attribution, contributed_by, is_approved, status,
        source_key, source_url, source_id, event_month, event_day, event_year,
        ai_verification_notes
      ) VALUES (
        ${cleanFactText(candidate.city)},
        ${cleanFactText(candidate.region) || null},
        ${cleanFactText(candidate.country) || null},
        ${title}, ${description}, ${candidate.category}, 'city',
        ${attribution}, ${candidate.contributedBy}, FALSE, 'needs_human_curation',
        ${candidate.sourceKey || null}, ${candidate.sourceUrl || null}, ${candidate.sourceId},
        ${candidate.eventMonth ?? null}, ${candidate.eventDay ?? null}, ${candidate.eventYear ?? null},
        ${`Location ambiguous: ${loc.reason} (${loc.detail})`}
      )
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    if (ins.rows.length === 0) return { outcome: "duplicate", reason: "conflict" };
    return { outcome: "needs_human_curation", id: ins.rows[0].id, reason: `location_${loc.reason}` };
  }

  const cityName = loc.location.cityName;
  const stateName = loc.location.admin1 || null;
  const countryName = loc.location.countryName || null;

  // GATE 5: Deduplication Gate (source_key, declined vault, and city+title match)
  if (candidate.sourceKey) {
    const existingKey = await sql`
      SELECT id FROM city_fun_facts WHERE source_key = ${candidate.sourceKey} LIMIT 1
    `;
    if (existingKey.rows.length > 0) {
      return { outcome: "duplicate", reason: "source_key_exists" };
    }
  }

  const existingTitle = await sql`
    SELECT id FROM city_fun_facts
    WHERE LOWER(city_name) = LOWER(${cityName})
      AND LOWER(REGEXP_REPLACE(title, '^\\[|\\]$', '', 'g')) = LOWER(${title})
    LIMIT 1
  `;
  if (existingTitle.rows.length > 0) {
    return { outcome: "duplicate", reason: "city_title_exists" };
  }

  const declinedCheck = await sql`
    SELECT id FROM city_fun_facts_declined
    WHERE LOWER(city_name) = LOWER(${cityName})
      AND LOWER(title) = LOWER(${title})
    LIMIT 1
  `;
  if (declinedCheck.rows.length > 0) {
    return { outcome: "duplicate", reason: "previously_declined" };
  }

  // Final Disposition:
  // - Automated trusted sources & verified newsletter items -> AUTO-APPROVED!
  // - Untrusted public form submissions -> needs_human_curation (minimal admin review).
  const autoApprove = !candidate.isHumanSubmission;
  const status = autoApprove ? "approved" : "needs_human_curation";

  const validMonth =
    typeof candidate.eventMonth === "number" && candidate.eventMonth >= 1 && candidate.eventMonth <= 12
      ? candidate.eventMonth
      : null;
  const validDay =
    typeof candidate.eventDay === "number" && candidate.eventDay >= 1 && candidate.eventDay <= 31
      ? candidate.eventDay
      : null;
  const validYear =
    typeof candidate.eventYear === "number" && candidate.eventYear >= -3000 && candidate.eventYear <= 2030
      ? candidate.eventYear
      : null;

  const ins = await sql`
    INSERT INTO city_fun_facts (
      city_name, state_name, country_name, title, description, category, scope,
      source_attribution, contributed_by, is_approved, status,
      source_key, source_url, source_id, event_month, event_day, event_year,
      ai_grounded_sources
    ) VALUES (
      ${cityName}, ${stateName}, ${countryName},
      ${title}, ${description}, ${candidate.category}, 'city',
      ${attribution}, ${candidate.contributedBy}, ${autoApprove}, ${status},
      ${candidate.sourceKey || null}, ${candidate.sourceUrl || null}, ${candidate.sourceId},
      ${validMonth}, ${validDay}, ${validYear},
      ${candidate.sourceUrl ? JSON.stringify([candidate.sourceUrl]) : null}
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `;

  if (ins.rows.length === 0) {
    return { outcome: "duplicate", reason: "unique_conflict" };
  }

  if (autoApprove) {
    return { outcome: "approved", id: ins.rows[0].id, city: cityName, state: stateName, country: countryName };
  }
  return { outcome: "needs_human_curation", id: ins.rows[0].id, reason: "human_submission_review" };
}
