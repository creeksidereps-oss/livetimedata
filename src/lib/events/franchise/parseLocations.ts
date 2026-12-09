// src/lib/events/franchise/parseLocations.ts
//
// Structured store-location parser for Franchise Libraries.
// Supports:
//  1. Pipe-delimited rows: "Store Label | Street | City | Region | Postal [| Country] [| URL]"
//  2. CSV / TSV rows (with or without header)
//  3. Multi-line store blocks (e.g. Store Name / Street / City / "ST ZIP")
//
// LOCATION INTEGRITY: Never defaults a country or state. Only infers US/CA country_code
// when BOTH a region abbreviation and matching postal code pattern explicitly prove it.

export interface ParsedFranchiseLocation {
  storeName: string | null;
  streetAddress: string;
  cityName: string;
  stateName: string | null;
  postalCode: string | null;
  countryCode: string | null;
  storeUrl: string | null;
  localAddress: string;
}

const US_STATES = new Set([
  "AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD",
  "MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC",
  "SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC","PR","VI","GU","AS","MP",
]);

const CA_PROVINCES = new Set([
  "AB","BC","MB","NB","NL","NS","NT","NU","ON","PE","QC","SK","YT",
]);

const US_ZIP_RE = /^\d{5}(?:-\d{4})?$/;
const CA_POSTAL_RE = /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i;

