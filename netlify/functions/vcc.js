// Live session availability for the Victoria Conference Centre's indoor
// pickleball courts (Carson Hall, 720 Douglas St).
//
// Unlike every park court, the Conference Centre isn't a PerfectMind
// "facility" at all: it's run as a "classes" calendar, where each fixed
// 90-minute block on each court is its own one-spot class occurrence. So it
// isn't in the City's summary feed (courts.js), and verify.js's
// FacilityAvailability endpoint doesn't apply. Instead this hits the
// booking page's own `ClassesV2` endpoint, which returns sessions a few
// days at a time, paged with a `nextKey` cursor.
//
// One call covers all four courts (the calendar lists them together) and
// the same ~22-day window verify.js covers, in a handful of paged POSTs
// (each returns ~3 days), hard-capped at MAX_PAGES so a misbehaving cursor
// can never turn one request into a crawl.

const CALENDAR_ID = '85321433-e782-4d0b-9d77-aaf30a7de786';
const WIDGET_ID = 'a56067f9-d33e-4322-9467-8ea3d094c403';
const ORIGIN = 'https://cityofvictoria.perfectmind.com';
const CALENDAR_URL =
  `${ORIGIN}/23404/Clients/BookMe4BookingPages/Classes?calendarId=${CALENDAR_ID}` +
  `&widgetId=${WIDGET_ID}&embed=False&singleCalendarWidget=true`;
const CLASSES_URL = `${ORIGIN}/23404/Clients/BookMe4BookingPagesV2/ClassesV2`;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// Same window verify.js covers, so every day tab on the landing page has data.
const DAYS_COUNT = 22;
// Each page returns ~3 days, so 22 days is ~8 pages; 12 leaves headroom for
// the extra empty "jump the gap" calls (see fetchWindow) without being unbounded.
const MAX_PAGES = 12;
// The upstream's "no more pages" sentinel.
const END_KEY = '0001-01-01';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
const CACHE_TTL_MS = 5 * 60 * 1000; // same as verify.js
const cache = new Map(); // date -> { body, expires }

function pruneCache(now) {
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
  }
}

