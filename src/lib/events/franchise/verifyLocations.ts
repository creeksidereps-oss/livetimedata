// src/lib/events/franchise/verifyLocations.ts
//
// Pre-verifies franchise_locations rows through resolveLocation() so fan-out crons
// run fast and reliably with zero unverified/defaulted locations.

import { pool } from "@/lib/db";
import { resolveLocation } from "@/lib/events/location/resolveLocation";

export interface VerifySummary {
  checked: number;
  verified: number;
  failed: number;
  errors: string[];
}

export async function verifyFranchiseLocations(
  franchiseId: number,
  opts: { limit?: number; concurrency?: number; forceAll?: boolean } = {}
): Promise<VerifySummary> {
  const limit = opts.limit ?? 1000;
  const concurrency = opts.concurrency ?? 6;

  const { rows } = await pool.query(
    `SELECT id, store_name, street_address, city_name, state_name, postal_code, country_code, local_address
     FROM franchise_locations
     WHERE franchise_id = $1
       AND is_active = TRUE
       AND ($2::boolean OR location_verified_at IS NULL)
     ORDER BY id ASC
     LIMIT $3`,
    [franchiseId, Boolean(opts.forceAll), limit]
  );

  const summary: VerifySummary = { checked: rows.length, verified: 0, failed: 0, errors: [] };
  if (!rows.length) return summary;

  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (idx < rows.length) {
        const row = rows[idx++];
        const res = await resolveLocation({
          city: row.city_name || null,
          region: row.state_name || null,
          country: row.country_code || null,
          address: row.local_address || row.street_address || null,
        });

        if (res.ok) {
          const loc = res.location;
          await pool.query(
            `UPDATE franchise_locations SET
               city_name = $2,
               state_name = COALESCE($3, state_name),
               country_code = $4,
               city_slug = $5,
               latitude = $6,
               longitude = $7,
               timezone = $8,
               location_verified_at = NOW(),
               location_verify_error = NULL
             WHERE id = $1`,
            [
              row.id,
              loc.cityName,
              loc.admin1 || row.state_name || null,
              loc.countryCode,
              loc.citySlug,
              loc.lat,
              loc.lon,
              loc.timezone,
            ]
          );
          summary.verified++;
        } else {
          await pool.query(
            `UPDATE franchise_locations SET
               location_verified_at = NULL,
               location_verify_error = $2
             WHERE id = $1`,
            [row.id, `${res.reason}: ${res.detail}`]
          );
          summary.failed++;
          if (summary.errors.length < 25) {
            summary.errors.push(`#${row.id} (${row.city_name}, ${row.state_name || ""}): ${res.reason}`);
          }
        }
      }
    })
  );

  return summary;
}
