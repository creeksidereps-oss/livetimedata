// src/app/api/facts/featured/route.ts
import { NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { cleanGeoString, isGeographicMatch } from "@/lib/geoIdentity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawCity = searchParams.get("city") || searchParams.get("cityName") || "";
    const rawState = searchParams.get("state") || searchParams.get("stateName") || "";
    const rawCountry = searchParams.get("country") || searchParams.get("countryName") || "";
    const reqLat = parseFloat(searchParams.get("lat") || "0");
    const reqLng = parseFloat(searchParams.get("lng") || searchParams.get("lon") || "0");

    const cityName = cleanGeoString(rawCity);
    const stateName = cleanGeoString(rawState);
    const countryName = cleanGeoString(rawCountry);

    if (!cityName || cityName.toUpperCase() === "STATE_FACTS") {
      return NextResponse.json({
        ok: true,
        cityName,
        stateName,
        countryName,
        featured: null,
        totalFacts: 0,
        allFacts: [],
      });
    }

    // Strictly return approved city-specific facts from city_fun_facts.
    // No on-demand AI generation, no municipal padding, and no STATE_FACTS fallback.
    const { rows: rawFacts } = await sql`
      SELECT id, city_name, state_name, country_name, title, description, category, scope, source_attribution, contributed_by, created_at
      FROM city_fun_facts
      WHERE LOWER(city_name) = LOWER(${cityName})
        AND is_approved = TRUE
      ORDER BY id ASC
    `;

    const facts = rawFacts.filter((r: any) =>
      isGeographicMatch(
        cityName,
        stateName,
        countryName,
        reqLat,
        reqLng,
        r.city_name,
        r.state_name || "",
        r.country_name || "",
        undefined,
        undefined
      )
    );

    if (facts.length === 0) {
      return NextResponse.json({
        ok: true,
        cityName,
        stateName,
        countryName,
        featured: null,
        totalFacts: 0,
        allFacts: [],
      });
    }

    const allFacts = facts.map((fact: any, index: number) => ({
      id: fact.id,
      title: String(fact.title || "").trim().replace(/^\[(.+)\]$/, "$1").trim(),
      description: fact.description,
      category: fact.category || "local_history",
      scope: "city",
      source_attribution: fact.source_attribution,
      contributed_by: fact.contributed_by,
      factNumber: index + 1,
      totalFacts: facts.length,
    }));

    return NextResponse.json({
      ok: true,
      cityName,
      stateName,
      countryName,
      scope: "city",
      totalFacts: allFacts.length,
      featured: allFacts[0] || null,
      allFacts,
    });
  } catch (error: any) {
    console.error("Featured fact API error:", error);
    return NextResponse.json({ ok: false, error: "Internal server error" }, { status: 500 });
  }
}
