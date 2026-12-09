// scripts/tests/school-club-adapters.test.ts   run: npx tsx scripts/tests/school-club-adapters.test.ts
//
// Offline unit tests for:
//   - Expanded categorizeEvent() (K-12 sports, competitive/school dance vs. stage ballet/drama, club tournaments)
//   - School noise / internal team activity / away-game filters + GameChanger external iCal link discovery
//   - Bound (gobound.com) parser (home-only venue matching, exact local timezone, TBA times, directory hub)
//   - Tabroom (tabroom.com) parser (in-person only, online dropped, venue/address/email extraction)
//   - US Chess (new.uschess.org) parser (Online Event: Yes dropped, .address & organizer spawn extraction)

import * as cheerio from "cheerio";
import {
  categorizeEvent,
  isAwayGameTitle,
  isInternalTeamActivity,
  isNonEventTitle,
} from "../../src/lib/events/crawl/helpers";
import { discoverICalLinks } from "../../src/lib/events/crawl/extract";
import { parseICalEvents } from "../../src/lib/events/crawl/parsers";
import {
  extractBoundDirectorySchools,
  parseBoundEventsPayload,
  parseTabroomDetailHtml,
  parseTabroomListingTable,
  parseUsChessDetailHtml,
  parseUsChessListingPage,
  type BoundSchoolMeta,
  type BoundVenue,
} from "../../src/lib/discovery/school-club-adapters";

const Y = new Date().getUTCFullYear() + 1;

let pass = 0;
let fail = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`}`);
}

