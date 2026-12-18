#!/usr/bin/env node
// Re-captures real responses from the upstream APIs this app depends on and
// writes them into test/fixtures/, trimmed down to a manageable size while
// keeping every kept record byte-for-byte real (not hand-written/fabricated).
//
// Run with: npm run capture-fixtures
//
// Rerun this if the upstream response shape ever changes and the tests start
// drifting from reality — it's the same request logic as the two Netlify
// functions, just pointed at a file instead of an HTTP response.

const fs = require('fs');
const path = require('path');

const FIXTURES_DIR = path.join(__dirname, '..', 'test', 'fixtures');

const PARKS = [
  'banfield_park', 'barnard_park', 'beacon_hill_park', 'central_park',
  'franklin_green', 'hollywood_park', 'oaklands_park', 'stadacona_park',
  'todd_park', 'topaz_park',
];
const TYPES = ['pickleball', 'tennis'];
const COURTS_URL =
  'https://www.victoria.ca/perfectmind/api/courts?' +
  PARKS.map((p) => `locations%5B%5D=${p}`).join('&') +
  '&' +
  TYPES.map((t) => `types%5B%5D=${t}`).join('&');

const WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
const BASE_URL = 'https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PICKLEBALL = {
  serviceId: '93119ed5-9c0c-4aaa-b403-fd0fa96a8d05',
  durationIds: ['11be037d-5e61-4eef-a169-0f93751b85a4', '13f4294f-9506-40f6-b212-865dfee20ce6'],
};

// Keep only the first N courts/days so fixtures stay readable, while every
// kept entry is an untouched real record from the upstream response.
const COURTS_KEEP = 6;
const AVAILABILITY_DAYS_KEEP = 3;

function cookieHeaderFrom(setCookieValues) {
  const jar = new Map();
  for (const raw of setCookieValues) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');
}

async function captureCourts() {
  console.log('Fetching real courts feed...');
  const res = await fetch(COURTS_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'pickleballz-app' },
  });
  if (!res.ok) throw new Error(`courts feed returned ${res.status}`);
  const json = await res.json();

  const entries = Object.entries(json.data).slice(0, COURTS_KEEP);
  const trimmed = { status: json.status, data: Object.fromEntries(entries) };
  fs.writeFileSync(path.join(FIXTURES_DIR, 'courts-response.json'), JSON.stringify(trimmed, null, 2) + '\n');
  console.log(`  wrote courts-response.json (${entries.length} of ${Object.keys(json.data).length} real courts kept)`);

  const pickleballCourt = entries.map(([, c]) => c).find((c) => c.FacilityType === 'Pickleball');
  if (!pickleballCourt) throw new Error('No pickleball court in the kept sample — widen COURTS_KEEP');
  return pickleballCourt;
}

async function captureVerify(facilityId) {
  console.log(`Bootstrapping verify session for facility ${facilityId}...`);
  const bootstrapUrl = `${BASE_URL}/Facility?facilityId=${encodeURIComponent(facilityId)}&widgetId=${WIDGET_ID}`;
  const bootstrapRes = await fetch(bootstrapUrl, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!bootstrapRes.ok) throw new Error(`bootstrap GET returned ${bootstrapRes.status}`);
  const html = await bootstrapRes.text();

  const tokenMatch = html.match(/__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/);
  if (!tokenMatch) throw new Error('Anti-forgery token not found in bootstrap response');
  const formToken = tokenMatch[1];

  const setCookies = bootstrapRes.headers.getSetCookie();
  const cookieHeader = cookieHeaderFrom(setCookies);

  // Trim the HTML fixture down to just the form containing the real token,
  // with a little real surrounding markup for context, instead of keeping
  // the whole ~80KB page.
  const formMatch = html.match(/<form[^>]*AjaxAntiForgeryForm[^>]*>.*?<\/form>/s);
  const htmlFixture =
    '<!doctype html>\n<html><head></head><body>\n' +
    '<!-- Trimmed from a real bootstrap response by scripts/capture-fixtures.js -->\n' +
    (formMatch ? formMatch[0] : tokenMatch[0]) +
    '\n</body></html>\n';
  fs.writeFileSync(path.join(FIXTURES_DIR, 'verify-bootstrap.html'), htmlFixture);
  console.log('  wrote verify-bootstrap.html (real token, trimmed page)');

  console.log('Fetching real FacilityAvailability response...');
  const today = new Date();
  const isoDate = today.toISOString().slice(0, 10);
  const body = new URLSearchParams();
  body.append('facilityId', facilityId);
  body.append('date', `${isoDate}T00:00:00.000Z`);
  body.append('daysCount', '22');
  body.append('duration', '60');
  body.append('serviceId', PICKLEBALL.serviceId);
  PICKLEBALL.durationIds.forEach((id) => body.append('durationIds[]', id));
  body.append('feeType', '0');
  body.append('__RequestVerificationToken', formToken);

  const availRes = await fetch(`${BASE_URL}/FacilityAvailability`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': UA,
      Accept: 'application/json',
      Cookie: cookieHeader,
    },
    body: body.toString(),
  });
  if (!availRes.ok) throw new Error(`FacilityAvailability POST returned ${availRes.status}`);
  const availJson = await availRes.json();

  const trimmed = { availabilities: availJson.availabilities.slice(0, AVAILABILITY_DAYS_KEEP) };
  fs.writeFileSync(
    path.join(FIXTURES_DIR, 'verify-availability-response.json'),
    JSON.stringify(trimmed, null, 2) + '\n'
  );
  console.log(
    `  wrote verify-availability-response.json (${trimmed.availabilities.length} of ${availJson.availabilities.length} real days kept)`
  );
}

