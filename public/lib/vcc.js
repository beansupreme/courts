// Victoria Conference Centre indoor pickleball, for the landing page
// (app.js). The City's summary feed (/api/courts) doesn't list it — it's a
// PerfectMind "classes" calendar, not a facility — so app.js adds these
// stand-in court records alongside the feed's, shaped like the feed's own
// records closely enough for the shared park/sport/date logic to treat them
// the same. Their live data comes from /api/vcc (netlify/functions/vcc.js)
// instead of /api/verify. See lib/time.js for the browser/Node loading
// pattern.

const VCC_PARK_NAME = 'Victoria Conference Centre';
const VCC_PARK_ID = 'victoria_conference_centre';
const VCC_COURT_NAMES = ['Court #1', 'Court #2', 'Court #3', 'Court #4'];
// Published hours (10am–7pm daily). Only the default day bounds: once
// sessions load, each date's bounds come from its real sessions instead (so
// e.g. Christmas Eve's early close shows correctly).
const VCC_DEFAULT_START = '1000';
const VCC_DEFAULT_END = '1900';
const VCC_LATITUDE = 48.421401;
const VCC_LONGITUDE = -123.366382;
// The calendar page itself — sessions are booked from there (there's no
// per-court booking page like the parks have).
const VCC_BOOKING_URL =
  'https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4BookingPages/Classes' +
  '?calendarId=85321433-e782-4d0b-9d77-aaf30a7de786&widgetId=a56067f9-d33e-4322-9467-8ea3d094c403' +
  '&embed=False&singleCalendarWidget=true';

function isVccCourt(court) {
  return !!(court && court.IsVcc);
}

// "HH:MM" -> "HHMM".
function vccHHMM(colon) {
  return colon.replace(':', '');
}

// One stand-in court record per Conference Centre court, with a day entry
// for every date the feed covers (so day tabs and axis math work unchanged).
function vccCourts(dates) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hours = {};
  days.forEach((d) => (hours[d] = { Day: d, StartTime: VCC_DEFAULT_START, EndTime: VCC_DEFAULT_END }));
  return VCC_COURT_NAMES.map((name, i) => {
    const Dates = {};
    dates.forEach((date) => {
      Dates[date] = { Date: date, StartTime: VCC_DEFAULT_START, EndTime: VCC_DEFAULT_END };
    });
    return {
      ID: `vcc-court-${i + 1}`,
      IsVcc: true,
      VccCourtName: name,
      RecordName: `${VCC_PARK_NAME} - Pickleball - ${name}`,
      ParkName: VCC_PARK_NAME,
      ParkId: VCC_PARK_ID,
      FacilityType: 'Pickleball',
      FacilityNumber: String(i + 1),
      Latitude: VCC_LATITUDE,
      Longitude: VCC_LONGITUDE,
      BookingUrl: VCC_BOOKING_URL,
      Hours: hours,
      Dates,
    };
  });
}

// Applies one /api/vcc response to the stand-in courts: each court's day
// bounds are narrowed to its real sessions, and each gets a result entry
// for app.js's state.results. A court the response doesn't mention (no
// sessions at all in the window) still gets an empty, non-error result.
// Returns Map(courtId -> { loading: false, sessions: {'YYYY-MM-DD': [...]} }).
function applyVccResponse(courts, json) {
  const results = new Map();
  const byName = (json && json.courts) || {};
  courts.forEach((court) => {
    const sessions = byName[court.VccCourtName] || {};
    Object.entries(sessions).forEach(([date, list]) => {
      const day = court.Dates[date];
      if (!day || !list.length) return;
      day.StartTime = list.reduce((m, s) => (vccHHMM(s.start) < m ? vccHHMM(s.start) : m), vccHHMM(list[0].start));
      day.EndTime = list.reduce((m, s) => (vccHHMM(s.end) > m ? vccHHMM(s.end) : m), vccHHMM(list[0].end));
    });
    results.set(court.ID, { loading: false, sessions });
  });
  return results;
}

// The bookable sessions on one date as {StartTime, EndTime} ("HHMM") ranges,
// with back-to-back sessions merged — the same shape slotsToAvailabilities
// returns for park courts, so filtering and rendering are shared.
function vccAvailabilities(sessions) {
  const merged = [];
  (sessions || [])
    .filter((s) => s.status === 'available')
    .map((s) => [vccHHMM(s.start), vccHHMM(s.end)])
    .sort((a, b) => a[0].localeCompare(b[0]))
    .forEach(([s, e]) => {
      const last = merged[merged.length - 1];
      if (last && s <= last.EndTime) {
        if (e > last.EndTime) last.EndTime = e;
      } else {
        merged.push({ StartTime: s, EndTime: e });
      }
    });
  return merged;
}

// Every date that has at least one session on any court, plus the first
// and last of them — the span the City has actually released for booking.
// Returns null if the response lists no sessions at all.
function vccSessionRange(json) {
  const dates = new Set();
  Object.values((json && json.courts) || {}).forEach((days) =>
    Object.entries(days).forEach(([date, list]) => {
      if (list && list.length) dates.add(date);
    })
  );
  if (!dates.size) return null;
  const sorted = Array.from(dates).sort();
  return { dates, first: sorted[0], last: sorted[sorted.length - 1] };
}

// "2026-12-21" -> "Mon, Dec 21".
function vccFormatDate(isoDate) {
  return new Date(`${isoDate}T00:00:00`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

// The message to show in place of the court rows on a date with no
// sessions, or null if the date has sessions. `range` is vccSessionRange's
// result. YYYY-MM-DD strings compare chronologically as plain strings.
function vccDayNotice(range, date, formatDate = vccFormatDate) {
  if (!range) {
    return "The City hasn't listed any Conference Centre sessions in the next few weeks.";
  }
  if (date < range.first) {
    return `No sessions yet. Indoor play at the Conference Centre starts ${formatDate(range.first)}.`;
  }
  if (date > range.last) {
    return `Not bookable yet. The City has only released sessions up to ${formatDate(range.last)}, so check back later.`;
  }
  if (!range.dates.has(date)) {
    return 'No sessions on this day. The Conference Centre may be closed (e.g. for a holiday).';
  }
  return null;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    VCC_PARK_NAME,
    VCC_PARK_ID,
    VCC_COURT_NAMES,
    VCC_BOOKING_URL,
    isVccCourt,
    vccCourts,
    applyVccResponse,
    vccAvailabilities,
    vccSessionRange,
    vccDayNotice,
  };
}
