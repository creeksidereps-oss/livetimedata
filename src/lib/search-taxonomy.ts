// src/lib/search-taxonomy.ts

export const MULTILINGUAL_SEARCH_TAXONOMY: Record<string, string[]> = {
  Concerts: [
    "concert", "concerts", "live music", "band", "bands", "music", "musician", "gig", "gigs", "acoustic",
    "orchestra", "symphony", "choir", "recital", "rock", "jazz", "blues", "country music", "hip hop", "folk",
    "concierto", "conciertos", "musica en vivo", "música en vivo", "musica", "música", "banda", "bandas", "orquesta",
    "musique", "musique en direct", "groupe", "chanson", "spectacle musical",
    "konzert", "konzerte", "live-musik", "livemusik", "musikgruppe", "orchester",
    "concerto", "concerti", "musica dal vivo", "gruppo musicale",
    "show", "shows", "música ao vivo", "musica ao vivo"
  ],
  "Food Trucks": [
    "food truck", "food trucks", "street food", "food trailer", "food van", "mobile food", "food rodeo", "food rally", "taco truck",
    "camion de comida", "camión de comida", "camiones de comida", "comida callejera", "puesto de comida",
    "camion restaurant", "cuisine de rue",
    "imbisswagen", "essen auf radern",
    "furgoncino dello street food", "cibo da strada",
    "carrinho de lanche", "comida de rua"
  ],
  Festivals: [
    "festival", "festivals", "fest", "fair", "fairs", "carnival", "fiesta", "street fair", "block party", "celebration", "expo",
    "feria", "ferias", "carnaval", "fiesta patronal", "verbena",
    "fête", "kermesse",
    "volksfest", "kirmes", "jahrmarkt",
    "festa", "feste", "sagra", "sagre",
    "festa junina"
  ],
  Sports: [
    "sport", "sports", "game", "match", "race", "racing", "tournament", "5k", "marathon", "run", "soccer", "football",
    "baseball", "basketball", "nascar", "hockey", "tennis", "golf", "athletics", "boxing", "wrestling",
    "deporte", "deportes", "partido", "carrera", "torneo", "futbol", "fútbol", "beisbol", "baloncesto", "maraton", "maratón",
    "course", "tournoi",
    "wettkampf", "rennen", "fussball", "fußball", "turnier",
    "partita", "corsa", "calcio",
    "esporte", "esportes", "jogo", "corrida"
  ],
  "Yard / Garage Sales": [
    "yard sale", "yard sales", "garage sale", "garage sales", "estate sale", "estate sales", "rummage sale",
    "tag sale", "moving sale", "barn sale", "car boot", "auction", "flea market",
    "venta de garaje", "venta de patio", "subasta", "rastro", "mercadillo",
    "vide-grenier", "brocante", "vente de garage",
    "flohmarkt", "trodelmarkt", "haushaltsauflosung",
    "mercatino dell'usato", "asta",
    "bazar", "venda de garagem", "leilão"
  ],
  Kids: [
    "kid", "kids", "child", "children", "family", "toddler", "youth", "preschool", "storytime", "story time",
    "baby storytime", "toddler storytime", "preschool storytime", "lego club", "circus", "puppet", "bounce house",
    "niño", "niños", "niña", "niñas", "familia", "infantil", "títeres", "cuentacuentos",
    "enfant", "enfants", "famille", "marionnettes",
    "kinder", "familie", "puppentheater",
    "bambino", "bambini", "famiglia", "burattini",
    "criança", "crianças", "família", "fantoches"
  ],
  Libraries: [
    "library", "libraries", "public library", "storytime", "story time",
    "book club", "book clubs", "reading group", "reading groups", "author talk",
    "biblioteca", "bibliotecas", "bibliothèque", "bibliothèques", "bibliothek", "bibliotheken"
  ],
  Holiday: [
    "holiday", "holidays", "christmas", "halloween", "thanksgiving", "easter", "4th of july", "independence day",
    "new year", "new years", "st patrick", "memorial day", "labor day", "fireworks",
    "navidad", "nochebuena", "año nuevo", "pascua", "semana santa", "dia de muertos", "fuegos artificiales",
    "noël", "nouvel an", "pâques", "feux d'artifice",
    "weihnachten", "silvester", "ostern", "feuerwerk",
    "natale", "capodanno", "fuochi d'artificio",
    "natal", "queima de fogos"
  ],
  Christmas: [
    "christmas", "xmas", "santa", "santa claus", "noel", "yuletide", "navidad", "weihnachten", "natale", "natal",
    "holiday lights", "christmas lights", "christmas parade", "tree lighting"
  ],
  Classes: [
    "class", "classes", "workshop", "workshops", "seminar", "training", "lesson", "lessons", "course", "courses", "masterclass",
    "clase", "clases", "taller", "talleres", "curso", "cursos", "capacitacion", "capacitación",
    "cours", "atelier", "ateliers", "formation",
    "kurs", "kurse", "schulung",
    "corso", "corsi", "lezione", "lezioni",
    "aula", "aulas", "oficina", "treinamento"
  ],
  Nightlife: [
    "nightlife", "dj", "nightclub", "nightclubs", "night club", "dance club", "karaoke", "trivia", "pub", "bar", "cocktail", "dance party", "happy hour",
    "vida nocturna", "discoteca", "copas",
    "vie nocturne", "boîte de nuit",
    "nachtleben", "kneipe",
    "vita notturna", "serata",
    "balada"
  ],
  Comedy: [
    "comedy", "standup", "stand-up", "comedian", "improv", "open mic",
    "comedia", "monologo", "monólogo", "comediante",
    "comédie", "humour", "humoriste",
    "komödie", "kabarett",
    "comico",
    "comédia", "humor"
  ],
  Arts: [
    "art", "arts", "craft", "crafts", "painting", "gallery", "exhibit", "exhibition", "theater", "theatre", "sculpture", "museum",
    "arte", "artes", "pintura", "galeria", "galería", "exposicion", "exposición", "teatro", "museo",
    "peinture", "exposition", "théâtre", "musée",
    "kunst", "malerei", "ausstellung",
    "mostra",
    "artes plásticas"
  ],
  Auditions: [
    "audition", "auditions", "casting", "casting call", "open call", "tryout", "tryouts",
    "theatre audition", "theater audition", "acting audition", "dance audition", "choir audition", "orchestra audition",
    "audicion", "audición", "audiciones", "prueba de actuacion", "prueba de casting",
    "concurrence", "audition de danse", "audition de theatre",
    "vorsprechen", "vortanzen", "vorsingen", "castings",
    "audizione", "audizioni", "provino",
    "audição", "audições", "seleção de elenco"
  ]
};

