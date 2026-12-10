// scripts/tests/college-adapters.test.ts   run: npx tsx scripts/tests/college-adapters.test.ts
//
// Offline unit tests for all 5 college adapters:
//   - SIDEARM Sports (including campus ZIP extraction for ambiguous college towns)
//   - PrestoSports composite HTML
//   - Localist / Concept3D campus calendars
//   - LiveWhale campus calendars
//   - Trumba campus calendars

import {
  extractCampusPostalFromHtml,
  extractTrumbaWebName,
  isLiveWhaleSite,
  isLocalistSite,
  isPrestoSite,
  isSidearmSite,
  parseLiveWhaleEventsPayload,
  parseLocalistEventsPayload,
  parsePrestoCompositeHtml,
  parseSidearmCalendarPayload,
  parseSidearmLocation,
  parseSidearmTime,
  parseTrumbaEventsPayload,
} from "../../src/lib/discovery/college-adapters";

const Y = new Date().getUTCFullYear() + 1;

let pass = 0;
let fail = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`}`);
}

function main() {
  // 1. Site detection
  eq("detect: SIDEARM site signal", isSidearmSite('<script src="https://sidearmsports.com/common/controls.js"></script>'), true);
  eq("detect: PrestoSports site signal", isPrestoSite('<link href="https://prestosports.com/x.css"><a href="/composite">Composite</a>'), true);
  eq("detect: Localist meta signal", isLocalistSite('<meta name="application-name" content="Localist Community Event Platform">'), true);
  eq("detect: LiveWhale signal", isLiveWhaleSite('<script src="/live/resource/js/livewhale.js"></script>'), true);
  eq("detect: Trumba webName from embed", extractTrumbaWebName("https://www.washington.edu/calendar/", '<script src="https://www.trumba.com/scripts/spuds.js"></script><script>webName: "sea_campus"</script>'), "sea_campus");
  eq("detect: Trumba webName from direct URL", extractTrumbaWebName("https://www.trumba.com/calendars/sea_campus.json", ""), "sea_campus");

  // 2. SIDEARM AP-style location, time, and campus ZIP extraction
  eq("sidearm loc: AP state + facility", parseSidearmLocation("Salisbury, N.C. / Goodman Arena"), {
    city: "Salisbury",
    region: "NC",
    country: "US",
    venue: "Goodman Arena",
  });
  eq("sidearm time: AP style '6 p.m.'", parseSidearmTime("6 p.m."), "6:00 PM");
  eq("sidearm time: 'TBA' -> empty", parseSidearmTime("TBA"), "");
  eq("sidearm zip: extracts AP-style city/state/ZIP", extractCampusPostalFromHtml("<footer>Lenoir-Rhyne University, 625 7th Ave NE, Hickory, N.C. 28601</footer>", "Hickory", "NC"), {
    zip: "28601",
    address: "Hickory, NC 28601",
  });
  eq("sidearm zip: extracts full street address + ZIP", extractCampusPostalFromHtml("<footer>104 South Rd, Chapel Hill, NC 27514</footer>", "Chapel Hill", "NC"), {
    zip: "27514",
    address: "104 South Rd, Chapel Hill, NC 27514",
  });

  // 3. SIDEARM payload: keeps Home (H) with campusPostal + Neutral (N), drops Away (A), spawns opponent.website from ALL
  const sidearmPayload = [
    {
      date: `${Y}-01-20T00:00:00`,
      events: [
        {
          id: 1,
          date: `${Y}-01-20T19:00:00`,
          time: "7 p.m.",
          location: "Hickory, N.C.",
          location_indicator: "H",
          at_vs: "vs",
          conference: true,
          facility: { title: "Shuford Arena" },
          sport: { title: "Men's Basketball" },
          opponent: { title: "Wingate", website: "http://www.wingatebulldogs.com/" },
        },
        {
          id: 2,
          date: `${Y}-01-22T18:00:00`,
          time: "6:00 PM",
          location: "Wise, Va.",
          location_indicator: "A",
          at_vs: "at",
          sport: { title: "Women's Basketball" },
          opponent: { title: "UVA Wise", website: "http://www.uvawisecavs.com" },
        },
        {
          id: 3,
          date: `${Y}-01-24T09:00:00`,
          time: "9:00 AM",
          location: "Winston-Salem, N.C. / JDL Fast Track",
          location_indicator: "N",
          at_vs: "at",
          sport: { title: "Track & Field" },
          opponent: { title: "JDL Invitational", website: "http://www.jdlfasttrack.com/" },
        },
      ],
    },
  ];
  const sr = parseSidearmCalendarPayload(sidearmPayload, {
    origin: "https://lrbears.com",
    sourceUrl: "https://lrbears.com/",
    schoolName: "Lenoir-Rhyne",
    campusPostal: { city: "Hickory", region: "NC", address: "Hickory, NC 28601" },
  });
  eq("sidearm: Home gets campusPostal, Neutral keeps own city, Away dropped", sr.events.map((e) => [e.title, e.city, e.region, e.address, e.venue]), [
    ["Lenoir-Rhyne Men's Basketball vs. Wingate", "Hickory", "NC", "Hickory, NC 28601", "Shuford Arena"],
    ["Lenoir-Rhyne Track & Field vs. JDL Invitational", "Winston-Salem", "NC", undefined, "JDL Fast Track"],
  ]);
  eq("sidearm: spawns opponent.website from H, A, and N games", sr.spawns.map((s) => s.url), [
    "https://www.wingatebulldogs.com/",
    "https://www.uvawisecavs.com/",
    "https://www.jdlfasttrack.com/",
  ]);

  // 4. PrestoSports composite HTML
  const prestoHtml = `<div>
    <div class="event-row home" data-date="${Y}-02-10">
      <span class="sport">Baseball</span>
      <span class="opponent">vs. Montreat</span>
      <span class="time">3:00 PM</span>
      <span class="location">Brevard, N.C. / Gil Coan Field</span>
      <a href="https://montreatcavaliers.com/">Montreat</a>
    </div>
    <div class="event-row away" data-date="${Y}-02-11">
      <span class="sport">Baseball</span>
      <span class="opponent">@ Mars Hill</span>
      <span class="time">2:00 PM</span>
      <span class="location">Mars Hill, N.C.</span>
    </div>
  </div>`;
  const pr = parsePrestoCompositeHtml(prestoHtml, { origin: "https://bctornados.com", sourceUrl: "https://bctornados.com/composite", schoolName: "Brevard" });
  eq("presto: Home kept, Away dropped", pr.events.map((e) => [e.title, e.eventDate, e.startTime, e.city, e.region, e.venue]), [
    ["Brevard Baseball vs. Montreat", `${Y}-02-10`, "3:00 PM", "Brevard", "NC", "Gil Coan Field"],
  ]);
  eq("presto: opponent spawn extracted", pr.spawns.map((s) => s.url), ["https://montreatcavaliers.com/"]);

  // 5. Localist payload
  const localistJson = {
    events: [
      {
        event: {
          title: "Spring Musical: Hadestown",
          experience: "inperson",
          location_name: "Stewart Theatre",
          address: "2610 Cates Ave, Raleigh, NC 27695",
          geo: { latitude: "35.783", longitude: "-78.671", street: "2610 Cates Ave", city: "Raleigh", state: "NC", country: "US", zip: "27695" },
          photo_url: "https://localist-images.azureedge.net/photos/1/huge/a.jpg",
          localist_url: "https://calendar.ncsu.edu/event/hadestown",
          event_instances: [{ event_instance: { start: `${Y}-03-15T19:30:00-04:00`, all_day: false } }],
        },
      },
      {
        event: {
          title: "Virtual Info Session",
          experience: "virtual",
          location_name: "Zoom",
          geo: { city: "Raleigh", state: "NC", country: "US" },
          event_instances: [{ event_instance: { start: `${Y}-03-16T12:00:00-04:00`, all_day: false } }],
        },
      },
    ],
  };
  const lr = parseLocalistEventsPayload(localistJson, "https://calendar.ncsu.edu");
  eq("localist: keeps in-person musical, drops virtual", lr.map((e) => [e.title, e.eventDate, e.startTime, e.category]), [
    ["Spring Musical: Hadestown", `${Y}-03-15`, "7:30 PM", "Theatre & Performing Arts"],
  ]);

  // 6. LiveWhale payload
  const lwJson = {
    data: [
      {
        title: "Indiana University Symphony Orchestra Concert",
        url: "https://events.iu.edu/music/event/1",
        date_iso: `${Y}-04-12T20:00:00-04:00`,
        is_all_day: 0,
        is_online: 0,
        is_canceled: 0,
        location_title: "Musical Arts Center",
        location_latitude: 39.167,
        location_longitude: -86.517,
        group_title: "Jacobs School of Music",
      },
      {
        title: "Online Faculty Webinar",
        url: "https://events.iu.edu/music/event/2",
        date_iso: `${Y}-04-13T14:00:00-04:00`,
        is_online: 1,
        location_latitude: 39.167,
        location_longitude: -86.517,
      },
    ],
  };
  const lwr = parseLiveWhaleEventsPayload(lwJson, "https://events.iu.edu");
  eq("livewhale: keeps in-person symphony with lat/lon, drops online", lwr.map((e) => [e.title, e.eventDate, e.startTime, e.venue, e.lat, e.category]), [
    ["Indiana University Symphony Orchestra Concert", `${Y}-04-12`, "8:00 PM", "Musical Arts Center", 39.167, "Concerts & Live Music"],
  ]);

  // 7. Trumba payload
  const trumbaArr = [
    {
      title: "UW School of Drama: Twelfth Night",
      description: "Live theatre performance at Meany Hall.",
      startDateTime: `${Y}-05-08T19:30:00`,
      allDay: false,
      canceled: false,
      location: '<a href="https://maps.google.com/maps?q=47.6558,-122.3095&amp;z=18">Meany Hall</a>',
      permaLinkUrl: "https://www.washington.edu/calendar/?trumbaEmbed=eventid%3D1",
      eventImage: { url: "https://www.trumba.com/i/drama.jpg" },
    },
    {
      title: "Canceled Lecture",
      startDateTime: `${Y}-05-09T14:00:00`,
      canceled: true,
      location: '<a href="https://maps.google.com/maps?q=47.6558,-122.3095">Kane Hall</a>',
    },
  ];
  const tr = parseTrumbaEventsPayload(trumbaArr, "https://www.washington.edu/calendar/");
  eq("trumba: parses Google Maps lat/lon + drama category, drops canceled", tr.map((e) => [e.title, e.eventDate, e.startTime, e.venue, e.lat, e.lon, e.category, e.eventFlyerUrl]), [
    ["UW School of Drama: Twelfth Night", `${Y}-05-08`, "7:30 PM", "Meany Hall", 47.6558, -122.3095, "Theatre & Performing Arts", "https://www.trumba.com/i/drama.jpg"],
  ]);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main();
