// src/db/schema.ts
import { pgTable, serial, text, integer, boolean, timestamp, doublePrecision, bigint, jsonb } from "drizzle-orm/pg-core";

export const cities = pgTable("cities", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  admin1: text("admin1"),
  countryCode: text("country_code"),
  countryName: text("country_name"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  population: integer("population"),
  timezone: text("timezone"),
});

export const cityReports = pgTable("city_reports", {
  id: serial("id").primaryKey(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  cityName: text("city_name"),
  stateName: text("state_name"),
  reportType: text("report_type").notNull(),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const userContributions = pgTable("user_contributions", {
  id: serial("id").primaryKey(),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  countryCode: text("country_code"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  cityPageUrl: text("city_page_url"),
  interestingInsights: text("interesting_insights"),
  localKnowledge: text("local_knowledge"),
  content: text("content"),
  pointsOfInterests: text("points_of_interest"),
  webcamLinks: text("webcam_links"),
  suggestionsCorrections: text("suggestions_corrections"),
  additionalNotes: text("additional_notes"),
  userName: text("user_name"),
  userEmail: text("user_email").notNull(),
  organizationGroup: text("organization_group"),
  promoReferenceCode: text("promo_reference_code"),
  ageComplianceStatus: text("age_compliance_status").default("verified_adult"),
  status: text("status").default("pending_review"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const webcams = pgTable("webcams", {
  id: serial("id").primaryKey(),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  country: text("country"),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  source: text("source").default("Unknown Source"),
  status: text("status").default("live"),
  embedUrl: text("embed_url"),
  imageUrl: text("image_url"),
  viewCount: integer("view_count").default(0),
  reportCount: integer("report_count").default(0),
  displayOrder: integer("display_order").default(0),
  isOperational: boolean("is_operational").default(true),
  isPremium: boolean("is_premium").default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const venueProfiles = pgTable("venue_profiles", {
  id: serial("id").primaryKey(),
  venueName: text("venue_name").notNull().unique(),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  contactEmail: text("contact_email"),
  websiteUrl: text("website_url"),
  isTrustedSource: boolean("is_trusted_source").default(false), // Whitelist flag bypass option
  lastOutreachDate: timestamp("last_outreach_date"), // B2B anti-spam cooldown protection parameter
  createdAt: timestamp("created_at").defaultNow(),
});

export const franchises = pgTable("franchises", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  corporateEmail: text("corporate_email"),
  eventsUrl: text("events_url"),
  scheduleNotes: text("schedule_notes"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const franchiseLocations = pgTable("franchise_locations", {
  id: serial("id").primaryKey(),
  franchiseId: integer("franchise_id").notNull(),
  storeName: text("store_name"),
  streetAddress: text("street_address"),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  postalCode: text("postal_code"),
  countryCode: text("country_code"),
  citySlug: text("city_slug"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  timezone: text("timezone"),
  storeUrl: text("store_url"),
  localAddress: text("local_address"),
  isActive: boolean("is_active").default(true).notNull(),
  locationVerifiedAt: timestamp("location_verified_at"),
  locationVerifyError: text("location_verify_error"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const franchiseFanoutJobs = pgTable("franchise_fanout_jobs", {
  id: serial("id").primaryKey(),
  franchiseId: integer("franchise_id").notNull(),
  seedEventId: integer("seed_event_id"),
  title: text("title").notNull(),
  eventDate: timestamp("event_date").notNull(),
  startTime: text("start_time").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status").default("queued").notNull(),
  totalLocations: integer("total_locations").default(0).notNull(),
  processedCount: integer("processed_count").default(0).notNull(),
  publishedCount: integer("published_count").default(0).notNull(),
  pendingCount: integer("pending_count").default(0).notNull(),
  duplicateCount: integer("duplicate_count").default(0).notNull(),
  rejectedCount: integer("rejected_count").default(0).notNull(),
  retryCount: integer("retry_count").default(0).notNull(),
  lastLocationId: integer("last_location_id").default(0).notNull(),
  lockedUntil: timestamp("locked_until"),
  errorSummary: text("error_summary"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  completedAt: timestamp("completed_at"),
});

export const events = pgTable("events", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  countryCode: text("country_code"),
  franchiseId: integer("franchise_id"),
  category: text("category").notNull(), 
  venue: text("venue").notNull(),
  venueAddress: text("venue_address"),
  hostingEntity: text("hosting_entity"), // Sponsor, presenter, or organizer details profile
  source: text("source").default("Internal Submission"), // Ingestion track ledger identifier
  startTime: text("start_time").notNull(), 
  eventDate: timestamp("event_date").notNull(), 
  details: text("details").notNull(),
  affiliateUrl: text("affiliate_url"), 
  registrationUrl: text("registration_url"), // Vendor applications or signups loaded in modal layers
  viewCount: integer("view_count").default(0), // Monetization upsell impression validation metric
  status: text("status").default("pending_review"), // live, pending_review, needs_info, legal_hold
  
  // Premium Registry & Contact Data Fields
  userName: text("user_name"),
  userEmail: text("user_email"),
  userPhone: text("user_phone"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  officialInfoUrl: text("official_info_url"),
  socialUrls: text("social_urls"),
  eventFlyerUrl: text("event_flyer_url"),

  // AI Moderation & Fast Approval Fields
  rejectionReason: text("rejection_reason"),
  resubmitToken: text("resubmit_token"),
  autoApprovedAt: timestamp("auto_approved_at"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const emailContacts = pgTable("email_contacts", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  category: text("category").notNull(), // e.g., 'High School AD', 'Photographer', 'Business'
  cityName: text("city_name"),
  stateName: text("state_name"),
  countryCode: text("country_code"),
  status: text("status").default("active"), // active, bounced, complained, unsubscribed
  source: text("source").default("Manual Import"),
  metadata: jsonb("metadata"), // flexible field for demographics, tags, etc.
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const outreachTargets = pgTable("outreach_targets", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  category: text("category").notNull(), // e.g. "Sports Teams", "Museums"
  website: text("website"),
  city: text("city"),
  state: text("state"),
  country: text("country").default("US"),
  metadata: jsonb("metadata"), // stores specific details like Sport, League
  isEmailVerified: boolean("is_email_verified").default(false), // Flips to true when the Agent moves them to email_contacts
  createdAt: timestamp("created_at").defaultNow(),
});

export const emailCampaigns = pgTable("email_campaigns", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  subject: text("subject").notNull(),
  htmlContent: text("html_content").notNull(),
  targetCategory: text("target_category"),
  targetState: text("target_state"),
  status: text("status").default("draft"), // draft, scheduled, sending, completed, paused
  scheduledFor: timestamp("scheduled_for"),
  sentCount: integer("sent_count").default(0),
  bounceCount: integer("bounce_count").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const emailLogs = pgTable("email_logs", {
  id: serial("id").primaryKey(),
  campaignId: integer("campaign_id"),
  contactId: integer("contact_id").notNull(),
  email: text("email").notNull(),
  status: text("status").default("sent"), // sent, bounced, complained
  awsMessageId: text("aws_message_id"),
  errorMessage: text("error_message"),
  sentAt: timestamp("sent_at").defaultNow(),
});

export const photos = pgTable("photos", {
  id: serial("id").primaryKey(),
  cityName: text("city_name").notNull(),
  stateName: text("state_name"),
  title: text("title").notNull(),
  imageUrl: text("image_url").notNull(),
  source: text("source").default("User Submission"), // Print On Demand source, user upload, etc.
  photographerName: text("photographer_name"),
  rightsReleased: boolean("rights_released").default(false), // For POD
  status: text("status").default("pending_review"), // live, pending_review, rejected
  viewCount: integer("view_count").default(0),
  displayOrder: integer("display_order").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const sources = pgTable("sources", {
  id: serial("id").primaryKey(),
  url: text("url").notNull().unique(),
  sourceType: text("source_type").default("venue").notNull(), // venue, organizer, artist_tour, ticket_platform, public_calendar
  name: text("name"),
  cityName: text("city_name"),
  stateName: text("state_name"),
  scrapeIntervalDays: integer("scrape_interval_days").default(30), // Monthly rescrape interval during build phase (30-day review window)
  scrapeHorizonMonths: integer("scrape_horizon_months").default(12), // Up to 12 months forward-looking scrape depth
  lastScrapedAt: timestamp("last_scraped_at"),
  nextScrapeDue: timestamp("next_scrape_due").defaultNow(),
  status: text("status").default("active"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const performers = pgTable("performers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  type: text("type").default("band"), // band, solo_artist, sports_team, theater_troupe, other
  tourPageUrl: text("tour_page_url"),
  officialSite: text("official_site"),
  contactEmail: text("contact_email"),
  tourScrapedAt: timestamp("tour_scraped_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Universal Entity Graph Tables (Discovery Lifecycle)
export const entities = pgTable("entities", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  normalizedName: text("normalized_name").notNull(),
  entityType: text("entity_type").notNull(), // mobile_food_vendor, venue, brewery, winery, festival, farmers_market, performer, organization, attraction
  subtype: text("subtype"), // food_truck, food_trailer, food_van, food_cart, market_stall, pop_up, hawker, kiosk, other
  cuisines: jsonb("cuisines"), // Array of cuisines, e.g. ["BBQ", "Tacos", "Craft Coffee"]
  cityName: text("city_name"),
  stateName: text("state_name"),
  countryCode: text("country_code").default("US"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  websiteUrl: text("website_url"),
  imageUrl: text("image_url"),
  logoUrl: text("logo_url"),
  phone: text("phone"),
  email: text("email"),
  socialLinks: jsonb("social_links"), // { facebook?: string, instagram?: string, tiktok?: string, etc. }
  verificationStatus: text("verification_status").default("discovered"), // discovered, needs_review, verified, published, inactive
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const entityRelationships = pgTable("entity_relationships", {
  id: serial("id").primaryKey(),
  sourceEntityId: integer("source_entity_id").notNull(),
  relationshipType: text("relationship_type").notNull(), // serves_at, hosts, features_vendor, features_performer, organized_by, sponsored_by, located_at
  targetEntityId: integer("target_entity_id").notNull(),
  sourceUrl: text("source_url"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const appearances = pgTable("appearances", {
  id: serial("id").primaryKey(),
  entityId: integer("entity_id").notNull(),
  venueEntityId: integer("venue_entity_id"),
  eventId: integer("event_id"),
  eventDate: timestamp("event_date").notNull(),
  startTime: text("start_time"),
  endTime: text("end_time"),
  isRecurring: boolean("is_recurring").default(false),
  recurrenceRule: text("recurrence_rule"),
  sourceUrl: text("source_url"),
  status: text("status").default("published"), // published, cancelled, pending_review
  notifiedAt: timestamp("notified_at"), // Timestamp when batch digest notification was sent to vendor
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Dedicated Sale-Type Auction & Estate House Schedule Sources
// Strictly isolated from regular spider discovery (`sources` / `/api/cron/spider-lifecycle`).
// Crawled ONLY by `/api/cron/scrape-yardsales` and published via publishEvent({ origin: "yardsale", kind: "sale" }).
export const saleHouseSources = pgTable("sale_house_sources", {
  id: serial("id").primaryKey(),
  companyName: text("company_name").notNull(),
  businessType: text("business_type").default("Auction House").notNull(), // 'Auction House' | 'Estate Sale / Liquidation'
  scheduleUrl: text("schedule_url").notNull().unique(),
  scheduleType: text("schedule_type"), // 'Direct Website Page' | 'Homepage Schedule' | 'HiBid Storefront' | 'HiBid Company Page' | 'EstateSales.net Page'
  websiteUrl: text("website_url"),
  newsletterUrl: text("newsletter_url"),
  email: text("email"),
  phone: text("phone"),
  address: text("address"),
  cityName: text("city_name"),
  admin1: text("admin1"), // State / Province / Territory (no default)
  countryCode: text("country_code"), // ISO country code (no default)
  licenseNumber: text("license_number"),
  sourcesTag: text("sources_tag"),
  status: text("status").default("active").notNull(), // active, paused, failed
  consecutiveFailures: integer("consecutive_failures").default(0).notNull(),
  lastError: text("last_error"),
  lastScrapedAt: timestamp("last_scraped_at"),
  nextScrapeDue: timestamp("next_scrape_due").defaultNow(),
  lastFoundAt: timestamp("last_found_at"),
  totalListingsFound: integer("total_listings_found").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});