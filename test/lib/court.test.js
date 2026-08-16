const test = require('node:test');
const assert = require('node:assert/strict');

const { isDropIn, parksWithSport, groupHasBookingConflict, mergeSharedCourtAvailability } = require('../../public/lib/court.js');
const REAL_MERGE_CASES = require('../fixtures/courts-merge-cases.json');

// mergeSharedCourtAvailability mutates its input in place, so every test
// gets its own deep clone of the real fixture rather than sharing the
// require()-cached object.
function realCourts() {
  return JSON.parse(JSON.stringify(Object.values(REAL_MERGE_CASES.data)));
}

function findCourt(courts, id) {
  const c = courts.find((x) => x.ID === id);
  assert.ok(c, `expected fixture to contain court ${id}`);
  return c;
}

// IDs captured in test/fixtures/courts-merge-cases.json (see
// scripts/capture-fixtures.js). Barnard Park has a real, currently-live
// dual-line Pickleball/Tennis court at FacilityNumber 1.
const BARNARD_PICKLEBALL_1 = 'cd7df715-f983-4a74-87cb-dfe2fd612eae';
const BARNARD_TENNIS_1 = '8ef190fc-b005-4186-b542-20e370cdf0f0';

// --- isDropIn ----------------------------------------------------------------

test('isDropIn detects real drop-in court names', () => {
  assert.equal(isDropIn({ RecordName: 'Beacon Hill Park - Pickleball - Drop-in Court #1' }), true);
});

test('isDropIn is false for real reservation-only court names', () => {
  assert.equal(isDropIn({ RecordName: 'Barnard Park - Pickleball - Court #1' }), false);
});

// --- parksWithSport, against real captured data -------------------------
// Real fixture shape: Barnard and Beacon Hill each have both sports; Topaz
// Park (per test/fixtures/courts-merge-cases.json) has pickleball courts
// only — a real stand-in for the "sport-exclusive park" case the main app's
// own comments describe for Stadacona Park.

const PARK_ORDER = ['Barnard Park', 'Beacon Hill Park', 'Topaz Park'];

test('parksWithSport returns every park, in order, for "All"', () => {
  const courts = realCourts();
  assert.deepEqual(parksWithSport(courts, PARK_ORDER, 'All'), PARK_ORDER);
});

test('parksWithSport drops a park with no courts of the given sport', () => {
  const courts = realCourts();
  assert.deepEqual(parksWithSport(courts, PARK_ORDER, 'Tennis'), ['Barnard Park', 'Beacon Hill Park']);
});

test('parksWithSport keeps parkOrder\'s ordering, not courts array order', () => {
  const courts = realCourts().reverse();
  assert.deepEqual(parksWithSport(courts, PARK_ORDER, 'Pickleball'), PARK_ORDER);
});

test('parksWithSport returns an empty array when no park has the given sport', () => {
  const courts = realCourts().filter((c) => c.ParkName === 'Topaz Park'); // pickleball only
  assert.deepEqual(parksWithSport(courts, PARK_ORDER, 'Tennis'), []);
});

// --- mergeSharedCourtAvailability, against real captured data ---------------
// See public/lib/court.js's own comments for the two real edge cases this
// logic was built to resolve correctly; test/fixtures/courts-merge-cases.json
// was captured specifically to exercise them with real data.

test('mergeSharedCourtAvailability links a real dual-line court pair at Barnard Park', () => {
  const courts = realCourts();
  mergeSharedCourtAvailability(courts);

  const pickleball1 = findCourt(courts, BARNARD_PICKLEBALL_1);
  const tennis1 = findCourt(courts, BARNARD_TENNIS_1);

  assert.deepEqual(pickleball1.sharedWith, ['Tennis - Court #1']);
  assert.deepEqual(tennis1.sharedWith, ['Pickleball - Court #1']);
});

test('mergeSharedCourtAvailability propagates a real pickleball booking onto the paired tennis court', () => {
  const courts = realCourts();
  const pickleball1Before = findCourt(courts, BARNARD_PICKLEBALL_1);
  // Confirm the fixture actually has what this test claims before merging,
  // so this stays a meaningful regression guard if the fixture is refreshed.
  assert.deepEqual(pickleball1Before.Dates['2026-08-17'].Events, [
    { ID: 'bc18c95f-7549-46cd-9154-411b267f3963', Subject: 'Crawford, Marsha', StartTime: '1300', EndTime: '1500' },
  ]);
  assert.deepEqual(findCourt(courts, BARNARD_TENNIS_1).Dates['2026-08-17'].Events, undefined);

  mergeSharedCourtAvailability(courts);

  const tennis1 = findCourt(courts, BARNARD_TENNIS_1);
  assert.deepEqual(tennis1.Dates['2026-08-17'].Events, [{ StartTime: '1300', EndTime: '1500' }]);
  assert.deepEqual(tennis1.Dates['2026-08-17'].Availabilities, [
    { StartTime: '0700', EndTime: '1300' },
    { StartTime: '1500', EndTime: '2200' },
  ]);
});

