// Shared time/interval helpers used by app.js, browse.js, and verify.js.
//
// Loaded as a plain <script> in the browser (no bundler on this static
// site), where these function declarations become globals exactly as they
// did when each page duplicated them locally. Also require()-able from
// Node/tests via the module.exports guard at the bottom — `module` is
// undefined in a browser <script>, so that guard is a no-op there.

// "HHMM" (e.g. "1530") -> minutes since midnight.
function hhmmToMin(hhmm) {
  return parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(2), 10);
}

// minutes since midnight -> "HHMM".
function minToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}`;
}

// "HH:MM" (e.g. "15:30", as returned by the live verify endpoint) -> minutes
// since midnight. Distinct from hhmmToMin's colon-less "HHMM" format.
function colonHHMMToMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// minutes since midnight -> a human label like "3:30PM" or "12PM".
function minToLabel(min) {
  let h = Math.floor(min / 60);
  const m = min % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return m === 0 ? `${h}${ampm}` : `${h}:${String(m).padStart(2, '0')}${ampm}`;
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function nowMinutes() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

// Resolves which date a page should show on load: `dateParam` (from the URL)
// if it's both a real, fetchable date and not in the past; otherwise today,
// if today is fetchable; otherwise the earliest fetchable date. `validDates`
// is each page's own list of "YYYY-MM-DD" strings the upstream feed actually
// has data for (already sorted ascending), and `today` is todayStr()'s
// output — both passed in rather than read here so this stays a pure,
// deterministic function to test.
//
// A stale/expired link (e.g. `?date=2026-08-14` opened after that date has
// passed) must not pin the page to a day that's already gone — YYYY-MM-DD
// strings compare correctly with plain `<`/`>=` since that format sorts
// lexicographically the same as chronologically, so no Date parsing (and
// its timezone footguns) is needed here.
function resolveSelectedDate(dateParam, validDates, today) {
  if (dateParam && dateParam >= today && validDates.includes(dateParam)) return dateParam;
  return validDates.includes(today) ? today : validDates[0];
}

// Every "HHMM" time from minMin to maxMin (inclusive) spaced stepMinutes
// apart — the option list for the time-filter start/end dropdowns.
function timeOptionsList(minMin, maxMin, stepMinutes) {
  const opts = [];
  for (let m = minMin; m <= maxMin; m += stepMinutes) opts.push(minToHHMM(m));
  return opts;
}

// True if any range in `availabilities` (each {StartTime, EndTime} in
// "HHMM") overlaps the [filterStart, filterEnd) window — the shared rule
// behind both pages' time-filter chips/selects.
function availabilitiesOverlapRange(availabilities, filterStart, filterEnd) {
  const fs = hhmmToMin(filterStart);
  const fe = hhmmToMin(filterEnd);
  return (availabilities || []).some((a) => hhmmToMin(a.StartTime) < fe && hhmmToMin(a.EndTime) > fs);
}

// Bookings confirmed live are always 1-hour slots (see PLAN_verify_live_availability.md).
// Union overlapping/adjacent 60-minute windows from confirmed start times into
// real available ranges — a plain interval merge, not the range-inference math
// the plan explicitly avoided, since every input interval here is already a
// confirmed-bookable fact, not an inference.
function slotsToAvailabilities(slots, dayStartMin, dayEndMin) {
  const intervals = slots
    .map((hhmm) => {
      const s = colonHHMMToMin(hhmm);
      return [s, s + 60];
    })
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  intervals.forEach(([s, e]) => {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  });

  return merged
    .map(([s, e]) => [Math.max(s, dayStartMin), Math.min(e, dayEndMin)])
    .filter(([s, e]) => s < e)
    .map(([s, e]) => ({ StartTime: minToHHMM(s), EndTime: minToHHMM(e) }));
}

// Complement of the confirmed-available ranges within the day's open hours —
// rendered the same way the main app renders "Booked", since from a "can I
// book this" standpoint an unconfirmed slot isn't usable either way.
function gapsAsBooked(availRanges, dayStartMin, dayEndMin) {
  const sorted = availRanges
    .map((a) => [hhmmToMin(a.StartTime), hhmmToMin(a.EndTime)])
    .sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let cursor = dayStartMin;
  sorted.forEach(([s, e]) => {
    if (s > cursor) gaps.push({ StartTime: minToHHMM(cursor), EndTime: minToHHMM(s) });
    cursor = Math.max(cursor, e);
  });
  if (cursor < dayEndMin) gaps.push({ StartTime: minToHHMM(cursor), EndTime: minToHHMM(dayEndMin) });
  return gaps;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    hhmmToMin,
    minToHHMM,
    colonHHMMToMin,
    minToLabel,
    todayStr,
    nowMinutes,
    resolveSelectedDate,
    timeOptionsList,
    availabilitiesOverlapRange,
    slotsToAvailabilities,
    gapsAsBooked,
  };
}