export function inferCountryFromRegionPostal(region?: string | null, postal?: string | null, explicitCountry?: string | null): string | null {
  const c = (explicitCountry || "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(c)) return c;
  if (/^(UNITED STATES|USA|U\.S\.A\.?)$/i.test(c)) return "US";
  if (/^CANADA$/i.test(c)) return "CA";

  const reg = (region || "").trim().toUpperCase();
  const pc = (postal || "").trim().toUpperCase();
  if (pc && CA_POSTAL_RE.test(pc) && (!reg || CA_PROVINCES.has(reg))) return "CA";
  if (pc && US_ZIP_RE.test(pc) && (!reg || US_STATES.has(reg))) return "US";
  return null;
}

export function formatCleanAddress(loc: {
  streetAddress: string;
  cityName: string;
  stateName?: string | null;
  postalCode?: string | null;
  countryCode?: string | null;
}): string {
  const regionPostal = [loc.stateName, loc.postalCode].filter(Boolean).join(" ").trim();
  const parts = [loc.streetAddress, loc.cityName, regionPostal];
  if (loc.countryCode && loc.countryCode !== "US") parts.push(loc.countryCode);
  return parts.filter(Boolean).join(", ");
}

function splitCsvLine(line: string, delim: "," | "\t"): string[] {
  if (delim === "\t") return line.split("\t").map((s) => s.trim());
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function looksLikeStreet(s: string): boolean {
  const t = s.trim();
  return t.length >= 5 && /\d/.test(t) && /[a-zA-Z]/.test(t) && !/^[A-Z]{2}\s+\d{5}/.test(t);
}

/**
 * Parse one pipe-delimited row:
 * - 5+ cols: StoreLabel | Street | City | State | Postal [| Country] [| URL]
 * - 4 cols:  Street | City | State | Postal
 * - 3 cols:  Street | City | State
 */
export function parsePipeLocationLine(line: string): ParsedFranchiseLocation | null {
  const parts = line.split("|").map((s) => s.trim()).filter((_, idx, arr) => idx < arr.length);
  if (parts.length < 3) return null;

  let storeName: string | null = null;
  let streetAddress = "";
  let cityName = "";
  let stateName: string | null = null;
  let postalCode: string | null = null;
  let explicitCountry: string | null = null;
  let storeUrl: string | null = null;

  // Pull trailing URL if present
  if (/^https?:\/\//i.test(parts[parts.length - 1])) {
    storeUrl = parts.pop()!;
  }

  if (parts.length >= 5 && !looksLikeStreet(parts[0]) && looksLikeStreet(parts[1])) {
    // StoreLabel | Street | City | State | Postal [| Country]
    storeName = parts[0] || null;
    streetAddress = parts[1];
    cityName = parts[2];
    stateName = parts[3] || null;
    postalCode = parts[4] || null;
    explicitCountry = parts[5] || null;
  } else if (looksLikeStreet(parts[0])) {
    // Street | City | State [| Postal] [| Country]
    streetAddress = parts[0];
    cityName = parts[1] || "";
    stateName = parts[2] || null;
    postalCode = parts[3] || null;
    explicitCountry = parts[4] || null;
  } else {
    return null;
  }

  if (!streetAddress || !cityName) return null;
  const countryCode = inferCountryFromRegionPostal(stateName, postalCode, explicitCountry);
  return {
    storeName,
    streetAddress,
    cityName,
    stateName,
    postalCode,
    countryCode,
    storeUrl,
    localAddress: formatCleanAddress({ streetAddress, cityName, stateName, postalCode, countryCode }),
  };
}

/**
 * Parse a raw block of pasted store locations (pipe-delimited, CSV/TSV, or 4-line address blocks).
 * Drops standalone headers (e.g. "CABELA'S", "COLORADO") and deduplicates by normalized street+city.
 */
export function parseFranchiseLocationsInput(rawInput: string): {
  locations: ParsedFranchiseLocation[];
  skippedLines: string[];
} {
  const rawLines = rawInput
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const locations: ParsedFranchiseLocation[] = [];
  const skippedLines: string[] = [];
  if (rawLines.length === 0) return { locations, skippedLines };

  // 1. Check if input contains pipe-delimited lines
  const pipeCount = rawLines.filter((l) => l.includes("|")).length;
  if (pipeCount > 0 && pipeCount >= rawLines.length * 0.3) {
    for (const line of rawLines) {
      if (!line.includes("|")) {
        skippedLines.push(line);
        continue;
      }
      const parsed = parsePipeLocationLine(line);
      if (parsed) locations.push(parsed);
      else skippedLines.push(line);
    }
    return { locations: dedupeParsedLocations(locations), skippedLines };
  }

  // 2. Check for TSV or CSV with headers or structured columns
  const firstLine = rawLines[0];
  const isTsv = firstLine.includes("\t");
  const delim: "," | "\t" = isTsv ? "\t" : ",";
  const firstCols = splitCsvLine(firstLine, delim).map((c) => c.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const hasHeader =
    firstCols.length >= 3 &&
    firstCols.some((c) => c.includes("city")) &&
    firstCols.some((c) => c.includes("address") || c.includes("street"));

  if (hasHeader) {
    const idxStore = firstCols.findIndex((c) => c.includes("store") && !c.includes("url") || c === "name" || c === "label");
    const idxStreet = firstCols.findIndex((c) => c.includes("street") || c.includes("address"));
    const idxCity = firstCols.findIndex((c) => c.includes("city") || c === "locality");
    const idxState = firstCols.findIndex((c) => c.includes("state") || c.includes("region") || c.includes("province"));
    const idxPostal = firstCols.findIndex((c) => c.includes("zip") || c.includes("postal"));
    const idxCountry = firstCols.findIndex((c) => c.includes("country"));
    const idxUrl = firstCols.findIndex((c) => c.includes("url") || c.includes("link"));

    for (let i = 1; i < rawLines.length; i++) {
      const cols = splitCsvLine(rawLines[i], delim);
      const streetAddress = idxStreet >= 0 ? cols[idxStreet] || "" : "";
      const cityName = idxCity >= 0 ? cols[idxCity] || "" : "";
      if (!streetAddress || !cityName || !looksLikeStreet(streetAddress)) {
        skippedLines.push(rawLines[i]);
        continue;
      }
      const storeName = idxStore >= 0 ? cols[idxStore] || null : null;
      const stateName = idxState >= 0 ? cols[idxState] || null : null;
      const postalCode = idxPostal >= 0 ? cols[idxPostal] || null : null;
      const explicitCountry = idxCountry >= 0 ? cols[idxCountry] || null : null;
      const storeUrl = idxUrl >= 0 && /^https?:\/\//i.test(cols[idxUrl] || "") ? cols[idxUrl] : null;
      const countryCode = inferCountryFromRegionPostal(stateName, postalCode, explicitCountry);
      locations.push({
        storeName,
        streetAddress,
        cityName,
        stateName,
        postalCode,
        countryCode,
        storeUrl,
        localAddress: formatCleanAddress({ streetAddress, cityName, stateName, postalCode, countryCode }),
      });
    }
    return { locations: dedupeParsedLocations(locations), skippedLines };
  }

  // 3. Check for multi-line store blocks:
  //    Line A: Store Name (no ST+ZIP)
  //    Line B: Street Address (starts with or contains street number)
  //    Line C: City
  //    Line D: "AL 35242" or "ON L4K 5W4"
  //    (Handles optional extra address line like "Bdg 40" / "Suite B" between Street and City)
  const regionZipLineRe = /^([A-Z]{2})\s+(\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/i;
  const regionZipMatches = rawLines.filter((l) => regionZipLineRe.test(l)).length;
  if (regionZipMatches >= 1 && regionZipMatches * 5 >= rawLines.length * 0.5) {
    let blockStart = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const m = rawLines[i].match(regionZipLineRe);
      if (!m) continue;
      const stateName = m[1].toUpperCase();
      const postalCode = m[2].toUpperCase();
      const block = rawLines.slice(blockStart, i);
      blockStart = i + 1;

      if (block.length < 2) {
        skippedLines.push(...block, rawLines[i]);
        continue;
      }
      // Last line before ST ZIP is always the city
      const cityName = block[block.length - 1];
      const beforeCity = block.slice(0, -1);

      // Find the first street line (with a street number)
      const streetIdx = beforeCity.findIndex((l) => looksLikeStreet(l));
      if (streetIdx < 0) {
        skippedLines.push(...block, rawLines[i]);
        continue;
      }
      const storeName = streetIdx > 0 ? beforeCity.slice(0, streetIdx).join(" - ") : null;
      const streetAddress = beforeCity.slice(streetIdx).join(", ");
      const countryCode = inferCountryFromRegionPostal(stateName, postalCode, null);
      locations.push({
        storeName,
        streetAddress,
        cityName,
        stateName,
        postalCode,
        countryCode,
        storeUrl: null,
        localAddress: formatCleanAddress({ streetAddress, cityName, stateName, postalCode, countryCode }),
      });
    }
    if (blockStart < rawLines.length) {
      skippedLines.push(...rawLines.slice(blockStart));
    }
    return { locations: dedupeParsedLocations(locations), skippedLines };
  }

  // 4. Single-line comma-separated address rows: "123 Main St, Charlotte, NC 28202"
  for (const line of rawLines) {
    const cols = splitCsvLine(line, delim);
    if (cols.length >= 3) {
      let storeName: string | null = null;
      let startIdx = 0;
      if (!looksLikeStreet(cols[0]) && looksLikeStreet(cols[1])) {
        storeName = cols[0];
        startIdx = 1;
      }
      const streetAddress = cols[startIdx] || "";
      const cityName = cols[startIdx + 1] || "";
      const tail = cols.slice(startIdx + 2).join(" ").trim();
      if (!looksLikeStreet(streetAddress) || !cityName) {
        skippedLines.push(line);
        continue;
      }
      let stateName: string | null = null;
      let postalCode: string | null = null;
      let explicitCountry: string | null = null;

      const tailMatch = tail.match(/^([A-Z]{2})\s+(\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)(?:\s+([A-Z]{2}))?$/i);
      if (tailMatch) {
        stateName = tailMatch[1].toUpperCase();
        postalCode = tailMatch[2].toUpperCase();
        explicitCountry = tailMatch[3]?.toUpperCase() || null;
      } else if (/^[A-Z]{2}$/i.test(tail)) {
        stateName = tail.toUpperCase();
      } else if (cols[startIdx + 2] && cols[startIdx + 3]) {
        stateName = cols[startIdx + 2];
        postalCode = cols[startIdx + 3];
        explicitCountry = cols[startIdx + 4] || null;
      }
      const countryCode = inferCountryFromRegionPostal(stateName, postalCode, explicitCountry);
      locations.push({
        storeName,
        streetAddress,
        cityName,
        stateName,
        postalCode,
        countryCode,
        storeUrl: null,
        localAddress: formatCleanAddress({ streetAddress, cityName, stateName, postalCode, countryCode }),
      });
    } else {
      skippedLines.push(line);
    }
  }

  return { locations: dedupeParsedLocations(locations), skippedLines };
}

function dedupeParsedLocations(list: ParsedFranchiseLocation[]): ParsedFranchiseLocation[] {
  const seen = new Set<string>();
  const out: ParsedFranchiseLocation[] = [];
  for (const loc of list) {
    const key = `${loc.streetAddress.toLowerCase().replace(/[^a-z0-9]/g, "")}|${loc.cityName.toLowerCase().trim()}|${(loc.stateName || "").toLowerCase().trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(loc);
  }
  return out;
}
