// src/lib/events/tourClassifier.ts
//
// Shared, pure, zero-dependency disambiguation classifier for events containing
// the word "tour" (or foreign equivalents like Stadtführung, Visite guidée, etc.).
//
// Used identically by:
//   1. Crawler helpers (src/lib/events/crawl/helpers.ts)
//   2. JSON-LD parser guard (src/lib/events/crawl/parsers.ts)
//   3. Central intake gate (src/lib/events/intake/publishEvent.ts)
//   4. Frontend category normalizer (src/components/EventsBlock.tsx)
//
// Why: "tour" is heavily overloaded — it can mean a facility/park/museum/city
// guided tour ("Fort Macon Daily Tour"), a film festival tour ("Banff Mountain
// Film Festival World Tour"), a sports tour ("PBR Unleash The Beast Tour"),
// a comedy/Broadway tour, OR a music artist's concert tour ("World Tour 2026").
// Never classify bare "tour" as a Concert without checking context and venue!

export type TourClassification =
  | "facility_tour"
  | "film_tour"
  | "sports_tour"
  | "comedy_tour"
  | "stage_tour"
  | "book_tour"
  | "exhibition"
  | "concert_tour"
  | "none";

const HAS_TOUR_WORD_RE =
  /\b(tours?|touring|stadtführung(?:en)?|stadtrundgang|stadtrundfahrt|führungen|führung|visites?\s+guidées?|visitas?\s+guiadas?|rondleiding(?:en)?)\b/i;

// 1. Film festival tours (never Concerts)
const FILM_TOUR_RE =
  /\b(film\s+tour|film\s+festival\b.*\btour|mountain\s+film\b.*\btour|ocean\s+film\b.*\btour|outdoor\s+film\b.*\btour|fly\s+fishing\s+film\b.*\btour|bike\s+film\b.*\btour|ski\s+film\b.*\btour|adventure\s+film\b.*\btour|brit\s+rock\s+film\b.*\btour|kurz\.?film\.?tour|eoft\b)\b/i;

// 2. Sports / athletic / rodeo / skiing / monster-truck tours (never Concerts)
const SPORTS_TOUR_RE =
  /\b(pga\s+tour|lpga\s+tour|atp\s+tour|wta\s+tour|pbr\b.*\btour|unleash\s+the\s+beast\s+tour|harlem\s+globetrotters|monster\s+jam|monster\s+x\s+tour|hot\s+wheels\b.*\btour|world\s+rookie\s+tour|ski\s+touring|biathlon[- ]?test\s+tour|cross[- ]?country\s+skiing[- ]?test\s+tour|weiler-la-tour|tour\s+de\s+(?:france|suisse|romandie|california|georgia|utah)|bass\s+tour|fishing\s+tour|golf\s+tour|pickleball\s+tour|disc\s+golf\s+tour|cornhole\s+tour|bowling\s+tour|rodeo\s+tour|skating\s+tour)\b/i;

// 3. Explicit comedy / kabarett tours
const COMEDY_TOUR_RE =
  /\b(comedy\s+tour|stand[- ]?up\b.*\btour|kabarett\b.*\btour|stand\s+up\s+komitee)\b/i;

// 4. Explicit stage / Broadway / kids live / musical theater tours (not Concerts)
const STAGE_TOUR_RE =
  /\b(national\s+broadway\s+tour|broadway\s+tour|bluey['’]?s\s+big\s+play|be\s+like\s+blippi|dancing\s+with\s+the\s+stars|sandtheater\s+on\s+tour|das\s+musical\b.*\btour|rupaul['’]?s\s+drag\s+race\b.*\btour)\b/i;

// 5. Explicit book / author / lecture tours
const BOOK_TOUR_RE = /\b(book\s+tours?|author\s+tours?|literary\s+activism)\b/i;

