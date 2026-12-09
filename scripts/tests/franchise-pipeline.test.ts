import assert from "node:assert/strict";
import { areEventsDuplicates, extractStreetNumber } from "../../src/lib/events/dedup";
import { parseFranchiseLocationsInput } from "../../src/lib/events/franchise/parseLocations";
import {
  parseAlamoDrafthouseMarketJson,
  parseBarnesAndNobleStoreEvents,
  parseIkeaStoreEventsJson,
} from "../../src/lib/events/crawl/parsers";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (e: any) {
    console.error(`FAIL  ${name}\n      ${e?.message || e}`);
    failed++;
  }
}

test("dedup: two Lowe's stores in same city on same day & time are NOT duplicates", () => {
  const a = {
    title: "Lowe's Kids Workshop: Build a Birdhouse",
    event_date: "2027-01-16",
    start_time: "10:00 AM",
    city_name: "Charlotte",
    venue: "S.W. Charlotte Lowe's",
    venue_address: "8192 South Tryon Street, Charlotte, NC 28273",
  };
  const b = {
    title: "Lowe's Kids Workshop: Build a Birdhouse",
    event_date: "2027-01-16",
    start_time: "10:00 AM",
    city_name: "Charlotte",
    venue: "Pineville Lowe's",
    venue_address: "10625 Mcmullen Creek Parkway, Charlotte, NC 28226",
  };
  const res = areEventsDuplicates(a, b);
  assert.equal(res.isDuplicate, false);
});

test("dedup: same store formatted differently IS still a duplicate", () => {
  const a = {
    title: "Lowe's Kids Workshop: Build a Birdhouse",
    event_date: "2027-01-16",
    start_time: "10:00 AM",
    city_name: "Charlotte",
    venue: "Lowe's",
    venue_address: "8192 S. Tryon St., Charlotte, NC",
  };
  const b = {
    title: "Lowe's Kids Workshop: Build a Birdhouse",
    event_date: "2027-01-16",
    start_time: "10:00 AM",
    city_name: "Charlotte",
    venue: "S.W. Charlotte Lowe's",
    venue_address: "8192 South Tryon Street, Charlotte, NC 28273",
  };
  const res = areEventsDuplicates(a, b);
  assert.equal(res.isDuplicate, true);
});

test("dedup: European street numbers extracted and distinguished", () => {
  assert.equal(extractStreetNumber("Drottninggatan 12, Stockholm"), "12");
  assert.equal(extractStreetNumber("Sveavägen 44, Stockholm"), "44");
  assert.equal(extractStreetNumber("Hwy 51, Fort Mill, SC"), null);
  const res = areEventsDuplicates(
    { title: "Store Workshop", event_date: "2027-02-06", start_time: "10:00 AM", city_name: "Stockholm", venue: "Store A", venue_address: "Drottninggatan 12, Stockholm" },
    { title: "Store Workshop", event_date: "2027-02-06", start_time: "10:00 AM", city_name: "Stockholm", venue: "Store B", venue_address: "Sveavägen 44, Stockholm" }
  );
  assert.equal(res.isDuplicate, false);
});

test("parseLocations: pipe-delimited US & CA rows + skips state headers", () => {
  const input = [
    "CABELA'S",
    "DELAWARE",
    "Christiana | 1100 Christiana Mall | Newark | DE | 19702",
    "CANADA",
    "Calgary | 25 Heritage Meadows Way SE | Calgary | AB | T2H 0A7",
  ].join("\n");
  const { locations, skippedLines } = parseFranchiseLocationsInput(input);
  assert.equal(locations.length, 2);
  assert.equal(skippedLines.length, 3);
  assert.equal(locations[0].storeName, "Christiana");
  assert.equal(locations[0].cityName, "Newark");
  assert.equal(locations[0].stateName, "DE");
  assert.equal(locations[0].countryCode, "US");
  assert.equal(locations[1].cityName, "Calgary");
  assert.equal(locations[1].stateName, "AB");
  assert.equal(locations[1].countryCode, "CA");
});

test("parseLocations: 4-line Lowe's store blocks reconstruct cleanly without corrupting state_name", () => {
  const input = [
    "N. Huntsville Lowe's",
    "3505 Memorial Pkwy NW",
    "Huntsville",
    "AL 35810",
    "Phoenix Lowe's",
    "2501 W. Happy Valley Rd",
    "Bdg 40",
    "Phoenix",
    "AZ 85085",
  ].join("\n");
  const { locations, skippedLines } = parseFranchiseLocationsInput(input);
  assert.equal(locations.length, 2);
  assert.equal(skippedLines.length, 0);
  assert.equal(locations[0].storeName, "N. Huntsville Lowe's");
  assert.equal(locations[0].streetAddress, "3505 Memorial Pkwy NW");
  assert.equal(locations[0].cityName, "Huntsville");
  assert.equal(locations[0].stateName, "AL");
  assert.equal(locations[0].postalCode, "35810");
  assert.equal(locations[1].streetAddress, "2501 W. Happy Valley Rd, Bdg 40");
  assert.equal(locations[1].stateName, "AZ");
});

test("parseLocations: CSV with headers", () => {
  const input = [
    "store_name,street_address,city,state,postal_code,store_url",
    "Home Depot #3612,1820 E Broad St,Statesville,NC,28625,https://www.homedepot.com/l/Statesville/NC/Statesville/28625/3612",
  ].join("\n");
  const { locations } = parseFranchiseLocationsInput(input);
  assert.equal(locations.length, 1);
  assert.equal(locations[0].storeName, "Home Depot #3612");
  assert.equal(locations[0].cityName, "Statesville");
  assert.equal(locations[0].countryCode, "US");
  assert.equal(locations[0].storeUrl, "https://www.homedepot.com/l/Statesville/NC/Statesville/28625/3612");
});

