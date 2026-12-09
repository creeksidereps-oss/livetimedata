// src/lib/events/franchise/fanout.ts
//
// Batched, cron-safe franchise fan-out engine.
// Instead of fanning out 1,000+ store events inside one blocking HTTP/Server Action request,
// events are enqueued into `franchise_fanout_jobs` and drained in polite batches (default 150 stores)
// by the staggered 5-minute cron workers (~1,800 stores/hour, zero Vercel timeouts).
// Every single published row still passes through `publishEvent()` (the single intake gate).

import { pool } from "@/lib/db";
import { publishEvent, startTimeProblem } from "@/lib/events/intake/publishEvent";

export interface FranchiseEventPayload {
  title: string;
  details: string;
  category: string;
  venue?: string | null;
  hostingEntity?: string | null;
  startTime: string;
  eventDate: string; // YYYY-MM-DD
  officialInfoUrl?: string | null;
  registrationUrl?: string | null;
  affiliateUrl?: string | null;
  eventFlyerUrl?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  socialUrls?: string | null;
  userName?: string | null;
  userEmail?: string | null;
  userPhone?: string | null;
  /** Optional ISO-2 country filter (e.g. ["US","CA"] or ["GB","IE"]) for global franchises */
  countryCodes?: string[] | null;
  /** Optional seed event address to skip exact duplicate on the seed store */
  seedEventId?: number | null;
}

