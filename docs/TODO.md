# LiveTimeData To-Do & Future Roadmap

## Event Ingestion

### [ ] Official Meta Graph API — "Connect Your Facebook Page" Partner Integration (Added Dec 9, 2026)
- **Status:** Deferred for later (using Option 1 in the meantime: email intake via `/api/cron/ingest-emails` + `$0` spiders on crawlable websites, `.ics` calendars, and auction platforms).
- **Goal:** Allow local auction houses, churches, and community organizations to opt in and connect their Facebook Page to LiveTimeData so new Page events/posts flow in automatically at `$0` API cost without scraping or anti-bot friction.
- **High-Level Steps When Ready:**
  1. Create a Meta Developer App and complete Meta Business Verification.
  2. Build a **"Connect your Facebook Page"** OAuth flow (partner/organizer UI) to let Page admins authorize LiveTimeData (`pages_show_list`, `pages_read_engagement`, and Page webhook subscription).
  3. Store connected Page IDs and Page access tokens securely in Postgres (with disconnect / token-refresh handling).
  4. Add `/api/webhooks/meta-pages` (`GET` challenge verification + `POST` signed payload handler) that extracts verified event fields and routes everything through `publishEvent()` (`src/lib/events/intake/publishEvent.ts`) and `resolveLocation()` — strictly enforcing in-person only, physical street addresses, no fabricated times, and standard vs. sale listing rules.
  5. Submit for Meta App Review and onboard initial local auction houses and churches.
