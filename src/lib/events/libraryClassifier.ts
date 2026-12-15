// src/lib/events/libraryClassifier.ts
//
// Shared, pure, zero-dependency classifier for public & university library events.
//
// Why: Most library events are storytimes, toddler "Music & Movement", tech help,
// adaptive programs, book clubs, chess/Lego clubs, workshops, and lectures — NOT concerts.
// Previously, two bugs put 4,100+ library events into "Concerts & Live Music":
//   1. WordPress Tribe calendars output `"performer": "Organization"` in JSON-LD.
//   2. Generic keyword matching triggered "Concerts & Live Music" whenever the word
//      "music" appeared anywhere in a library program's description.
//
// A small number of library events ARE genuine concerts (recitals, chamber music,
// library concert series, live string/jazz performances). This module preserves those
// true library concerts while routing all other library programs to accurate categories.

// Matches public/academic libraries while excluding cocktail bars/lounges like "Betty Lou's Library"
// or synth/tool lending clubs like "Synth Library Portland" when appropriate.
const LIBRARY_VENUE_RE =
  /\b(public\s+librar(?:y|ies)|county\s+librar(?:y|ies)|regional\s+librar(?:y|ies)|branch\s+librar(?:y|ies)|central\s+librar(?:y|ies)|main\s+librar(?:y|ies)|downtown\s+librar(?:y|ies)|free\s+librar(?:y|ies)|memorial\s+librar(?:y|ies)|presidential\s+librar(?:y|ies)|medical\s+librar(?:y|ies)|university\s+librar(?:y|ies)|campus\s+librar(?:y|ies)|school\s+librar(?:y|ies)|community\s+librar(?:y|ies)|city\s+librar(?:y|ies)|town\s+librar(?:y|ies)|district\s+librar(?:y|ies)|northgate\s+library|blake\s+library|hill\s+library|morris\s+library|watson\s+library|knight\s+library|jerome\s+library|bibliothek|bibliothèque|biblioteca|imaginon|south\s+county\s+regional|north\s+county\s+regional|independence\s+regional|reynolda\s+manor\s+branch|clemmons\s+branch)\b/i;

const LIBRARY_SOURCE_RE =
  /\b(bibliocommons\.com|libcal\.com|libnet\.info|communico\.us|cmlibrary|wakegov\.com\/libraries|trvrl\.org|librarycalendar|minerva\.oh\.us\/venue\/minerva-public-library|wheatonlibrary|kearnylibrary|nypl\.org|calgarylibrary|ncsu\.edu\/libraries|ku\.edu\/libraries)\b/i;

