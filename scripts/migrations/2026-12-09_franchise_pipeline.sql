-- Upgrade franchises & franchise_locations for verified store directories
-- and add franchise_fanout_jobs for batched cron fan-out (zero Vercel timeouts).

ALTER TABLE franchises
  ADD COLUMN IF NOT EXISTS events_url TEXT,
  ADD COLUMN IF NOT EXISTS schedule_notes TEXT;

ALTER TABLE franchise_locations
  ADD COLUMN IF NOT EXISTS store_name TEXT,
  ADD COLUMN IF NOT EXISTS street_address TEXT,
  ADD COLUMN IF NOT EXISTS postal_code TEXT,
  ADD COLUMN IF NOT EXISTS country_code TEXT,
  ADD COLUMN IF NOT EXISTS city_slug TEXT,
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS timezone TEXT,
  ADD COLUMN IF NOT EXISTS store_url TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS location_verified_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS location_verify_error TEXT;

CREATE INDEX IF NOT EXISTS idx_franchise_locations_active_cursor
  ON franchise_locations (franchise_id, is_active, id);

CREATE TABLE IF NOT EXISTS franchise_fanout_jobs (
  id SERIAL PRIMARY KEY,
  franchise_id INTEGER NOT NULL REFERENCES franchises(id) ON DELETE CASCADE,
  seed_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  event_date DATE NOT NULL,
  start_time TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_locations INTEGER NOT NULL DEFAULT 0,
  processed_count INTEGER NOT NULL DEFAULT 0,
  published_count INTEGER NOT NULL DEFAULT 0,
  pending_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_location_id INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMP,
  error_summary TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  completed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_franchise_fanout_jobs_status
  ON franchise_fanout_jobs (status, locked_until, id);