test('mergeSharedCourtAvailability does not merge Beacon Hill Park despite matching FacilityNumbers', () => {
  // Beacon Hill's pickleball and tennis courts reuse the same 1/2/3
  // numbering but sit ~300m apart (different real coordinates) — this must
  // NOT be treated as one shared physical court.
  const courts = realCourts();
  mergeSharedCourtAvailability(courts);

  const beaconHillCourts = courts.filter((c) => c.ParkName === 'Beacon Hill Park');
  assert.equal(beaconHillCourts.length, 6);
  beaconHillCourts.forEach((c) => assert.equal(c.sharedWith, undefined, `${c.RecordName} should not be merged`));
});

test('mergeSharedCourtAvailability does not merge Topaz Park despite matching coordinates', () => {
  // Topaz Park has multiple real, separate pickleball courts that
  // coincidentally share exact coordinates — grouping also requires a
  // matching FacilityNumber, which these don't have, so they must stay
  // unmerged (and same-sport groups are excluded anyway).
  const courts = realCourts();
  mergeSharedCourtAvailability(courts);

  const topazCourts = courts.filter((c) => c.ParkName === 'Topaz Park');
  assert.equal(topazCourts.length, 11);
  topazCourts.forEach((c) => assert.equal(c.sharedWith, undefined, `${c.RecordName} should not be merged`));
});

// --- groupHasBookingConflict --------------------------------------------------

test('groupHasBookingConflict is false for the real, currently-unconflicted Barnard pair', () => {
  const courts = realCourts();
  const group = [findCourt(courts, BARNARD_PICKLEBALL_1), findCourt(courts, BARNARD_TENNIS_1)];
  assert.equal(groupHasBookingConflict(group), false);
});

// Real data never exhibits an actual double-booking (the booking system
// wouldn't allow it), so the true-conflict branch is exercised with a small,
// clearly synthetic pair standing in for two independently-bookable courts.
test('groupHasBookingConflict is true when two courts in a group have overlapping real-shaped bookings', () => {
  const courtA = { Dates: { '2026-08-17': { Events: [{ StartTime: '1300', EndTime: '1500' }] } } };
  const courtB = { Dates: { '2026-08-17': { Events: [{ StartTime: '1400', EndTime: '1600' }] } } };
  assert.equal(groupHasBookingConflict([courtA, courtB]), true);
});

test('groupHasBookingConflict is false for back-to-back (non-overlapping) bookings', () => {
  const courtA = { Dates: { '2026-08-17': { Events: [{ StartTime: '1300', EndTime: '1500' }] } } };
  const courtB = { Dates: { '2026-08-17': { Events: [{ StartTime: '1500', EndTime: '1700' }] } } };
  assert.equal(groupHasBookingConflict([courtA, courtB]), false);
});

// --- union math, using a real court pair plus one added synthetic booking ---
// The real fixture's tennis courts happen to have zero bookings in the
// captured window, so the "combine two non-overlapping bookings from two
// different courts in the group" path needs one synthetic event layered onto
// otherwise-real data to exercise it.

test('mergeSharedCourtAvailability unions non-overlapping bookings from both courts in a pair', () => {
  const courts = realCourts();
  const tennis1 = findCourt(courts, BARNARD_TENNIS_1);
  tennis1.Dates['2026-08-17'].Events = [{ StartTime: '1600', EndTime: '1700' }]; // synthetic, added on top of real data

  mergeSharedCourtAvailability(courts);

  const pickleball1 = findCourt(courts, BARNARD_PICKLEBALL_1);
  // Both the real pickleball booking (13:00-15:00) and the synthetic tennis
  // booking (16:00-17:00) should show up on both courts, since they're the
  // same physical asphalt.
  assert.deepEqual(pickleball1.Dates['2026-08-17'].Events, [
    { StartTime: '1300', EndTime: '1500' },
    { StartTime: '1600', EndTime: '1700' },
  ]);
  assert.deepEqual(pickleball1.Dates['2026-08-17'].Availabilities, [
    { StartTime: '0700', EndTime: '1300' },
    { StartTime: '1500', EndTime: '1600' },
    { StartTime: '1700', EndTime: '2200' },
  ]);
});