const NON_LIBRARY_BAR_OR_CLUB_RE = /\b(betty\s+lou['’]?s\s+library|the\s+library\s+(?:bar|lounge|pub|tavern|saloon|nightclub)|library\s+tap\s+house)\b/i;

export function isLibraryEvent(
  venue?: string | null,
  source?: string | null,
  title?: string | null
): boolean {
  const v = (venue || "").trim();
  const s = (source || "").trim();
  const t = (title || "").trim();

  if (NON_LIBRARY_BAR_OR_CLUB_RE.test(v) || NON_LIBRARY_BAR_OR_CLUB_RE.test(t)) {
    return false;
  }

  if (LIBRARY_VENUE_RE.test(v) || LIBRARY_SOURCE_RE.test(s)) return true;

  // Generic "... Library" venue (excluding bars/lounges caught above)
  if (/\blibrar(?:y|ies)\b/i.test(v)) return true;

  // Library explicitly named in title (e.g. "Storytime at Spruce Pine Library", "Northstar Classes @Avery County Public Library")
  if (/\b(public\s+library|county\s+library|branch\s+library|@\s*[a-z\s]*library|at\s+the\s+[a-z\s-]*library|–\s*[a-z\s]*public\s+library)\b/i.test(t)) {
    return true;
  }

  return false;
}

// Programs at libraries that are NEVER concerts even if the title or description mentions music/songs/band/rhythm
const LIBRARY_NON_CONCERT_TITLE_RE =
  /\b(story\s*time|storytime|story\s+explorers|book\s+beginnings|music\s*(?:&|and)\s*movement|mini\s+mozarts|sing[- ]?along|lapsit|toddler|babies|baby|preschool(?:ers?)?|adaptive\s+experiences?|sensory|chess|tabletop|gamers?|gaming|pixel\s+playtime|roblox|minecraft|board\s+games?|lego\s+club|yarn\s+club|sit\s*(?:&|and)\s*stitch|fiber\s+arts|knit(?:ting)?|crochet|sewing|tech\s+help|northstar\s+class|computer\s+skills|guitar\s+lesson|workshop|class(?:es)?|testing\b|exam\b|tutor|homework|book\s+club|reading\s+challenge|book\s+festival|lecture\s+series|conf[eé]rence|author\s+talk|genealog(?:y|ical)|historical\s+society|ukulele\s+circle|acoustic\s+jam|jam\s+session|music\s+meetup|meetup|meet\s+up|sketch\s*(?:&|and)\s*watercolor|art\s+club|zine\s+craft|sticker\s+posters|craft\s+(?:session|day|night)|bookmark|doodle|film\s+screening|family\s+films?|movie\s+night|yoga|tai\s+chi|fitness|petting\s+zoo|magic\s+show|animal\s+show|planetarium|slot\s+car|coffee\s+connection|tween\s+thing|gardeners?|succulents|buds\s*(?:&|and)\s*bubbles|kwanzaa|holiday\s+party|seed\s+library|album\s+viewing|exhibit\s+closing|facilities\s+and\s+resources\s+tour|library\s+is\s+closed|funny\s+bones|varsity\s+girls\s+soccer|zotero|apptainer|cochrane\s+library|autobiography|the\s+pen\.|prima\s+donna|l['’]histoire\s+du\s+jazz|grand\s+market\s+night|back\s+to\s+the\s+library|grimmz\s+fairy\s+tales|board\s+of\s+county\s+commissioners|citizens\s+advisory\s+committee)\b/i;

// Explicit, high-confidence signals that a library event IS genuinely a live musical concert / recital
const LIBRARY_EXPLICIT_CONCERT_TITLE_RE =
  /\b(concerts?|konzert|nachtkonzert|abschlusskonzert|recital|chamber\s+music|string\s+quartet|orchestra\b|symphony|classical\s+music\s+show|holiday\s+music\s+show|harp\s*(?:&|and)\s*silence\s+performance|keyboard\s+ensemble|rozsa\s+arts\s+at\s+the\s+library\s+performance|the\s+music\s+of\s+[a-z]|performs?\s+songs\s+of|live\s+concert|jazz\s+(?:concert|trio|quartet|quintet|ensemble|cabaret))\b/i;

export function isGenuineLibraryConcert(title?: string | null, details?: string | null): boolean {
  const t = (title || "").trim();
  const d = (details || "").trim();
  if (!t) return false;

  // Reject unmistakable non-concert library programs first
  if (LIBRARY_NON_CONCERT_TITLE_RE.test(t)) return false;

  // Title explicitly names a concert / recital / orchestra / chamber performance
  if (LIBRARY_EXPLICIT_CONCERT_TITLE_RE.test(t)) return true;

  // Strong concert phrasing in description ONLY when title doesn't look like a lecture/class/club/kids program
  if (
    /\b(free\s+concerts?|present(?:s|ing)?\s+(?:a\s+)?(?:free\s+)?concert|live\s+concert|chamber\s+music\s+concert|evening\s+of\s+live\s+music|violinist|cellist|pianist|harpist)\b/i.test(
      d
    ) &&
    !/\b(storytime|preschool|babies|toddlers|adaptive|lecture|talk|book\s+club|workshop|class|lesson|screening|film|comedy|stand-up|meetup|jam\s+session|ukulele\s+circle)\b/i.test(
      `${t} ${d}`
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Classifies a non-concert library event into its most accurate LiveTimeData category.
 */
export function classifyLibraryProgramCategory(
  title?: string | null,
  details?: string | null,
  venue?: string | null,
  source?: string | null
): string {
  const t = (title || "").trim();
  const d = (details || "").trim();
  const combined = `${t} ${d}`;

  if (isGenuineLibraryConcert(t, d)) {
    return "Concerts & Live Music";
  }

  // Tours at libraries
  if (/\b(facilities\s+and\s+resources\s+tour|guided\s+tour|library\s+tour|tour\s+de\s+l['’][îi]le)\b/i.test(t)) {
    return /\bconf[eé]rence\b/i.test(t) ? "Lectures" : "Tours";
  }

  // Sports (e.g. school game whose venue string mistakenly says Elem/MS Library)
  if (/\b(varsity|junior\s+varsity|soccer|basketball|football|baseball|volleyball|softball|wrestling)\b/i.test(t)) {
    return "Sports & Recreation";
  }

  // Comedy at libraries (e.g. German Kabarett/Comedy in Bibliothek)
  if (/\b(comedy|stand[- ]?up|kabarett|funny\s+bones)\b/i.test(combined)) {
    return "Comedy";
  }

  // Lectures / Talks / Author Events / Conférences
  if (
    /\b(lecture\s+series|lecture|conf[eé]rence|author\s+talk|autobiography|l['’]histoire\s+du|the\s+pen\.\s+the\s+people|prima\s+donna|genealog(?:y|ical)\s+historical\s+society)\b/i.test(
      t
    )
  ) {
    return "Lectures";
  }

  // Classes / Workshops / Tech Help / Testing / Lessons
  if (
    /\b(class(?:es)?|workshop|lesson|tech\s+help|computer\s+skills|northstar|testing\b|exam\b|zotero|apptainer|cochrane\s+library|esl|citizenship|tutor|homework|master\s+gardeners|sewing\s+machine)\b/i.test(
      t
    )
  ) {
    return "Classes";
  }

  // Adaptive / sensory / inclusion programs for adults & teens -> Community & Civic (Other)
  if (/\b(adaptive\s+experiences?|sensory\s+(?:friendly|program|hour))\b/i.test(t)) {
    return "Community & Civic";
  }

  // Kids & Family / Storytime / Toddler Music & Movement / Youth Programs
  if (
    /\b(story\s*time|storytime|story\s+explorers|book\s+beginnings|music\s*(?:&|and)\s*movement|mini\s+mozarts|sing[- ]?along|lapsit|toddlers?|babies|baby|preschool(?:ers?)?|kids|children['’]?s?|tweens?|teens?|youth|lego\s+club|pixel\s+playtime|roblox|minecraft|homeschool|family\s+holiday|family\s+program|family\s+films?|animal\s+show|magic\s+show|petting\s+zoo|planetarium|buds\s*(?:&|and)\s*bubbles|grimmz\s+fairy\s+tales|back\s+to\s+the\s+library|doodle\s*(?:&|and)\s*chill|sticker\s+posters|grades?\s+\d|ages?\s+\d)\b/i.test(
      t
    )
  ) {
    return "Kids & Family";
  }

  // Clubs / Groups / Jams / Meetups / Book Clubs / Craft Circles
  if (
    /\b(book\s+club|reading\s+challenge|chess|tabletop|gamers?|yarn\s+club|sit\s*(?:&|and)\s*stitch|fiber\s+arts|ukulele\s+circle|acoustic\s+jam|bluegrass\s+jam|jam\s+session|meetup|meet\s+up|sketch\s*(?:&|and)\s*watercolor|art\s+club|slot\s+car)\b/i.test(
      t
    )
  ) {
    return "Clubs / Groups";
  }

  // Health & Wellness (Yoga, Tai Chi, Fitness)
  if (/\b(yoga|tai\s+chi|meditation|fitness|wellness)\b/i.test(t)) {
    return "Health & Wellness";
  }

  // Festivals / Markets
  if (/\b(book\s+festival|grand\s+market|kwanzaa)\b/i.test(t)) {
    return "Festivals & Fairs";
  }

  // Arts & Culture (Film Screenings, Exhibits, Crafts, Photo/Album Viewings)
  if (
    /\b(film\s+screening|exhibit|album\s+viewing|paul\s+bowles|craft\s+(?:day|session|night)|art\s+w\/|zine\s+craft)\b/i.test(
      t
    )
  ) {
    return "Arts & Culture";
  }

  // Everything else (Adaptive Experiences, Coffee Connection, Seed Library, Civic/Community) -> Community & Civic (Other/Local)
  return "Community & Civic";
}

/**
 * Intake guard: if a library event arrives categorized as Concerts / Music,
 * verify whether it is actually a genuine library concert; if not, reclassify it cleanly.
 */
export function resolveLibraryCategoryOverride(
  currentCategory: string | null | undefined,
  title?: string | null,
  details?: string | null,
  venue?: string | null,
  source?: string | null
): string | null {
  if (!isLibraryEvent(venue, source, title)) return null;

  const catLow = (currentCategory || "").toLowerCase();
  const isConcertCat = catLow.includes("concert") || catLow.includes("music");
  if (!isConcertCat) return null;

  if (isGenuineLibraryConcert(title, details)) return null;

  return classifyLibraryProgramCategory(title, details, venue, source);
}
