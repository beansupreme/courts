const test = require('node:test');
const assert = require('node:assert/strict');

const {
  VCC_PARK_NAME,
  VCC_COURT_NAMES,
  VCC_BOOKING_URL,
  isVccCourt,
  vccCourts,
  applyVccResponse,
  vccAvailabilities,
  vccSessionRange,
  vccDayNotice,
} = require('../../public/lib/vcc.js');
const { parksWithSport } = require('../../public/lib/court.js');

const DATES = ['2026-12-21', '2026-12-22', '2026-12-24'];

test('vccCourts builds one pickleball court per Conference Centre court, covering every date', () => {
  const courts = vccCourts(DATES);
  assert.equal(courts.length, VCC_COURT_NAMES.length);
  courts.forEach((c) => {
    assert.ok(isVccCourt(c));
    assert.equal(c.ParkName, VCC_PARK_NAME);
    assert.equal(c.FacilityType, 'Pickleball');
    assert.equal(c.BookingUrl, VCC_BOOKING_URL);
    assert.deepEqual(Object.keys(c.Dates), DATES);
    // app.js derives the short label by stripping "<park> - <type> - ".
    assert.match(c.RecordName.replace(`${c.ParkName} - ${c.FacilityType} - `, ''), /^Court #\d$/);
  });
  assert.equal(new Set(courts.map((c) => c.ID)).size, courts.length);
});

test('the Conference Centre shows for Pickleball and All, but not Tennis', () => {
  const courts = vccCourts(DATES);
  assert.deepEqual(parksWithSport(courts, [VCC_PARK_NAME], 'Pickleball'), [VCC_PARK_NAME]);
  assert.deepEqual(parksWithSport(courts, [VCC_PARK_NAME], 'All'), [VCC_PARK_NAME]);
  assert.deepEqual(parksWithSport(courts, [VCC_PARK_NAME], 'Tennis'), []);
});

test('applyVccResponse narrows day bounds to real sessions and keys results by court', () => {
  const courts = vccCourts(DATES);
  const json = {
    courts: {
      'Court #1': {
        '2026-12-24': [
          { start: '10:00', end: '11:30', status: 'available' },
          { start: '13:00', end: '14:30', status: 'unavailable' },
        ],
      },
    },
  };
  const results = applyVccResponse(courts, json);
  assert.equal(results.size, courts.length);

  const c1 = courts[0];
  assert.deepEqual(
    { s: c1.Dates['2026-12-24'].StartTime, e: c1.Dates['2026-12-24'].EndTime },
    { s: '1000', e: '1430' }
  );
  // Untouched dates keep the published-hours default.
  assert.equal(c1.Dates['2026-12-21'].EndTime, '1900');
  assert.equal(results.get(c1.ID).sessions['2026-12-24'].length, 2);

  // A court with no sessions at all still gets a non-error, empty result.
  assert.deepEqual(results.get(courts[3].ID), { loading: false, sessions: {} });
});

test('vccAvailabilities keeps only bookable sessions and merges back-to-back ones', () => {
  const sessions = [
    { start: '14:30', end: '16:00', status: 'available' },
    { start: '10:00', end: '11:30', status: 'available' },
    { start: '11:30', end: '13:00', status: 'available' },
    { start: '13:00', end: '14:30', status: 'unavailable' },
  ];
  assert.deepEqual(vccAvailabilities(sessions), [
    { StartTime: '1000', EndTime: '1300' },
    { StartTime: '1430', EndTime: '1600' },
  ]);
  assert.deepEqual(vccAvailabilities(undefined), []);
});

const RANGE_JSON = {
  courts: {
    'Court #1': {
      '2026-12-21': [{ start: '10:00', end: '11:30', status: 'unavailable' }],
      '2026-12-23': [],
    },
    'Court #2': {
      '2027-01-03': [{ start: '10:00', end: '11:30', status: 'available' }],
    },
  },
};
const fmt = (d) => `<${d}>`;

test('vccSessionRange spans the first to last date with any session, across all courts', () => {
  const range = vccSessionRange(RANGE_JSON);
  assert.equal(range.first, '2026-12-21');
  assert.equal(range.last, '2027-01-03');
  assert.deepEqual(Array.from(range.dates).sort(), ['2026-12-21', '2027-01-03']); // empty lists don't count
  assert.equal(vccSessionRange({ courts: {} }), null);
  assert.equal(vccSessionRange(null), null);
});

test('vccDayNotice explains days before, after, and inside the released range', () => {
  const range = vccSessionRange(RANGE_JSON);
  assert.match(vccDayNotice(range, '2026-12-18', fmt), /starts <2026-12-21>/);
  assert.match(vccDayNotice(range, '2027-01-05', fmt), /Not bookable yet.*up to <2027-01-03>/);
  assert.match(vccDayNotice(range, '2026-12-23', fmt), /No sessions on this day/);
  assert.equal(vccDayNotice(range, '2026-12-21', fmt), null);
  assert.equal(vccDayNotice(range, '2027-01-03', fmt), null);
  assert.match(vccDayNotice(null, '2026-12-21', fmt), /hasn't listed any/);
});
