// Shared by browse.js (and isDropIn by app.js, the landing page, too). See
// public/lib/time.js for the browser/Node dual loading pattern used across
// public/lib/.
//
// In the browser, time.js is loaded first as a plain <script>, so its
// functions already exist as globals by the time this file runs — same as
// when this logic lived inline in browse.js. In Node, each required file
// gets its own module scope, so they're pulled in explicitly here instead.
//
// Deliberately kept behind one `timeLib.` indirection rather than
// destructured into local `hhmmToMin`/`minToHHMM` consts: a top-level
// `const`/`let` can't share a name with time.js's global `function`
// declarations, since classic (non-module) <script> tags share one global
// scope and a lexical redeclaration of an existing var/function-scoped
// global throws `SyntaxError: Identifier '...' has already been declared`.
const timeLib = typeof module !== 'undefined' && module.exports ? require('./time.js') : window;

function isDropIn(court) {
  return /drop-in/i.test(court.RecordName);
}

// Parks (in parkOrder's order) that have at least one court matching sport
// — e.g. Stadacona (tennis-only) drops out once "Pickleball" is chosen.
// sport === 'All' matches every court, same as the main app's toggle.
function parksWithSport(courts, parkOrder, sport) {
  return parkOrder.filter((p) =>
    courts.some((c) => c.ParkName === p && (sport === 'All' || c.FacilityType === sport))
  );
}

// Returns true if any two different courts in the group have a booking that
// overlaps in time on the same date — proof they're independently bookable
// (the reservation system would never allow double-booking one physical
// court), so they must NOT be merged even if their coordinates match.
function groupHasBookingConflict(group) {
  const allDates = new Set();
  group.forEach((c) => Object.keys(c.Dates).forEach((d) => allDates.add(d)));

  for (const dateStr of allDates) {
    const intervals = [];
    group.forEach((c) => {
      const day = c.Dates[dateStr];
      if (day && day.Events) {
        day.Events.forEach((ev) => intervals.push([timeLib.hhmmToMin(ev.StartTime), timeLib.hhmmToMin(ev.EndTime), c]));
      }
    });
    for (let i = 0; i < intervals.length; i++) {
      for (let j = i + 1; j < intervals.length; j++) {
        const [s1, e1, c1] = intervals[i];
        const [s2, e2, c2] = intervals[j];
        if (c1 !== c2 && s1 < e2 && s2 < e1) return true;
      }
    }
  }
  return false;
}

// Some courts are the same physical asphalt double-listed once per sport
// (a common dual-line tennis/pickleball court) — the API gives each listing
// its own Events/Availabilities with no cross-reference, so a booking on one
// doesn't show as busy on the other. Neither signal available is reliable
// alone:
//  - Exact UpUpFacilityLatitude/Longitude match (a per-court coordinate,
//    unlike Latitude/Longitude which is constant for the whole park) has a
//    false positive at Topaz Park, where three same-sport pickleball
//    listings coincidentally share coordinates yet two of them have real
//    overlapping bookings by different people — proof they're separate
//    courts.
//  - Matching (ParkId, FacilityNumber) has a false positive at Beacon Hill
//    Park, where the pickleball and tennis courts reuse the same 1/2/3
//    numbering scheme but sit ~300m apart in different parts of the park.
// Requiring BOTH to agree resolves both cases, and a historical
// double-booking check is kept as a last-resort safety net.
function mergeSharedCourtAvailability(courts) {
  const groups = new Map();
  courts.forEach((c) => {
    const lat = c.UpUpFacilityLatitude;
    const lon = c.UpUpFacilityLongitude;
    if (lat == null || lon == null) return;
    const key = `${c.ParkId}|${c.FacilityNumber}|${lat.toFixed(6)}|${lon.toFixed(6)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  });

  groups.forEach((group) => {
    if (group.length < 2) return;
    const sportsInGroup = new Set(group.map((c) => c.FacilityType));
    if (sportsInGroup.size < 2) return;
    if (groupHasBookingConflict(group)) return;

    group.forEach((c) => {
      c.sharedWith = group
        .filter((o) => o !== c)
        .map((o) => o.RecordName.replace(o.ParkName + ' - ', ''));
    });

    const allDates = new Set();
    group.forEach((c) => Object.keys(c.Dates).forEach((d) => allDates.add(d)));

    allDates.forEach((dateStr) => {
      const combined = [];
      group.forEach((c) => {
        const day = c.Dates[dateStr];
        if (day && day.Events) combined.push(...day.Events);
      });
      if (combined.length === 0) return;

      combined.sort((a, b) => timeLib.hhmmToMin(a.StartTime) - timeLib.hhmmToMin(b.StartTime));
      const merged = [];
      combined.forEach((ev) => {
        const s = timeLib.hhmmToMin(ev.StartTime);
        const e = timeLib.hhmmToMin(ev.EndTime);
        const last = merged[merged.length - 1];
        if (last && s <= last.end) last.end = Math.max(last.end, e);
        else merged.push({ start: s, end: e });
      });

      group.forEach((c) => {
        const day = c.Dates[dateStr];
        if (!day) return;
        const dayStart = timeLib.hhmmToMin(day.StartTime);
        const dayEnd = timeLib.hhmmToMin(day.EndTime);

        day.Events = merged.map((m) => ({
          StartTime: timeLib.minToHHMM(m.start),
          EndTime: timeLib.minToHHMM(m.end),
        }));

        const avail = [];
        let cursor = dayStart;
        merged.forEach((m) => {
          const s = Math.max(m.start, dayStart);
          const e = Math.min(m.end, dayEnd);
          if (s > cursor) avail.push({ StartTime: timeLib.minToHHMM(cursor), EndTime: timeLib.minToHHMM(s) });
          cursor = Math.max(cursor, e);
        });
        if (cursor < dayEnd) avail.push({ StartTime: timeLib.minToHHMM(cursor), EndTime: timeLib.minToHHMM(dayEnd) });
        day.Availabilities = avail;
      });
    });
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isDropIn, parksWithSport, groupHasBookingConflict, mergeSharedCourtAvailability };
}