// public/lib/court.js's shared-court merge logic has comments citing real,
// specific edge cases it was built to handle correctly — a genuine dual-line
// shared court at Barnard Park, a coordinate collision at Topaz Park, and a
// FacilityNumber collision at Beacon Hill Park. Capture real data for those
// three parks (untrimmed, since the interesting part IS the full real
// dataset) so the merge-logic tests exercise real scenarios, not stand-ins.
const MERGE_CASE_PARKS = ['barnard_park', 'beacon_hill_park', 'topaz_park'];

async function captureMergeCaseCourts() {
  console.log('Fetching real courts feed for merge-logic edge cases (Barnard/Beacon Hill/Topaz)...');
  const url =
    'https://www.victoria.ca/perfectmind/api/courts?' +
    MERGE_CASE_PARKS.map((p) => `locations%5B%5D=${p}`).join('&') +
    '&' +
    TYPES.map((t) => `types%5B%5D=${t}`).join('&');
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'pickleballz-app' } });
  if (!res.ok) throw new Error(`courts feed returned ${res.status}`);
  const json = await res.json();
  fs.writeFileSync(path.join(FIXTURES_DIR, 'courts-merge-cases.json'), JSON.stringify(json, null, 2) + '\n');
  console.log(`  wrote courts-merge-cases.json (${Object.keys(json.data).length} real courts, untrimmed)`);
}

// Victoria Conference Centre (netlify/functions/vcc.js): a PerfectMind
// "classes" calendar rather than a facility, so it has its own bootstrap
// page and its own paged ClassesV2 endpoint. Captures the first page, plus
// the next one (requested with the first's nextKey as `after`), trimmed to a
// few sessions each, so the tests exercise real pagination cursors.
const VCC_CALENDAR_ID = '85321433-e782-4d0b-9d77-aaf30a7de786';
const VCC_WIDGET_ID = 'a56067f9-d33e-4322-9467-8ea3d094c403';
const VCC_CALENDAR_URL =
  `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4BookingPages/Classes?calendarId=${VCC_CALENDAR_ID}` +
  `&widgetId=${VCC_WIDGET_ID}&embed=False&singleCalendarWidget=true`;
const VCC_CLASSES_URL = 'https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4BookingPagesV2/ClassesV2';
const VCC_CLASSES_KEEP = 8;

async function captureVcc() {
  console.log('Bootstrapping Victoria Conference Centre calendar session...');
  const bootstrapRes = await fetch(VCC_CALENDAR_URL, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!bootstrapRes.ok) throw new Error(`VCC bootstrap GET returned ${bootstrapRes.status}`);
  const html = await bootstrapRes.text();
  const tokenMatch = html.match(/__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/);
  if (!tokenMatch) throw new Error('Anti-forgery token not found in VCC bootstrap response');
  const cookieHeader = cookieHeaderFrom(bootstrapRes.headers.getSetCookie());

  const formMatch = html.match(/<form[^>]*AjaxAntiForgeryForm[^>]*>.*?<\/form>/s);
  fs.writeFileSync(
    path.join(FIXTURES_DIR, 'vcc-bootstrap.html'),
    '<!doctype html>\n<html><head></head><body>\n' +
      '<!-- Trimmed from a real bootstrap response by scripts/capture-fixtures.js -->\n' +
      (formMatch ? formMatch[0] : tokenMatch[0]) +
      '\n</body></html>\n'
  );
  console.log('  wrote vcc-bootstrap.html (real token, trimmed page)');

  async function page(n, dateString, after) {
    const body = new URLSearchParams({ calendarId: VCC_CALENDAR_ID, widgetId: VCC_WIDGET_ID, page: String(n), dateString });
    if (after) body.append('after', after);
    body.append('__RequestVerificationToken', tokenMatch[1]);
    const res = await fetch(VCC_CLASSES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA,
        Accept: 'application/json',
        Cookie: cookieHeader,
      },
      body: body.toString(),
    });
    if (!res.ok) throw new Error(`ClassesV2 POST returned ${res.status}`);
    return res.json();
  }

  const today = new Date().toISOString().slice(0, 10);
  const first = await page(0, today, null);
  const next = new Date(`${first.nextKey}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  // `page` stays 0 and `after` is the cursor — see fetchWindow in
  // netlify/functions/vcc.js for how the booking page really pages.
  const second = await page(0, next.toISOString().slice(0, 10), first.nextKey);

  [['vcc-classes-page1.json', first], ['vcc-classes-page2.json', second]].forEach(([file, json]) => {
    const trimmed = { ...json, classes: json.classes.slice(0, VCC_CLASSES_KEEP) };
    fs.writeFileSync(path.join(FIXTURES_DIR, file), JSON.stringify(trimmed, null, 2) + '\n');
    console.log(`  wrote ${file} (${trimmed.classes.length} of ${json.classes.length} real sessions kept)`);
  });
}

async function main() {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  const sampleCourt = await captureCourts();
  await captureVerify(sampleCourt.ID);
  await captureMergeCaseCourts();
  await captureVcc();
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