// See verify.js's cookieHeaderFrom for why this can't be a naive split.
function cookieHeaderFrom(setCookieValues) {
  const jar = new Map();
  for (const raw of setCookieValues) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

// Step 1: anonymous cookies + anti-forgery token from the calendar page.
async function bootstrap() {
  const res = await fetch(CALENDAR_URL, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!res.ok) throw new Error(`Bootstrap GET returned status ${res.status}`);

  const html = await res.text();
  const tokenMatch = html.match(/__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/);
  if (!tokenMatch) throw new Error('Anti-forgery form token not found in bootstrap response');

  if (typeof res.headers.getSetCookie !== 'function') {
    throw new Error('fetch() Headers.getSetCookie() is unavailable in this runtime');
  }
  const setCookies = res.headers.getSetCookie();
  if (!setCookies.length) throw new Error('Bootstrap response set no cookies');

  return { formToken: tokenMatch[1], cookieHeader: cookieHeaderFrom(setCookies) };
}

// Step 2: one page of sessions. Mirrors what the booking page's own
// ClassBookingV2Controller.js sends.
async function queryPage({ page, dateString, after, formToken, cookieHeader }) {
  const body = new URLSearchParams();
  body.append('calendarId', CALENDAR_ID);
  body.append('widgetId', WIDGET_ID);
  body.append('page', String(page));
  body.append('dateString', dateString);
  if (after) body.append('after', after);
  body.append('__RequestVerificationToken', formToken);

  const res = await fetch(CLASSES_URL, {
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
  if (!res.ok) throw new Error(`ClassesV2 POST returned status ${res.status}`);

  const json = await res.json();
  if (!json || !Array.isArray(json.classes)) throw new Error('Unexpected ClassesV2 response shape');
  return json;
}

// Plain calendar-date arithmetic on YYYY-MM-DD strings, done in UTC so the
// server's own timezone can't shift the date.
function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// "10:00 AM" / "01:00 PM" -> "10:00" / "13:00".
function to24h(formatted) {
  const m = /^(\d{1,2}):(\d{2})\s*([AP])M$/i.exec((formatted || '').trim());
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'P') h += 12;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

// "20261221" -> "2026-12-21".
function occurrenceToISO(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw || '');
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// "Victoria Conference Centre - Pickleball - Court #1" -> "Court #1".
function courtName(cls) {
  const facility = cls.Facility || '';
  const last = facility.split(' - ').pop();
  return last || cls.EventName || null;
}

// Each session is one spot, so the booking button says it all: "Book" is
// bookable now; "Waitlist" / "More Info" (and anything unrecognised) is not.
function sessionStatus(cls) {
  return cls.BookButtonText === 'Book' ? 'available' : 'unavailable';
}

// -> { 'Court #1': { 'YYYY-MM-DD': [{ start, end, status, spots }] } }
function groupSessions(classes, startDate, endDate) {
  const courts = {};
  const seen = new Set();
  classes.forEach((cls) => {
    const date = occurrenceToISO(cls.OccurrenceDate);
    const start = to24h(cls.FormattedStartTime);
    const end = to24h(cls.FormattedEndTime);
    const name = courtName(cls);
    if (!date || !start || !end || !name) return;
    if (date < startDate || date >= endDate) return;
    const key = `${name}|${date}|${start}`;
    if (seen.has(key)) return; // pages can overlap at their boundaries
    seen.add(key);
    if (!courts[name]) courts[name] = {};
    if (!courts[name][date]) courts[name][date] = [];
    courts[name][date].push({ start, end, status: sessionStatus(cls), spots: cls.Spots || '' });
  });
  Object.values(courts).forEach((days) =>
    Object.values(days).forEach((sessions) => sessions.sort((a, b) => a.start.localeCompare(b.start)))
  );
  return courts;
}

async function fetchWindow(startDate) {
  const endDate = addDays(startDate, DAYS_COUNT);
  const { formToken, cookieHeader } = await bootstrap();

  // Mirrors the booking page's own "load more" (loadItems in
  // ClassBookingV2Controller.js), which is not a plain page counter:
  //  - `after` (the previous response's nextKey) is the real cursor.
  //  - `page` stays put while results keep coming. An empty response means
  //    the cursor hit a gap (e.g. the Jan 1 closure), and the page bumps
  //    `page` by one and retries with the SAME `after` to jump past it.
  //  - Two empty responses in a row means there's nothing more.
  // Incrementing `page` on every call (as an earlier version of this did)
  // skips a whole chunk of days each time — it silently missed Dec 24–31.
  const classes = [];
  let dateString = startDate;
  let after = null;
  let page = 0;
  let emptyInARow = 0;
  for (let call = 0; call < MAX_PAGES; call++) {
    const json = await queryPage({ page, dateString, after, formToken, cookieHeader });
    if (!json.classes.length) {
      emptyInARow += 1;
      if (emptyInARow > 1) break;
      page += 1;
      continue;
    }
    emptyInARow = 0;
    classes.push(...json.classes);
    const next = json.nextKey;
    if (!next || next === END_KEY || !/^\d{4}-\d{2}-\d{2}$/.test(next)) break;
    if (next >= endDate) break;
    after = next;
    dateString = addDays(next, 1);
  }
  return groupSessions(classes, startDate, endDate);
}

function errorResponse(statusCode, error, detail) {
  return {
    statusCode,
    headers: JSON_HEADERS,
    body: JSON.stringify(detail ? { error, detail } : { error }),
  };
}

exports.handler = async (event) => {
  const params = (event && event.queryStringParameters) || {};
  const { date } = params;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return errorResponse(400, 'Missing or invalid date (expected YYYY-MM-DD, the start of the range to fetch)');
  }

  const now = Date.now();
  pruneCache(now);
  const cached = cache.get(date);
  if (cached && cached.expires > now) {
    return { statusCode: 200, headers: JSON_HEADERS, body: cached.body };
  }

  try {
    const courts = await fetchWindow(date);
    const body = JSON.stringify({ courts });
    cache.set(date, { body, expires: now + CACHE_TTL_MS });
    return { statusCode: 200, headers: JSON_HEADERS, body };
  } catch (err) {
    return errorResponse(502, 'Failed to reach the live booking system', String(err && err.message ? err.message : err));
  }
};

// Exposed for tests.
exports._internal = { to24h, occurrenceToISO, courtName, groupSessions, addDays, CALENDAR_URL, MAX_PAGES };