async function main() {
  // 1. Categorization: school sports, competitive dance vs. stage drama/ballet, clubs, parades
  eq("cat: varsity football -> Sports & Recreation", categorizeEvent("Varsity Football vs. North Iredell", ""), "Sports & Recreation");
  eq("cat: junior high volleyball -> Sports & Recreation", categorizeEvent("7th Grade Girls Volleyball vs. West Middle", ""), "Sports & Recreation");
  eq("cat: track & field meet -> Sports & Recreation", categorizeEvent("County Track & Field Invitational", ""), "Sports & Recreation");
  eq("cat: cross country -> Sports & Recreation", categorizeEvent("Middle School Cross Country Meet", ""), "Sports & Recreation");
  eq("cat: swim & dive -> Sports & Recreation", categorizeEvent("Varsity Swim & Dive Dual", ""), "Sports & Recreation");
  eq("cat: competitive dance team -> Sports & Recreation", categorizeEvent("Varsity Dance Team Competition", "UDA Regional"), "Sports & Recreation");
  eq("cat: cheer & dance -> Sports & Recreation", categorizeEvent("State Cheer & Dance Championship", ""), "Sports & Recreation");
  eq("cat: drill team / poms -> Sports & Recreation", categorizeEvent("High School Drill Team Invitational", ""), "Sports & Recreation");
  eq("cat: ballet / stage recital -> Theatre & Performing Arts", categorizeEvent("Spring Ballet & Dance Recital", "Performed at the auditorium"), "Theatre & Performing Arts");
  eq("cat: school drama / musical -> Theatre & Performing Arts", categorizeEvent("High School Spring Musical: Into the Woods", "Drama department"), "Theatre & Performing Arts");
  eq("cat: robotics -> Sports & Recreation", categorizeEvent("VEX Robotics State Championship", ""), "Sports & Recreation");
  eq("cat: scholastic chess -> Sports & Recreation", categorizeEvent("State Scholastic Chess Tournament", ""), "Sports & Recreation");
  eq("cat: town parade -> Festivals & Fairs", categorizeEvent("Annual Christmas Parade", "Downtown Main Street"), "Festivals & Fairs");

  // 2. School noise, internal team activities, away games
  eq("noise: Teacher Workday dropped", isNonEventTitle("Teacher Workday - No School"), true);
  eq("noise: Early Release dropped", isNonEventTitle("Early Release Day"), true);
  eq("noise: Parent-Teacher Conferences dropped", isNonEventTitle("Parent-Teacher Conferences"), true);
  eq("noise: Varsity Basketball kept", isNonEventTitle("Varsity Boys Basketball vs. Central"), false);

  eq("team: Practice dropped", isInternalTeamActivity("Varsity Baseball Practice"), true);
  eq("team: Weight Room dropped", isInternalTeamActivity("Football Weight Room & Conditioning"), true);
  eq("team: Game kept", isInternalTeamActivity("Varsity Baseball Game vs. East High"), false);
  eq("team: Scrimmage kept", isInternalTeamActivity("Practice Scrimmage vs. West High"), false);

  eq("away: '@ Rival High' is away", isAwayGameTitle("Boys Basketball @ Rival High"), true);
  eq("away: '(Away)' is away", isAwayGameTitle("JV Soccer (Away)"), true);
  eq("away: 'vs. Rival High' is home", isAwayGameTitle("Boys Basketball vs. Rival High"), false);

  // 3. GameChanger / trusted external iCal discovery + practice filtering
  const schoolHtml = `<html><body>
    <a href="webcal://api.team-manager.gc.com/ics-calendar-documents/user/abc-123.ics">Subscribe in GameChanger</a>
    <a href="https://www.gobound.com/ia/schools/acgc/calendar.ics">Bound iCal</a>
    <a href="https://random-ad-network.example/track.ics">Ignore unrelated host</a>
  </body></html>`;
  const icsLinks = discoverICalLinks(cheerio.load(schoolHtml), "https://www.ruralhigh.edu/athletics");
  eq("ical: discovers GameChanger and Bound external .ics, ignores unrelated host", icsLinks, [
    "https://api.team-manager.gc.com/ics-calendar-documents/user/abc-123.ics",
    "https://www.gobound.com/ia/schools/acgc/calendar.ics",
  ]);

  const gcIcs = [
    "BEGIN:VCALENDAR",
    "X-WR-TIMEZONE:America/New_York",
    "BEGIN:VEVENT",
    `DTSTART;TZID=America/New_York:${Y}0410T160000`,
    "SUMMARY:Varsity Softball Practice",
    "LOCATION:Main Field, 100 School Rd, Statesville, NC 28677",
    "END:VEVENT",
    "BEGIN:VEVENT",
    `DTSTART;TZID=America/New_York:${Y}0412T173000`,
    "SUMMARY:Varsity Softball vs. South Iredell",
    "LOCATION:Statesville High Field, 474 N Center St, Statesville, NC 28677",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const gcEvents = parseICalEvents(gcIcs, "https://api.team-manager.gc.com/ics/team.ics");
  eq("ical: GameChanger practice dropped, game kept", gcEvents.map((e) => [e.title, e.eventDate, e.startTime, e.category]), [
    ["Varsity Softball vs. South Iredell", `${Y}-04-12`, "5:30 PM", "Sports & Recreation"],
  ]);

  // 4. Bound (gobound.com) parser: home-only, middle school separate town address, TBA time, directory links
  const boundDirHtml = `<html><body>
    <a href="/ia/schools/acgc">ACGC</a>
    <a href="/ia/schools/madrid/calendar">Madrid</a>
    <a href="/ia/schools/acgc/boysbasketball">ACGC Basketball</a>
  </body></html>`;
  eq("bound dir: deduplicates school slugs to /calendar hubs", extractBoundDirectorySchools(boundDirHtml, "https://www.gobound.com/ia/schools"), [
    "https://www.gobound.com/ia/schools/acgc/calendar",
    "https://www.gobound.com/ia/schools/madrid/calendar",
  ]);

  const school: BoundSchoolMeta = {
    idSchool: "SCHOOL-ACGC",
    name: "ACGC",
    mascot: "Chargers",
    city: "Guthrie Center",
    state: "IA",
    zip: "50115",
    timeZone: "America/Chicago",
  };
  const venues: BoundVenue[] = [
    { Name: "AC/GC High School", Address: "900 School St", City: "Guthrie Center", State: "IA", Zipcode: "50115", Latitude: 41.67, Longitude: -94.49 },
    { Name: "AC/GC Junior High", Address: "3384 Indigo Ave", City: "Adair", State: "IA", Zipcode: "50002", Latitude: 41.52, Longitude: -94.64 },
  ];
  const boundRaw = [
    {
      IDEvent: "E1",
      Status: "active",
      Title: "Event",
      PrimaryLogo: "https://cdn.example/e1.png",
      StartDateTime: `${Y}-01-15T22:00:00.000Z`,
      Entities: [{ EntityID: "SCHOOL-ACGC", HomeFlag: true }],
      Events: [
        {
          Status: "active",
          Title: "Madrid vs ACGC",
          ShortTitle: "Junior High Boys Basketball",
          ActName: "Boys Basketball",
          LevelDisplay: "Junior High",
          StartDateTime: `${Y}-01-15T22:00:00.000Z`,
          Timezone: "America/Chicago",
          DateIsTbd: false,
          TimeIsTba: false,
          VenueLocationsDisplay: "AC/GC Junior High",
          Teams: [{ HostSchoolID: "SCHOOL-ACGC", HomeFlag: true }],
        },
      ],
    },
    {
      // Away game at opponent's gym -> MUST be skipped so it never lands in Guthrie Center / Adair
      IDEvent: "E2",
      Status: "active",
      Title: "Boys Wrestling Quad",
      StartDateTime: `${Y}-01-16T23:30:00.000Z`,
      Entities: [{ EntityID: "SCHOOL-ACGC", HomeFlag: false }, { EntityID: "SCHOOL-OTHER", HomeFlag: true }],
      Events: [
        {
          Status: "active",
          Title: "Boys Wrestling Quad",
          ShortTitle: "Varsity Boys Wrestling",
          ActName: "Boys Wrestling",
          StartDateTime: `${Y}-01-16T23:30:00.000Z`,
          Timezone: "America/Chicago",
          DateIsTbd: false,
          TimeIsTba: false,
          VenueLocationsDisplay: "Interstate 35 High School",
          Teams: [{ HostSchoolID: "SCHOOL-ACGC", HomeFlag: false }],
        },
      ],
    },
    {
      // Home dance competition with TBA time -> startTime stays "" (pending_review)
      IDEvent: "E3",
      Status: "active",
      Title: "Dance Invitational",
      StartDateTime: `${Y}-02-05T15:00:00.000Z`,
      Entities: [{ EntityID: "SCHOOL-ACGC", HomeFlag: true }],
      Events: [
        {
          Status: "active",
          Title: "Winter Dance Invitational",
          ShortTitle: "Varsity Dance Team",
          ActName: "Dance",
          StartDateTime: `${Y}-02-05T15:00:00.000Z`,
          Timezone: "America/Chicago",
          DateIsTbd: false,
          TimeIsTba: true,
          VenueLocationsDisplay: "AC/GC High School",
          Teams: [{ HostSchoolID: "SCHOOL-ACGC", HomeFlag: true }],
        },
      ],
    },
  ];
  const boundEvents = parseBoundEventsPayload(boundRaw, venues, school, "https://www.gobound.com/ia/schools/acgc/calendar");
  eq("bound: away game skipped, 2 home events kept", boundEvents.length, 2);
  eq("bound: junior high game gets Adair IA address and CST local time", [
    boundEvents[0].title,
    boundEvents[0].eventDate,
    boundEvents[0].startTime,
    boundEvents[0].city,
    boundEvents[0].address,
    boundEvents[0].category,
  ], [
    "Junior High Boys Basketball: Madrid vs ACGC",
    `${Y}-01-15`,
    "4:00 PM",
    "Adair",
    "3384 Indigo Ave, Adair, IA 50002",
    "Sports & Recreation",
  ]);
  eq("bound: TimeIsTba leaves startTime empty + Dance categorized as Sports & Recreation", [
    boundEvents[1].title,
    boundEvents[1].startTime,
    boundEvents[1].city,
    boundEvents[1].category,
  ], [
    "Varsity Dance Team: Winter Dance Invitational",
    "",
    "Guthrie Center",
    "Sports & Recreation",
  ]);

  // 5. Tabroom parser: in-person only (P), online (O) dropped, venue + address + email extracted
  const tabHtml = `<table><tbody>
    <tr><td>02/14/${Y}</td><td><a href="/index/tourn/main.mhtml?tourn_id=101">Heartland Speech Classic</a></td><td>Des Moines</td><td>IA</td><td>P</td><td>Open</td></tr>
    <tr><td>02/15/${Y}</td><td><a href="/index/tourn/main.mhtml?tourn_id=102">Virtual Debate Open</a></td><td>Online</td><td>US</td><td>O</td><td>Open</td></tr>
  </tbody></table>`;
  const tabRows = parseTabroomListingTable(tabHtml, "https://www.tabroom.com/index/index.mhtml", Y);
  eq("tabroom list: keeps P, drops O", tabRows.map((r) => [r.title, r.eventDate, r.city, r.region]), [
    ["Heartland Speech Classic", `${Y}-02-14`, "Des Moines", "IA"],
  ]);
  const tabDetailHtml = `<html><body>
    <h5>${Y} — Des Moines, IA/US</h5>
    <div class="sidenote"><a href="main.mhtml?site_id=55&tourn_id=101">Roosevelt HS</a><a href="mailto:coach@roosevelt.edu">Tab Staff</a></div>
    <div class="main">Welcome! The tournament is held at 4419 Center St, Des Moines, IA 50312. Round 1 starts at 8:00 AM.</div>
  </body></html>`;
  const tabEv = parseTabroomDetailHtml(tabDetailHtml, tabRows[0]);
  eq("tabroom detail: extracts venue, address, startTime, email, country", [
    tabEv?.venue,
    tabEv?.address,
    tabEv?.startTime,
    tabEv?.contactEmail,
    tabEv?.country,
  ], [
    "Roosevelt HS",
    "4419 Center St, Des Moines, IA 50312",
    "8:00 AM",
    "coach@roosevelt.edu",
    "US",
  ]);

  // 6. US Chess parser: Online Event: Yes dropped, in-person address + spawn extracted
  const ucListHtml = `<div>
    <div class="views-row"><h3><a href="/statesville-scholastic-open">Statesville Scholastic Chess Open</a></h3> Statesville, North Carolina Saturday, March 14, ${Y}</div>
    <div class="views-row"><h3><a href="/online-blitz">Weekly Online Chess Tournament</a></h3> Charlotte, North Carolina Saturday, March 14, ${Y}</div>
  </div>`;
  const ucList = parseUsChessListingPage(ucListHtml, "https://new.uschess.org/upcoming-tournaments");
  eq("uschess list: drops online, parses city/state/date", ucList.rows.map((r) => [r.title, r.city, r.region, r.listedDate]), [
    ["Statesville Scholastic Chess Open", "Statesville", "North Carolina", `${Y}-03-14`],
  ]);
  const ucDetailInPerson = `<main>
    <h1>Statesville Scholastic Chess Open</h1>
    <h2>Statesville Civic Center</h2>
    <div>Event Overview K-12 scholastic tournament. Round 1 starts at 9:30 AM.</div>
    <p class="address">300 S Center St Statesville, NC 28677 United States</p>
    <div>Online Event: No</div>
    <div>Organizer Overview Iredell Chess Club Phone: 704-555-0199 Website: https://iredellchess.org</div>
  </main>`;
  const ucRes = parseUsChessDetailHtml(ucDetailInPerson, ucList.rows[0]);
  eq("uschess detail: in-person address, time, venue, organizer spawn", [
    ucRes.event?.venue,
    ucRes.event?.address,
    ucRes.event?.startTime,
    ucRes.event?.category,
    ucRes.spawn?.url,
  ], [
    "Statesville Civic Center",
    "300 S Center St Statesville, NC 28677 United States",
    "9:30 AM",
    "Sports & Recreation",
    "https://iredellchess.org",
  ]);
  const ucDetailOnline = `<main><h1>Sneaky Online Event</h1><p class="address">123 Main St</p><div>Online Event: Yes</div></main>`;
  eq("uschess detail: Online Event: Yes dropped", parseUsChessDetailHtml(ucDetailOnline, ucList.rows[0]).event, null);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
