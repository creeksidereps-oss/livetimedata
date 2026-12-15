// scripts/tests/civic-adapters.test.ts   run: npx tsx scripts/tests/civic-adapters.test.ts
//
// Offline unit tests for CivicPlus municipal calendar RSS adapter + Step 1 K-12/College quality fixes.

import {
  isCivicPlusCalendar,
  parseCivicPlusRss,
} from "../../src/lib/discovery/civic-adapters";
import {
  categorizeEvent,
  isInternalTeamActivity,
  isNonEventTitle,
} from "../../src/lib/events/crawl/helpers";
import {
  extractCampusCityRegionFromHtml,
  parseSidearmCalendarPayload,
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
  // 1. CivicPlus municipal RSS detection & parsing (parades kept, Town Council / Trash dropped)
  eq("civicplus detect: RSSFeed.aspx?ModID=58", isCivicPlusCalendar("https://www.apexnc.org/RSSFeed.aspx?ModID=58&CID=All-calendar.xml", ""), true);
  eq("civicplus detect: Calendar.aspx with CivicPlus HTML", isCivicPlusCalendar("https://www.apexnc.org/Calendar.aspx", '<div class="cp-site">Calendar.aspx</div>'), true);

  const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0" xmlns:calendarEvent="http://www.civicplus.com">
    <channel>
      <item>
        <title>Annual Christmas Parade &amp; Tree Lighting</title>
        <link>https://www.apexnc.org/Calendar.aspx?EID=5001</link>
        <description>&lt;strong&gt;Event date:&lt;/strong&gt; December 5, ${Y} &lt;br&gt;&lt;strong&gt;Event Time: &lt;/strong&gt;05:00 PM - 08:00 PM&lt;br&gt;&lt;strong&gt;Location:&lt;/strong&gt; &lt;br&gt;Downtown Salem Street&lt;br&gt;200 N Salem St&lt;br&gt;Apex, NC 27502</description>
        <calendarEvent:EventDates> December 5, ${Y} </calendarEvent:EventDates>
        <calendarEvent:EventTimes>05:00 PM - 08:00 PM</calendarEvent:EventTimes>
      </item>
      <item>
        <title>Special Town Council Meeting - Board of Adjustment</title>
        <link>https://www.apexnc.org/Calendar.aspx?EID=5002</link>
        <description>&lt;strong&gt;Event date:&lt;/strong&gt; December 15, ${Y} &lt;br&gt;&lt;strong&gt;Event Time: &lt;/strong&gt;03:00 PM - 03:30 PM&lt;br&gt;&lt;strong&gt;Location:&lt;/strong&gt; &lt;br&gt;73 Hunter Street&lt;br&gt;Apex, NC 27502</description>
      </item>
      <item>
        <title>Holiday Trash Collection Delay</title>
        <link>https://www.apexnc.org/Calendar.aspx?EID=5003</link>
        <description>&lt;strong&gt;Event date:&lt;/strong&gt; December 25, ${Y} &lt;br&gt;&lt;strong&gt;Event Time: &lt;/strong&gt;All Day&lt;br&gt;&lt;strong&gt;Location:&lt;/strong&gt; &lt;br&gt;Apex, NC 27502</description>
      </item>
    </channel>
  </rss>`;

  const evs = parseCivicPlusRss(sampleXml, "https://www.apexnc.org/RSSFeed.aspx?ModID=58&CID=All-calendar.xml");
  eq("civicplus rss: parade kept, council & trash dropped", evs.map((e) => [e.title, e.eventDate, e.startTime, e.venue, e.city, e.region, e.address, e.category]), [
    ["Annual Christmas Parade & Tree Lighting", `${Y}-12-05`, "5:00 PM", "Downtown Salem Street", "Apex", "NC", "200 N Salem St, Apex, NC 27502", "Festivals & Fairs"],
  ]);

  // 2. Step 1 quality fixes: Bound K-12 noise & Nightlife/Classes regex tightening
  eq("noise: Booster Club Meeting dropped", isNonEventTitle("Booster Club Meeting") && isInternalTeamActivity("Booster Club Meeting"), true);
  eq("noise: Senior Class Trip dropped", isNonEventTitle("Senior Class Trip"), true);
  eq("noise: 3rd Grade Field Trip dropped", isNonEventTitle("3rd Grade Class Field Trip"), true);
  eq("cat: Drama Club -> Theatre (NOT Nightlife)", categorizeEvent("Junior High Drama Club Performance", ""), "Theatre & Performing Arts");
  eq("cat: Rotary Club Banquet -> Community & Civic (NOT Nightlife)", categorizeEvent("Rotary Club Annual Banquet", ""), "Community & Civic");
  eq("cat: Class of 2027 Graduation -> Community & Civic (NOT Classes)", categorizeEvent("CLASS OF 2027 GRADUATION CEREMONY", ""), "Community & Civic");
  eq("cat: Pottery Class -> still Classes", categorizeEvent("Beginner Pottery Class", ""), "Classes");
  eq("cat: Comedy Club -> still Nightlife or Theatre", ["Nightlife & Social", "Theatre & Performing Arts"].includes(categorizeEvent("Friday Night Comedy Club", "")), true);

  // 3. Step 1 SIDEARM neutral-site venue guard + LiveWhale/Trumba footer City, ST extraction
  const neutralNoVenue = [
    {
      date: `${Y}-04-10T00:00:00`,
      events: [
        {
          id: 99,
          date: `${Y}-04-10T10:00:00`,
          time: "10:00 AM",
          location: "San Antonio, Texas",
          location_indicator: "N",
          sport: { title: "Women's Tennis" },
          opponent: { title: "WashU", website: "https://washubears.com/" },
        },
      ],
    },
  ];
  const sr = parseSidearmCalendarPayload(neutralNoVenue, { origin: "https://cctigers.com", sourceUrl: "https://cctigers.com/", schoolName: "Colorado College" });
  eq("sidearm neutral: venue-less neutral game skipped (no fake traveling venue)", sr.events.length, 0);
  eq("sidearm neutral: opponent website still spawned", sr.spawns.map((s) => s.url), ["https://washubears.com/"]);

  eq("campus footer: extracts Seattle, WA from UW footer", extractCampusCityRegionFromHtml("<footer>© 2026 University of Washington | Seattle, WA</footer>"), {
    city: "Seattle",
    region: "WA",
    country: "US",
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main();
