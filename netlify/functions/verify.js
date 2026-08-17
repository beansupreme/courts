// On-demand "verify live availability" lookup for one court, covering its
// full ~22-day booking window in a single call (confirmed by spiking: the
// live endpoint honours daysCount up to the platform's own cap of 22 days —
// the same window our public summary feed already covers — so there's no
// reason to re-fetch per date-tab click).
//
// The public summary feed (`courts.js`) is a snapshot that sometimes omits
// real bookings entirely. This function hits the live booking widget's own
// `FacilityAvailability` endpoint instead, which returns accurate per-slot
// availability for exactly one facility (court) at a time.
//
// This stays a one-court lookup per call. The deliberate, bounded exception
// to calling it many times per page load is public/app.js (the landing
// page), which pools a handful of concurrent calls (see its own comments)
// for one user-selected park — never extend that to "all parks" or an
// automatic/background refresh. See PLAN_verify_live_availability.md.

const WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
const BASE_URL = 'https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// Per-sport serviceId/durationIds are constant across every court of that
// sport, city-wide (confirmed by extracting them from multiple courts'
// pages during investigation) — safe to hardcode.
const SPORT_IDS = {
  Pickleball: {
    serviceId: '93119ed5-9c0c-4aaa-b403-fd0fa96a8d05',
    durationIds: ['11be037d-5e61-4eef-a169-0f93751b85a4', '13f4294f-9506-40f6-b212-865dfee20ce6'],
  },
  Tennis: {
    serviceId: '9ba592da-5cbc-47ee-a1db-3b42d1de5fa8',
    durationIds: ['f994b7bf-11fc-447a-a446-921b908d859e', '2b38328f-040a-4f09-ab25-a7e19c79b3f0'],
  },
};

// The platform's own booking window cap, confirmed by spiking (requesting
// more than this still only returns 22 days back).
const DAYS_COUNT = 22;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };
// Longer than the old per-date cache (60s) since each entry now represents a
// whole court's ~22-day window rather than one day — refetching that on
// every date-tab click would defeat the point of fetching it all at once.
// Still short enough to stay meaningfully "live".
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // `${facilityId}|${date}|${facilityType}` -> { body, expires }

function pruneCache(now) {
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
  }
}

// Turns the array of raw `Set-Cookie` header values from the bootstrap GET
// into a single `Cookie` header value for the follow-up POST. Cookie values
// (e.g. `expires=Mon, 16-Aug-2027...`) can contain commas, so this can't be
// done with a naive comma-split on a combined header string — it relies on
// getting each Set-Cookie value as a separate array entry.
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

// Step 1: bootstrap cookies + anti-forgery token (anonymous, no login).
// The token is session-scoped rather than facility-scoped (confirmed by
// spiking: a token bootstrapped from one facility's page validates a POST
// for a different facility and returns that facility's real data), but we
// still bootstrap fresh per request here for simplicity — this is a
// one-court, user-initiated lookup, not a high-volume path worth the extra
// complexity of caching a session across invocations.
async function bootstrap(facilityId) {
  const url = `${BASE_URL}/Facility?facilityId=${encodeURIComponent(facilityId)}&widgetId=${WIDGET_ID}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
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

// Step 2: query real per-slot availability for one facility, starting at
// isoDate and covering DAYS_COUNT days from there.
async function queryAvailability({ facilityId, isoDate, facilityType, formToken, cookieHeader }) {
  const sport = SPORT_IDS[facilityType];
  const body = new URLSearchParams();
  body.append('facilityId', facilityId);
  // Date-format quirk: the widget's own JS builds this from the plain
  // calendar date, not a real UTC instant — string-concatenating "Z" onto
  // the YYYY-MM-DD we already have is the correct equivalent, not a real
  // timezone conversion.
  body.append('date', `${isoDate}T00:00:00.000Z`);
  body.append('daysCount', String(DAYS_COUNT));
  body.append('duration', '60');
  body.append('serviceId', sport.serviceId);
  sport.durationIds.forEach((id) => body.append('durationIds[]', id));
  body.append('feeType', '0');
  body.append('__RequestVerificationToken', formToken);

  const res = await fetch(`${BASE_URL}/FacilityAvailability`, {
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
  if (!res.ok) throw new Error(`FacilityAvailability POST returned status ${res.status}`);

  const json = await res.json();
  if (!json || !Array.isArray(json.availabilities)) {
    throw new Error('Unexpected FacilityAvailability response shape');
  }
  return json;
}

// .NET's `/Date(epochMillis)/` wrapper. The wrapped instant is already the
// plain calendar date at UTC midnight (see the date-format quirk note
// above), so reading UTC fields back out gives the correct YYYY-MM-DD
// without any further timezone math.
function dotNetDateToISO(raw) {
  const m = /\/Date\((\d+)\)\//.exec(raw || '');
  if (!m) return null;
  const d = new Date(Number(m[1]));
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// v1 deliberately renders the flat list of genuinely bookable start times
// per day rather than reconstructing open/closed ranges — a slot list can
// show only one valid start even when the true open window is longer,
// because the next start would overrun it, and that range math isn't worth
// the bug risk here. A plain slot list still directly answers "is this
// bookable now."
function extractDays(json) {
  const days = {};
  json.availabilities.forEach((day) => {
    const dateStr = dotNetDateToISO(day.Date);
    if (!dateStr) return;
    const slots = new Set();
    (day.BookingGroups || []).forEach((group) => {
      (group.AvailableSpots || []).forEach((spot) => {
        if (spot.IsDisabled) return;
        if (!spot.Time || typeof spot.Time.Hours !== 'number' || typeof spot.Time.Minutes !== 'number') return;
        const hh = String(spot.Time.Hours).padStart(2, '0');
        const mm = String(spot.Time.Minutes).padStart(2, '0');
        slots.add(`${hh}:${mm}`);
      });
    });
    days[dateStr] = Array.from(slots).sort();
  });
  return days;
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
  const { facilityId, date, facilityType } = params;

  if (!facilityId || !/^[0-9a-fA-F-]{36}$/.test(facilityId)) {
    return errorResponse(400, 'Missing or invalid facilityId');
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return errorResponse(400, 'Missing or invalid date (expected YYYY-MM-DD, the start of the range to fetch)');
  }
  if (!facilityType || !SPORT_IDS[facilityType]) {
    return errorResponse(400, 'Missing or invalid facilityType (expected Pickleball or Tennis)');
  }

  const now = Date.now();
  pruneCache(now);

  const cacheKey = `${facilityId}|${date}|${facilityType}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expires > now) {
    return { statusCode: 200, headers: JSON_HEADERS, body: cached.body };
  }

  try {
    const { formToken, cookieHeader } = await bootstrap(facilityId);
    const json = await queryAvailability({ facilityId, isoDate: date, facilityType, formToken, cookieHeader });
    const days = extractDays(json);
    const body = JSON.stringify({ days });
    cache.set(cacheKey, { body, expires: now + CACHE_TTL_MS });
    return { statusCode: 200, headers: JSON_HEADERS, body };
  } catch (err) {
    // Undocumented third-party endpoint — fail cleanly so the frontend can
    // degrade gracefully instead of crashing.
    return errorResponse(502, 'Failed to reach the live booking system', String(err && err.message ? err.message : err));
  }
};