function hasWholeWordOrPhrase(haystack: string, needle: string): boolean {
  if (haystack === needle) return true;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, "i").test(haystack);
}

export function resolveCategoriesFromKeywords(query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const matched = new Set<string>();

  for (const [category, keywords] of Object.entries(MULTILINGUAL_SEARCH_TAXONOMY)) {
    for (const kw of keywords) {
      if (q === kw || hasWholeWordOrPhrase(q, kw) || (q.length >= 4 && hasWholeWordOrPhrase(kw, q))) {
        matched.add(category);
        break;
      }
    }
  }

  return Array.from(matched);
}

const SEARCH_SYNONYM_GROUPS: string[][] = [
  ["library", "libraries"],
  ["storytime", "story time", "storytimes", "story times"],
  ["book club", "book clubs", "reading group", "reading groups"],
];

/** Expand common singular/plural and spacing variants (e.g. "libraries" -> also match "library", "story time" <-> "storytime"). */
export function expandSearchTextPatterns(rawQuery: string, specificTokens: string[]): string[] {
  const qLower = rawQuery.trim().toLowerCase();
  const patterns = new Set<string>();
  if (qLower) patterns.add(`%${qLower}%`);

  let matchedSynonym = false;
  for (const group of SEARCH_SYNONYM_GROUPS) {
    if (group.some((term) => qLower === term || hasWholeWordOrPhrase(qLower, term))) {
      matchedSynonym = true;
      for (const term of group) patterns.add(`%${term}%`);
    }
  }

  if (!matchedSynonym && specificTokens.length > 0) {
    patterns.add(`%${specificTokens[0]}%`);
  }

  // Basic English plural singularization for single-word queries ending in -ies (e.g. "libraries" -> "library", "galleries" -> "gallery")
  if (/^[a-z]{5,}ies$/.test(qLower)) {
    patterns.add(`%${qLower.slice(0, -3)}y%`);
  }

  return Array.from(patterns);
}

export function isPureCategoryQuery(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  for (const keywords of Object.values(MULTILINGUAL_SEARCH_TAXONOMY)) {
    if (keywords.some(kw => kw === q || kw + 's' === q || kw === q + 's')) {
      return true;
    }
  }
  return false;
}

const COMMON_STOPWORDS = new Set([
  "the", "and", "or", "in", "at", "of", "for", "with", "from", "by", "on", "to", "a", "an"
]);

export function extractSearchTokens(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2 && !COMMON_STOPWORDS.has(t));
}