export async function enqueueFranchiseFanout(
  franchiseId: number,
  payload: FranchiseEventPayload
): Promise<{ ok: true; jobId: number; totalLocations: number } | { ok: false; error: string }> {
  const title = String(payload.title || "").trim();
  const eventDate = String(payload.eventDate || "").slice(0, 10);
  const startTime = String(payload.startTime || "").trim();

  if (!title || title.length < 3) return { ok: false, error: "Event title is required." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return { ok: false, error: "Valid event date (YYYY-MM-DD) is required." };
  const sp = startTimeProblem(startTime);
  if (sp) return { ok: false, error: `Confirmed start time is required (no TBD/TBA): ${sp}` };

  const fRes = await pool.query(`SELECT id, name FROM franchises WHERE id = $1`, [franchiseId]);
  if (!fRes.rows[0]) return { ok: false, error: `Franchise #${franchiseId} not found.` };

  const countryCodes = Array.isArray(payload.countryCodes)
    ? payload.countryCodes.map((c) => String(c || "").trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c))
    : [];

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt
     FROM franchise_locations
     WHERE franchise_id = $1
       AND is_active = TRUE
       AND COALESCE(street_address, local_address, '') ~ '\\d'
       AND ($2::text[] IS NULL OR UPPER(COALESCE(country_code, '')) = ANY($2::text[]))`,
    [franchiseId, countryCodes.length ? countryCodes : null]
  );
  const totalLocations = countRes.rows[0]?.cnt || 0;
  if (totalLocations === 0) {
    return { ok: false, error: `Zero active store locations with street addresses found for ${fRes.rows[0].name}.` };
  }

  const storedPayload = {
    details: String(payload.details || "").trim(),
    category: String(payload.category || "Family Friendly").trim(),
    venue: payload.venue ? String(payload.venue).trim() : fRes.rows[0].name,
    hostingEntity: payload.hostingEntity ? String(payload.hostingEntity).trim() : fRes.rows[0].name,
    officialInfoUrl: payload.officialInfoUrl ? String(payload.officialInfoUrl).trim() : null,
    registrationUrl: payload.registrationUrl ? String(payload.registrationUrl).trim() : null,
    affiliateUrl: payload.affiliateUrl ? String(payload.affiliateUrl).trim() : null,
    eventFlyerUrl: payload.eventFlyerUrl ? String(payload.eventFlyerUrl).trim() : null,
    contactEmail: payload.contactEmail ? String(payload.contactEmail).trim() : null,
    contactPhone: payload.contactPhone ? String(payload.contactPhone).trim() : null,
    socialUrls: payload.socialUrls ? String(payload.socialUrls).trim() : null,
    userName: payload.userName ? String(payload.userName).trim() : null,
    userEmail: payload.userEmail ? String(payload.userEmail).trim() : null,
    userPhone: payload.userPhone ? String(payload.userPhone).trim() : null,
    countryCodes: countryCodes.length ? countryCodes : null,
  };

  const ins = await pool.query(
    `INSERT INTO franchise_fanout_jobs
       (franchise_id, seed_event_id, title, event_date, start_time, payload, status, total_locations)
     VALUES ($1, $2, $3, $4::date, $5, $6::jsonb, 'queued', $7)
     RETURNING id`,
    [franchiseId, payload.seedEventId ?? null, title, eventDate, startTime, JSON.stringify(storedPayload), totalLocations]
  );

  return { ok: true, jobId: ins.rows[0].id as number, totalLocations };
}

export interface FanoutBatchResult {
  idle: boolean;
  jobId?: number;
  franchiseName?: string;
  processed?: number;
  published?: number;
  pending?: number;
  duplicate?: number;
  rejected?: number;
  retry?: number;
  completed?: boolean;
  error?: string;
}

function buildStoreVenueName(franchiseName: string, baseVenue: string | null, storeName: string | null): string {
  const brand = (baseVenue || franchiseName || "").trim();
  const s = (storeName || "").trim();
  if (!s) return brand;
  // If storeName already contains the brand (e.g. "Inverness Lowe's"), use it directly
  const normBrand = brand.toLowerCase().replace(/[^a-z0-9]/g, "");
  const normStore = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normBrand && normStore.includes(normBrand)) return s;
  return `${brand} - ${s}`;
}

/**
 * Claims at most one queued franchise fan-out job and processes up to `batchSize` stores
 * through `publishEvent()` within `maxDurationMs`. Safe to invoke from all staggered cron workers.
 */
export async function processFranchiseFanoutBatch(
  opts: { batchSize?: number; maxDurationMs?: number; jobId?: number } = {}
): Promise<FanoutBatchResult> {
  const batchSize = opts.batchSize ?? 150;
  const maxDurationMs = opts.maxDurationMs ?? 45_000;
  const deadline = Date.now() + maxDurationMs;

  // Atomically claim one ready job using FOR UPDATE SKIP LOCKED
  const client = await pool.connect();
  let job: any = null;
  try {
    await client.query("BEGIN");
    const claimSql = opts.jobId
      ? `SELECT j.*, f.name AS franchise_name
         FROM franchise_fanout_jobs j
         JOIN franchises f ON f.id = j.franchise_id
         WHERE j.id = $1 AND j.status IN ('queued', 'running') AND (j.locked_until IS NULL OR j.locked_until < NOW())
         FOR UPDATE OF j SKIP LOCKED
         LIMIT 1`
      : `SELECT j.*, f.name AS franchise_name
         FROM franchise_fanout_jobs j
         JOIN franchises f ON f.id = j.franchise_id
         WHERE j.status IN ('queued', 'running') AND (j.locked_until IS NULL OR j.locked_until < NOW())
         ORDER BY j.id ASC
         FOR UPDATE OF j SKIP LOCKED
         LIMIT 1`;
    const claimed = await client.query(claimSql, opts.jobId ? [opts.jobId] : []);
    if (!claimed.rows[0]) {
      await client.query("COMMIT");
      return { idle: true };
    }
    job = claimed.rows[0];
    await client.query(
      `UPDATE franchise_fanout_jobs
       SET status = 'running', locked_until = NOW() + INTERVAL '4 minutes', updated_at = NOW()
       WHERE id = $1`,
      [job.id]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const counts = { processed: 0, published: 0, pending: 0, duplicate: 0, rejected: 0, retry: 0 };
  const sampleErrors: string[] = [];
  let cursor = Number(job.last_location_id) || 0;

  try {
    const payload = (job.payload || {}) as Record<string, any>;
    const countryCodes: string[] | null =
      Array.isArray(payload.countryCodes) && payload.countryCodes.length ? payload.countryCodes : null;

    const locsRes = await pool.query(
      `SELECT id, store_name, street_address, city_name, state_name, postal_code, country_code,
              latitude, longitude, store_url, local_address
       FROM franchise_locations
       WHERE franchise_id = $1
         AND is_active = TRUE
         AND id > $2
         AND COALESCE(street_address, local_address, '') ~ '\\d'
         AND ($4::text[] IS NULL OR UPPER(COALESCE(country_code, '')) = ANY($4::text[]))
       ORDER BY id ASC
       LIMIT $3`,
      [job.franchise_id, cursor, batchSize, countryCodes]
    );

    const eventDateStr =
      job.event_date instanceof Date ? job.event_date.toISOString().slice(0, 10) : String(job.event_date).slice(0, 10);

    for (const loc of locsRes.rows) {
      if (Date.now() > deadline) break;

      const cleanAddress =
        loc.local_address && !String(loc.local_address).includes("|")
          ? String(loc.local_address).trim()
          : [loc.street_address, loc.city_name, [loc.state_name, loc.postal_code].filter(Boolean).join(" "), loc.country_code !== "US" ? loc.country_code : null]
              .filter(Boolean)
              .join(", ");

      const venue = buildStoreVenueName(job.franchise_name, payload.venue || null, loc.store_name || null);
      const res = await publishEvent({
        origin: "admin_curation",
        title: job.title,
        details: payload.details || "",
        category: payload.category || "Family Friendly",
        venue,
        venueAddress: cleanAddress,
        hostingEntity: payload.hostingEntity || job.franchise_name,
        startTime: job.start_time,
        eventDate: eventDateStr,
        location: {
          city: loc.city_name || null,
          region: loc.state_name || null,
          country: loc.country_code || null,
          address: cleanAddress,
          lat: loc.latitude ?? null,
          lon: loc.longitude ?? null,
          sourceUrl: loc.store_url || payload.officialInfoUrl || null,
        },
        source: "Corporate Franchise Fan Out",
        sourceUrl: payload.officialInfoUrl || loc.store_url || null,
        franchiseId: job.franchise_id,
        officialInfoUrl: payload.officialInfoUrl || loc.store_url || null,
        registrationUrl: payload.registrationUrl || null,
        affiliateUrl: payload.affiliateUrl || null,
        eventFlyerUrl: payload.eventFlyerUrl || null,
        contactEmail: payload.contactEmail || null,
        contactPhone: payload.contactPhone || null,
        socialUrls: payload.socialUrls || null,
        userName: payload.userName || null,
        userEmail: payload.userEmail || null,
        userPhone: payload.userPhone || null,
      });

      counts.processed++;
      if (res.outcome === "published") counts.published++;
      else if (res.outcome === "pending_review") counts.pending++;
      else if (res.outcome === "duplicate") counts.duplicate++;
      else if (res.outcome === "rejected") counts.rejected++;
      else if (res.outcome === "retry") counts.retry++;

      if (res.outcome !== "published" && res.outcome !== "duplicate" && sampleErrors.length < 15) {
        sampleErrors.push(`#${loc.id} ${loc.city_name}, ${loc.state_name || ""}: ${res.outcome} (${res.reasons.join(",")})`);
      }

      cursor = loc.id;
    }

    // Check whether any active locations remain after our cursor
    const remRes = await pool.query(
      `SELECT 1 FROM franchise_locations
       WHERE franchise_id = $1
         AND is_active = TRUE
         AND id > $2
         AND COALESCE(street_address, local_address, '') ~ '\\d'
         AND ($3::text[] IS NULL OR UPPER(COALESCE(country_code, '')) = ANY($3::text[]))
       LIMIT 1`,
      [job.franchise_id, cursor, countryCodes]
    );
    const completed = remRes.rows.length === 0;
    const errorNote = sampleErrors.length ? sampleErrors.join(" | ").slice(0, 1500) : null;

    await pool.query(
      `UPDATE franchise_fanout_jobs SET
         status = $2,
         processed_count = processed_count + $3,
         published_count = published_count + $4,
         pending_count = pending_count + $5,
         duplicate_count = duplicate_count + $6,
         rejected_count = rejected_count + $7,
         retry_count = retry_count + $8,
         last_location_id = $9,
         locked_until = NULL,
         error_summary = COALESCE($10, error_summary),
         updated_at = NOW(),
         completed_at = CASE WHEN $11::boolean THEN NOW() ELSE completed_at END
       WHERE id = $1`,
      [
        job.id,
        completed ? "completed" : "queued",
        counts.processed,
        counts.published,
        counts.pending,
        counts.duplicate,
        counts.rejected,
        counts.retry,
        cursor,
        errorNote,
        completed,
      ]
    );

    return {
      idle: false,
      jobId: job.id,
      franchiseName: job.franchise_name,
      ...counts,
      completed,
    };
  } catch (err: any) {
    // Release lock so next cron tick can resume safely from last committed cursor
    await pool
      .query(
        `UPDATE franchise_fanout_jobs
         SET status = 'queued', locked_until = NULL, error_summary = $2, updated_at = NOW()
         WHERE id = $1`,
        [job.id, String(err?.message || err).slice(0, 1000)]
      )
      .catch(() => {});
    return {
      idle: false,
      jobId: job.id,
      franchiseName: job.franchise_name,
      ...counts,
      completed: false,
      error: err?.message || String(err),
    };
  }
}