// 6. Strong explicit music/concert signals in the title
const EXPLICIT_MUSIC_TITLE_RE =
  /\b(concert\s+tour|in\s+concert|live\s+in\s+concert|live\s+music|orchestra|symphony|symphonique|choir|choral|gospel|blues|jazz|rock\s+n['’]?\s*roll|metal\s+tour|punk\s+tour|reggae\b.*\btour|acoustic\s+(?:tour|evening|duo|set)|unplugged[- ]?tour|tribute\s+(?:to|memorial\s+tour)|music\s+of\s+the|feat\.?|featuring|with\s+(?:special\s+)?guests?|special\s+guest|support:|zusatzkonzert|weihnachtskonzert|album\s+tour|album\s+release|ep\s+release|record\s+release|records\s+tour|headlin(?:e|ing)\s+tour|farewell\s+tour|world\s+tour|north\s+america(?:n)?\s+tour|u\.?s\.?\s+tour|canad(?:a|ian)\s+tour|european?\s+tour|uk\s+tour|solo\s+tour|club\s+tour|summer\s+tour|winter\s+tour|anniversary\s+tour|r&b\s+tour|hip[- ]?hop\s+tour|emo\s+night\s+tour|classical\s+mystery\s+tour|tenors|band\b|trio\b|quartet\b|quintet\b|starring\b|dragonforce|creedence\s+clearwater)\b/i;

// 7. Unmistakable facility / guided / sightseeing tour phrases in the title
const UNMISTAKABLE_FACILITY_TOUR_RE =
  /\b(daily\s+tours?|weekly\s+tours?|monthly\s+tours?|guided\s+tours?|self[- ]guided\s+tours?|walking\s+tours?|walking\s+porch\s+tours?|bus\s+tours?|trolley\s+tours?|tram\s+tours?|boat\s+tours?|river\s+tours?|kayak\s+tours?|canoe\s+tours?|bike\s+tours?|bicycle\s+tours?|segway\s+tours?|jeep\s+tours?|helicopter\s+tours?|ghost\s+tours?|haunted\s+tours?|paranormal\s+tours?|candlelight\s+(?:christmas\s+)?tours?|christmas\s+candlelight\s+tours?|lamplight\s+tours?|lantern\s+tours?|torchlight\s+tours?|holiday\s+lights?\s+(?:trolley\s+)?tours?|docent(?:[- ]led)?\s+tours?|curator(?:[- ]led|['’]s|s)?\s+tours?|artist[- ]led\s+tours?|staff[- ]led\s+tours?|ranger[- ]led\s+tours?|volunteer[- ]led\s+tours?|interpreter[- ]led\s+tours?|gallery\s+(?:guide\s+)?tours?|collection(?:s|\s*(?:&|and)\s*research)?\s+tours?|exhibition\s+tours?|exhibit\s+tours?|public\s+tours?|drop[- ]?in\s+(?:guided\s+|collection\s+)?tours?|behind[- ]the[- ]scenes?\s+tours?|backstage\s+tours?|highlights?\s+tours?|spotlight\s+tours?|heritage\s+tours?|history\s+tours?|historic(?:al)?\s+tours?|architecture\s+tours?|architectural\s+tours?|campus\s+tours?|facility\s+tours?|production\s+tours?|studio\s+tours?|mansion\s+tours?|castle\s+tours?|palace\s+tours?|plantation\s+tours?|battleship\s+tours?|lighthouse\s+tours?|museum\s+tours?|photo(?:graphy)?\s+tours?|birding\s+tours?|wildlife\s+tours?|nature\s+tours?|cave\s+tours?|cavern\s+tours?|mine\s+tours?|tour\s+of\s+homes|brewery\s+tours?|winery\s+tours?|vineyard\s+tours?|distillery\s+tours?|food\s+tours?|culinary\s+tours?|tasting\s+tours?|cocktail\s+tasting\s+club\s+tour|downtown\s+tours?|neighborhood\s+tours?|old\s+town\s+tours?|nightlife\s+tours?|true\s+crime\s+tours?|stadtführung(?:en)?|stadtrundgang|stadtrundfahrt|eventtour|nachtwächter|alpaka[- ]?tour|alpaca\s+tour|krimi[- ]?tours?|historix[- ]?tours?|büdchen\s+tour|kölsch\s+tour|tour\s+groups?|virtual\s+tours?|members?[-–— ]only\s+tours?|asl[- ]guided\s+tours?|audio\s+description\s+tours?|described\s+tours?|sensory[- ]friendly\s+tours?|homeschool\s+(?:guided\s+)?tours?|teas?\s*(?:&|and)\s*tours?|masonic\s+temple\s+tours?|drury\s+lane\s+tours?|red\s+caboose\s+tours?|opera\s+house\s+tours?|stage\s+technology\s+tours?|costume\s+department\s+tours?|make[- ]?up\s+department\s+tours?)\b/i;

// 8. Secondary facility / location / area tour patterns in title (when no explicit music signal or concert venue)
const FACILITY_TOUR_TITLE_RE = new RegExp(
  [
    // Home(s) Tour / House Tour ONLY when NOT song/album phrasing ("Long Way Home Tour", "Back At Home Tour", "My House Tour", "Daddy's Home Tour")
    "(?<!\\b(?:way|at|my|your|our|their|his|her|daddy['’]s|mama['’]s|come|coming|back|go|going|bring|close\\s+to|far\\s+from|welcome|stay)\\s+)\\b(?:holiday\\s+|historic(?:al)?\\s+|christmas\\s+|willo\\s+|annual\\s+|candlelight\\s+|captain\\s+[a-z]+\\s+[a-z]+\\s+)?(?:homes?|house)\\s+tours?(?!\\s+20\\d\\d)\\b",
    // "Holiday Home Tour 2026", "2027 Willo Home Tour" (explicit holiday/historic/annual home tour even with year)
    "\\b(?:holiday|historic(?:al)?|christmas|willo|annual|candlelight|victorian|spring|fall|autumn|parade\\s+of)\\s+homes?\\s+tours?\\b",
    // "City Tour", "Harbor/Harbour Tour", "Garden Tour", "Farm Tour" (guarded against "In the City Tour", "The Harbour Tour", "Fools Garden Tour 2027")
    "(?<!\\b(?:in\\s+the|fools)\\s+)\\b(?:city|harbou?r|garden|farm)\\s+tours?(?!\\s+20\\d\\d)\\b",
    // "Tour of <place/collection/house/homes/gardens/city/...>"
    "\\btours?\\s+(?:of\\s+(?:the\\s+|downtown\\s+|historic\\s+)?(?:homes?|houses?|gardens?|galleries?|gallery|museum|collections?|campus|facility|building|mansion|castle|fort|park|city|town|downtown|neighborhood|bowne|georgia|italy|winston|soho|boca\\s+raton|unearthed|hugo|heritage|world['’]s|museum\\s+collections)|with\\s+(?:a\\s+curator|the\\s+repertory|mini\\s+workshop)|for\\s+(?:people|families|kids|children|seniors|members|visitors)|through\\s+(?:the\\s+)?|durch\\s+(?:die|das|den)\\s+|in\\s+the\\s+(?:besthoff|sculpture|garden|galleries|museum|park)|to\\s+blues\\s+sites)\\b",
    // Titles starting with "Tour:" (e.g. "Tour: A Closer Look at the Collection")
    "^\\s*tours?:\\s+",
    // Additional named museum/attraction/seasonal tours
    "\\b(?:christmas\\s+themed\\s+tour|advent\\s+(?:walking\\s+)?tour|weihnachts[- ]?show[- ]?tour|winter\\s+solstice\\s+tarot\\s+tour|kids?['’]?s?\\s+holiday\\s+tours?|explorer\\s+tour|untold\\s+tour|icons\\s+tour|return\\s+to\\s+rainbow\\s+city\\s+tour|civil\\s+rights\\s+tour|ballet\\s+tour|fc\\s+köln\\s+tour|die\\s+ganze\\s+tour|die\\s+dunkle\\s+seite\\s+des\\s+doms\\s+tour|rotlicht\\s+city\\s+tour|guided\\s+tour\\s+opera\\s+house|guided\\s+tour\\s+stage\\s+technology|guided\\s+tour\\s+costume|guided\\s+tour\\s+make[- ]?up|guided\\s+city\\s+tour)\\b",
  ].join("|"),
  "i"
);

// Non-concert facility venues (museums, parks, historic sites, tourism offices, castles, gardens, visitor centers)
// Deliberately excludes dedicated concert/theater venues like "History Toronto", "The Observatory North Park",
// "The Castle Theatre", "The Palace Theatre", "Palace of Fine Arts", "Capitol", "The Ranch Events Complex".
const FACILITY_VENUE_RE =
  /\b(state\s+park|national\s+park|historic\s+site|historic\s+district|fort\s+macon|mansion|plantation|art\s+museum|history\s+museum|natural\s+history|museum\s+of|science\s+museum|railroad\s+museum|childrens?\s+museum|heritage\s+museum|museum\s+vogtturm|museum\s+brandhorst|museum\s+tübingen|museum\s+für|longmont\s+museum|parrish\s+art\s+museum|peabody\s+essex\s+museum|philbrook\s+museum|ackland\s+art\s+museum|comu\s+museum|dunedin\s+history\s+museum|australian\s+museum|b\.?b\.?\s+king\s+museum|vitra\s+design\s+museum|clemens\s+sels\s+museum|alice\s+t\s+miner\s+museum|gallen-kallelan\s+museo|themuseum|memorial\s+art\s+gallery|sculpture\s+garden|botanical\s+garden|arboretum|conservatory|zoo\b|aquarium|nature\s+center|wildlife|lighthouse|battleship|visitor\s+center|visitors\s+center|welcome\s+center|tourist[- ]?information|tourismus|historical\s+society|heritage\s+center|preserve\b|sanctuary|slot\s+zuylen|hofburg|altstadt|krimi[- ]?trail|vitrahaus|muscoot\s+farm|stowe\s+center|bowne\s+house|shorter\s+mansion|steel\s+magnolia\s+house|red\s+caboose|andrew\s+jackson['’]s\s+hermitage|genesee\s+country\s+village|esker\s+foundation|bampfa|ditsong|betty\s+bbq\s+meeting\s+point|meeting\s+point\s+ticket\s+office)\b/i;

// Dedicated music/concert/arena/club venues
const MUSIC_VENUE_RE =
  /\b(the\s+fillmore|fillmore|house\s+of\s+blues|the\s+wiltern|the\s+depot|the\s+masquerade|history\s+toronto|music\s+hall|concert\s+hall|music\s+theatre|music\s+theater|amphitheat|pavilion|ballroom|first\s+avenue|9:30\s+club|bowery\s+ballroom|webster\s+hall|terminal\s+5|brooklyn\s+steel|ryman\s+auditorium|the\s+observatory|the\s+pinnacle|the\s+masonic|the\s+crocodile|the\s+broadberry|tractor\s+tavern|konzertfabrik|jazzhaus|live\s+music\s+hall|palladium|e-werk|stadthalle|scotiabank\s+saddledome|bridgestone\s+arena|prudential\s+center|american\s+airlines\s+center|the\s+o2\s+arena|ovens\s+auditorium|louisville\s+palace|the\s+castro\s+theatre|fox\s+theater|fremont\s+theater|bottlerocket|cain['’]?s\s+ballroom|channel\s+24|the\s+independent|moritzbastei|scheune\s+dresden|nachtleben|knust\s+hamburg|fabrik\s+hamburg|colos-saal|lindenpark|capitol\s+mannheim|capitol\s+hannover|capitol\s+offenbach|capitol\s+schwerin|xfinity\s+mobile\s+arena|the\s+bellwether|bill\s+graham\s+civic|the\s+uc\s+theatre|royal\s+oak\s+music|the\s+vogue|el\s+corazón|el\s+corazon|mojo\s+club|im\s+wizemann|batschkapp|visulite\s+theatre|marquis\s+theater|smith['’]?s\s+olde\s+bar|the\s+roxy|jahrhunderthalle|heartwood\s+soundstage|soundstage|zenith\s+de\s+|club\s+puschkin|groove\s+station|neushoorn|kalif\s+storch|electric\s+bristol|off\s+broadway|freeman\s+coliseum|rocket\s+arena|southern\s+alberta\s+jubilee|addition\s+financial\s+arena|smart\s+financial\s+centre|enterprise\s+center|extramile\s+arena|taylor\s+telecom\s+arena|modern\s+love|dickens|taffeta\s+music|turntable|cafe\s+roux|sawmills|club\s+vaudeville|hebebühne|zoom\s+kantine|carolina\s+theatre|knight\s+theater|pantages\s+theatre|state\s+theatre|queen\s+elizabeth\s+theatre|the\s+classic\s+center|the\s+funhouse|black\s+temple|city\s+winery)\b/i;

// Guard against concert titles that accidentally contain facility words as song/album names
const SONG_OR_BAND_TOUR_GUARD_RE =
  /\b(way|at|my|your|our|their|his|her|daddy['’]s|mama['’]s|come|coming|back|bring|welcome)\s+(?:home|house)\s+tour\b|\bclassical\s+mystery\s+tour\b|\bcosmo['’]?s\s+factory\s+tour\b|\bpicnic\s+at\s+the\s+cemetery\s+tour\b|\btourist\s+history\s+\d+(?:th|st|nd|rd)\s+anniversary\s+tour\b|\bwalking\s+by\s+myself\b/i;

/**
 * Checks whether the title is explicitly naming the venue/facility as the SUBJECT
 * of the tour (e.g. "Fort Macon Daily Tour" @ "Fort Macon State Park",
 * "Masonic Temple Tour" @ "Masonic Temple Detroit", "Muscoot Mansion Tour" @ "Muscoot Farm"),
 * rather than appending the venue at the end of a concert title ("Band - Tour 2027 - Venue").
 */
function isVenueTheSubjectOfTour(title: string, venue: string): boolean {
  if (!title || !venue) return false;
  if (MUSIC_VENUE_RE.test(venue)) return false;
  // Exclude concert-style venue mentions: "Band meets Venue", "LIVE at Venue", "Venue presents:", "Band - Tour 2027 - Venue"
  if (/\b(presents?:|meets\b|live\s+at\b|tour\s*['’]?(?:20)?2[5-9])\b/i.test(title)) return false;

  const tourIdx = title.toLowerCase().search(/\btours?\b/i);
  if (tourIdx <= 0) return false;
  const beforeTour = title.slice(0, tourIdx).toLowerCase();

  const stop = new Set([
    "the", "of", "at", "in", "on", "and", "for", "to", "a", "an", "de", "der", "die", "das",
    "im", "am", "center", "centre", "hall", "theater", "theatre", "house", "club", "park",
    "city", "downtown", "north", "south", "east", "west", "state", "national", "history",
    "live", "music", "events", "event", "arena", "stadium", "auditorium", "palace", "castle",
    "museum", "gallery", "garden", "farm", "mansion", "fort", "temple", "zoo", "village",
  ]);
  const vWords = venue
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stop.has(w));
  if (vWords.length === 0) return false;

  let hits = 0;
  for (const w of vWords) {
    if (new RegExp(`\\b${w}\\b`, "i").test(beforeTour)) hits++;
  }
  return (
    hits >= 2 ||
    (hits >= 1 &&
      /\b(fort|museum|mansion|temple|opera|caboose|battleship|drury|vitra|muscoot|zuylen|hofburg|hermitage|boca|kitzsteinhorn|besthoff|ackland|nasher|comu|parrish|longmont|st\s+george)\b/i.test(
        beforeTour
      ))
  );
}

/**
 * Classifies any event containing "tour" (or foreign guided-tour terms) into its true intent.
 * Returns "none" when the event does not involve a tour keyword.
 */
export function classifyTourEvent(
  title?: string | null,
  details?: string | null,
  venue?: string | null,
  dbCategory?: string | null
): TourClassification {
  const t = (title || "").trim();
  const v = (venue || "").trim();
  const cat = (dbCategory || "").trim();

  if (!HAS_TOUR_WORD_RE.test(t) && !/\btours?\b/i.test(cat)) {
    return "none";
  }

  // Non-tour museum exhibit heading ("Touring exhibitions")
  if (/^\s*touring\s+exhibitions?\s*$/i.test(t)) return "exhibition";

  // 1. Film festival tours
  if (FILM_TOUR_RE.test(t)) return "film_tour";

  // 2. Sports / athletic / rodeo / skiing / monster-truck tours
  if (SPORTS_TOUR_RE.test(t) || SPORTS_TOUR_RE.test(`${t} ${v}`)) return "sports_tour";

  // 3. Book / author / lecture tours
  if (BOOK_TOUR_RE.test(t)) return "book_tour";

  // 4. Comedy / kabarett tours
  if (COMEDY_TOUR_RE.test(t) || (/\bcomedy\b/i.test(cat) && !EXPLICIT_MUSIC_TITLE_RE.test(t))) {
    return "comedy_tour";
  }

  // 5. Broadway / kids stage / musical theater tours
  if (STAGE_TOUR_RE.test(t)) return "stage_tour";

  // Protect known music/concert titles that happen to contain "home tour", "factory tour", "cemetery tour", etc.
  if (SONG_OR_BAND_TOUR_GUARD_RE.test(t)) {
    return "concert_tour";
  }

  const hasExplicitMusic = EXPLICIT_MUSIC_TITLE_RE.test(t);
  const hasMusicVenue = MUSIC_VENUE_RE.test(v);
  const hasFacilityVenue = FACILITY_VENUE_RE.test(v) && !hasMusicVenue;

  // 6. Unmistakable facility / guided / sightseeing tour phrases in the title
  //    (e.g., "Fort Macon Daily Tour", "Gallery Tours with a Curator", "Bus Tour to Blues Sites",
  //    "Musical Star Advent Walking Tour", "Curator-Led Tour of Unearthed Musical Masterpieces")
  if (UNMISTAKABLE_FACILITY_TOUR_RE.test(t)) {
    // Allow genuine holiday/concert tours only when they don't specify walking/guided/candlelight/museum/etc.
    if (!/\b(concert\s+tour|in\s+concert|live\s+in\s+concert|world\s+tour|north\s+america(?:n)?\s+tour)\b/i.test(t)) {
      return "facility_tour";
    }
  }

  // 7. Secondary facility/location/area tour title patterns (unless explicit music signal or dedicated music venue)
  if (FACILITY_TOUR_TITLE_RE.test(t) && !hasExplicitMusic && !hasMusicVenue) {
    return "facility_tour";
  }

  // 8. Venue-is-the-subject overlap ("Fort Macon Daily Tour" @ "Fort Macon State Park")
  if (isVenueTheSubjectOfTour(t, v) && !hasExplicitMusic) {
    return "facility_tour";
  }

  // 9. Facility venue guard: event with "tour" hosted at a park/museum/historic site/visitor center
  //    without explicit music/concert keywords (excluding concert rooms like Musical Instrument Museum's concerts)
  if (hasFacilityVenue && !hasExplicitMusic && !/\b(concert|music|live|band|singer|orchestra|quartet|trio|duo|dj)\b/i.test(t)) {
    if (!/musical\s+instrument\s+museum/i.test(v)) {
      return "facility_tour";
    }
  }

  // 10. Plural "Tours" (e.g. "St George's Bristol Heritage Tours", "Theatre Royal Drury Lane Tours")
  //     Concerts are virtually always singular ("World Tour"), whereas recurring site tours are plural ("Tours").
  if (/\btours\b/i.test(t) && !hasExplicitMusic && !hasMusicVenue) {
    return "facility_tour";
  }

  // 11. German/European sightseeing phrases with dash/colon ("Brews & Views - Eine Tour durch...", "Krimi Tour", etc.)
  if (
    /\b(stadt|altstadt|dom|viertel|brau|bräu|kölsch|glühwein|rundgang|rundfahrt|rotlicht|oldtimer|bulli|craft[- ]beer|cocktail|tasting|krimi|spuk|hexen|mörder|vampire|geister|führung|guides?)\b/i.test(
      t
    ) &&
    !hasExplicitMusic
  ) {
    return "facility_tour";
  }

  // 12. Genuine Concert / Music Tour
  if (hasExplicitMusic || hasMusicVenue) {
    return "concert_tour";
  }

  // Artist - Tour Name [2026/2027] at non-facility venues (standard touring artist format)
  if (
    !hasFacilityVenue &&
    (/\btour\s*['’]?(?:20)?2[5-9](?:\/2[6-9])?\b/i.test(t) ||
      /[-–—:|•]\s*[^-–—:|•]*\btour\b/i.test(t))
  ) {
    // Exclude non-concert automotive / talk / lecture / science "on tour" events
    if (/\b(ride\s*&\s*drive|drive\s+tour|test\s+drive|brains\s+on\s+tour|planetarium)\b/i.test(`${t} ${v}`)) {
      return "none";
    }
    return "concert_tour";
  }

  return "none";
}

/**
 * Maps a non-"none" TourClassification to the canonical PostgreSQL `events.category` string.
 */
export function categoryForTourClassification(cls: TourClassification): string | null {
  switch (cls) {
    case "facility_tour":
      return "Tours";
    case "film_tour":
      return "Arts & Culture";
    case "sports_tour":
      return "Sports & Recreation";
    case "comedy_tour":
      return "Comedy";
    case "stage_tour":
      return "Theatre & Performing Arts";
    case "book_tour":
      return "Lectures";
    case "exhibition":
      return "Arts & Culture";
    case "concert_tour":
      return "Concerts & Live Music";
    default:
      return null;
  }
}

/**
 * Normalizes an incoming event's category when it contains a "tour" keyword so spiders,
 * JSON-LD parsers, and adapters cannot misclassify facility/film/sports/comedy/stage tours
 * as "Concerts & Live Music" (or dump facility tours into "Community & Civic").
 */
export function resolveTourCategoryOverride(
  currentCategory: string | null | undefined,
  title?: string | null,
  details?: string | null,
  venue?: string | null
): string | null {
  const cls = classifyTourEvent(title, details, venue, currentCategory);
  if (cls === "none") return null;

  // Always enforce the right category for non-concert tour types so they never land in Concerts or Community & Civic
  if (cls !== "concert_tour") {
    return categoryForTourClassification(cls);
  }

  // For genuine concert tours, upgrade generic/empty categories ("Community", "Community & Civic", "Other", "Festivals & Events")
  // while preserving already-specific Concert/Music categories
  const catLow = (currentCategory || "").toLowerCase();
  if (!catLow || catLow === "other" || catLow === "community" || catLow === "community & civic" || catLow === "festivals & events") {
    return "Concerts & Live Music";
  }

  return null;
}