test("parseBarnesAndNobleStoreEvents: extracts future in-store events and drops virtual/past", () => {
  const payload = JSON.stringify({
    monthEvents: [
      {
        weekEvents: [
          {
            date: "2027-01-16",
            dayEvents: [
              {
                eventId: "bn-1001",
                name: "Saturday Storytime",
                date: "2027-01-16",
                time: "11:00 AM",
                descriptionText: "Join us in the children's department for storytime and crafts.",
                storeName: "Potomac Yard",
                storeAddress1: "3651 Richmond Hwy",
                city: "Alexandria",
                state: "VA",
                zip: "22305",
                latitude: 38.837931,
                longitude: -77.051482,
                storePhone: "703-299-9124",
                isVirtualEvent: false,
                isInstoreEvent: true,
              },
              {
                eventId: "bn-virtual",
                name: "Online Author Q&A",
                date: "2027-01-16",
                time: "7:00 PM",
                descriptionText: "Virtual webinar.",
                storeName: "Potomac Yard",
                storeAddress1: "3651 Richmond Hwy",
                city: "Alexandria",
                state: "VA",
                zip: "22305",
                isVirtualEvent: true,
                isInstoreEvent: false,
              },
            ],
          },
        ],
      },
    ],
  });
  const html = `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
  const evs = parseBarnesAndNobleStoreEvents(html, "https://stores.barnesandnoble.com/store/2867");
  assert.equal(evs.length, 1);
  assert.equal(evs[0].title, "Saturday Storytime");
  assert.equal(evs[0].eventDate, "2027-01-16");
  assert.equal(evs[0].startTime, "11:00 AM");
  assert.equal(evs[0].venue, "Barnes & Noble - Potomac Yard");
  assert.equal(evs[0].city, "Alexandria");
  assert.equal(evs[0].region, "VA");
  assert.equal(evs[0].officialInfoUrl, "https://stores.barnesandnoble.com/event/bn-1001");
});

test("parseIkeaStoreEventsJson: extracts PHYSICAL IKEA events and skips ONLINE/INACTIVE", () => {
  const payload = JSON.stringify([
    {
      id: "ikea-1",
      visibilityState: "ACTIVE",
      countryCode: "us",
      location: {
        type: "PHYSICAL",
        store: { storeName: "IKEA Renton, WA", street: "601 SW 41st Street", city: "Renton", zipCode: "98057", countryCode: "us" },
      },
      timeSlots: [{ startDate: "2027-01-16T10:00:00", endDate: "2027-01-16T12:00:00", visibilityState: "ACTIVE" }],
      eventDetails: { en: { eventName: "Leka's Kids Club Craft", eventDescription: "Free family workshop in-store." } },
    },
    {
      id: "ikea-online",
      visibilityState: "ACTIVE",
      countryCode: "us",
      location: { type: "ONLINE", store: { storeName: "IKEA Online" } },
      timeSlots: [{ startDate: "2027-01-16T10:00:00", visibilityState: "ACTIVE" }],
      eventDetails: { en: { eventName: "Virtual Kitchen Seminar", eventDescription: "Online event." } },
    },
  ]);
  const evs = parseIkeaStoreEventsJson(payload, "https://customer.prod.store-events.ingka.com/api/v1.0/events?countryCode=us&status=ACTIVE");
  assert.equal(evs.length, 1);
  assert.equal(evs[0].title, "Leka's Kids Club Craft");
  assert.equal(evs[0].eventDate, "2027-01-16");
  assert.equal(evs[0].startTime, "10:00 AM - 12:00 PM");
  assert.equal(evs[0].region, "WA");
  assert.equal(evs[0].country, "US");
});

test("parseAlamoDrafthouseMarketJson: extracts Movie Parties & skips plain movie showtimes", () => {
  const payload = JSON.stringify({
    data: {
      market: [
        {
          slug: "raleigh",
          cinemas: [
            { id: "2201", name: "Raleigh", street1: "2116-D New Bern Ave.", city: "Raleigh", state: "NC", postalCode: "27610", latitude: 35.7785, longitude: -78.605 },
          ],
        },
      ],
      presentations: [
        { slug: "movie-party-elf-sing-along", show: { title: "Elf", headline: "Sing-along Movie Party!" } },
        { slug: "regular-action-film", show: { title: "Regular Action Film", headline: "Standard screening." } },
      ],
      sessions: [
        { cinemaId: "2201", presentationSlug: "movie-party-elf-sing-along", status: "ONSALE", showTimeClt: "2027-01-16T19:00:00", isHidden: false },
        { cinemaId: "2201", presentationSlug: "regular-action-film", status: "ONSALE", showTimeClt: "2027-01-16T21:00:00", isHidden: false },
      ],
    },
  });
  const evs = parseAlamoDrafthouseMarketJson(payload, "https://drafthouse.com/s/mother/v2/schedule/market/raleigh");
  assert.equal(evs.length, 1);
  assert.equal(evs[0].title, "Elf Movie Party");
  assert.equal(evs[0].eventDate, "2027-01-16");
  assert.equal(evs[0].startTime, "7:00 PM");
  assert.equal(evs[0].city, "Raleigh");
  assert.equal(evs[0].region, "NC");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
