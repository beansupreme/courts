const test = require('node:test');
const assert = require('node:assert/strict');

const {
  hhmmToMin,
  minToHHMM,
  colonHHMMToMin,
  minToLabel,
  resolveSelectedDate,
  timeOptionsList,
  availabilitiesOverlapRange,
  slotsToAvailabilities,
  gapsAsBooked,
} = require('../../public/lib/time.js');

test('hhmmToMin parses "HHMM" into minutes since midnight', () => {
  assert.equal(hhmmToMin('0000'), 0);
  assert.equal(hhmmToMin('0700'), 420);
  assert.equal(hhmmToMin('1530'), 930);
  assert.equal(hhmmToMin('2359'), 1439);
});

test('minToHHMM is the inverse of hhmmToMin', () => {
  ['0000', '0700', '0930', '1530', '2359'].forEach((hhmm) => {
    assert.equal(minToHHMM(hhmmToMin(hhmm)), hhmm);
  });
});

test('colonHHMMToMin parses "HH:MM" into minutes since midnight', () => {
  assert.equal(colonHHMMToMin('00:00'), 0);
  assert.equal(colonHHMMToMin('07:00'), 420);
  assert.equal(colonHHMMToMin('15:30'), 930);
});

test('minToLabel formats on-the-hour times without minutes', () => {
  assert.equal(minToLabel(0), '12AM');
  assert.equal(minToLabel(60), '1AM');
  assert.equal(minToLabel(720), '12PM');
  assert.equal(minToLabel(780), '1PM');
  assert.equal(minToLabel(1380), '11PM');
});

test('minToLabel formats off-the-hour times with zero-padded minutes', () => {
  assert.equal(minToLabel(930), '3:30PM');
  assert.equal(minToLabel(425), '7:05AM');
});

// --- resolveSelectedDate ---------------------------------------------------
// This is the guard against a stale/expired link like `?date=2026-08-14`
// being opened after that date has already passed — see the three pages'
// own `init()`/`applyURLParams()`, which all resolve their selected date
// through this one function.

const VALID_DATES = ['2026-08-16', '2026-08-17', '2026-08-18', '2026-08-19'];
const TODAY = '2026-08-16';

test('resolveSelectedDate uses a future dateParam that is in validDates', () => {
  assert.equal(resolveSelectedDate('2026-08-18', VALID_DATES, TODAY), '2026-08-18');
});

test('resolveSelectedDate uses dateParam when it equals today', () => {
  assert.equal(resolveSelectedDate('2026-08-16', VALID_DATES, TODAY), '2026-08-16');
});

test('resolveSelectedDate falls back to today when dateParam is in the past', () => {
  assert.equal(resolveSelectedDate('2026-08-14', VALID_DATES, TODAY), TODAY);
  // Even one day in the past should fall back, not just far-past dates.
  assert.equal(resolveSelectedDate('2026-08-15', VALID_DATES, TODAY), TODAY);
});

test('resolveSelectedDate falls back to today when dateParam is not a real fetchable date', () => {
  assert.equal(resolveSelectedDate('2026-08-25', VALID_DATES, TODAY), TODAY); // valid-looking but outside the fetched window
  assert.equal(resolveSelectedDate('not-a-date', VALID_DATES, TODAY), TODAY);
});

test('resolveSelectedDate falls back to today when dateParam is missing', () => {
  assert.equal(resolveSelectedDate(null, VALID_DATES, TODAY), TODAY);
  assert.equal(resolveSelectedDate('', VALID_DATES, TODAY), TODAY);
  assert.equal(resolveSelectedDate(undefined, VALID_DATES, TODAY), TODAY);
});

test('resolveSelectedDate falls back to the earliest valid date when today is not fetchable', () => {
  // e.g. a facility with no data at all for today, only upcoming days.
  const futureOnly = ['2026-08-17', '2026-08-18'];
  assert.equal(resolveSelectedDate(null, futureOnly, TODAY), '2026-08-17');
  assert.equal(resolveSelectedDate('2026-08-10', futureOnly, TODAY), '2026-08-17'); // past dateParam, same fallback
});

// --- timeOptionsList -----------------------------------------------------

test('timeOptionsList lists every step from min to max inclusive', () => {
  assert.deepEqual(timeOptionsList(hhmmToMin('0700'), hhmmToMin('0900'), 30), [
    '0700', '0730', '0800', '0830', '0900',
  ]);
});

test('timeOptionsList excludes a final partial step past max', () => {
  // 0700 to 0910 in 30-min steps never lands exactly on 0910, so the last
  // option should be the last one at or before it, not one that overshoots.
  assert.deepEqual(timeOptionsList(hhmmToMin('0700'), hhmmToMin('0910'), 30), [
    '0700', '0730', '0800', '0830', '0900',
  ]);
});

test('timeOptionsList returns a single option when min equals max', () => {
  assert.deepEqual(timeOptionsList(hhmmToMin('0700'), hhmmToMin('0700'), 30), ['0700']);
});

test('timeOptionsList returns an empty array when min is past max', () => {
  assert.deepEqual(timeOptionsList(hhmmToMin('0900'), hhmmToMin('0700'), 30), []);
});

// --- availabilitiesOverlapRange -------------------------------------------

test('availabilitiesOverlapRange is true when a range fully contains the filter window', () => {
  const availabilities = [{ StartTime: '0900', EndTime: '1700' }];
  assert.equal(availabilitiesOverlapRange(availabilities, '1000', '1100'), true);
});

test('availabilitiesOverlapRange is true for a partial overlap at either edge', () => {
  const availabilities = [{ StartTime: '0900', EndTime: '1000' }];
  assert.equal(availabilitiesOverlapRange(availabilities, '0930', '1030'), true); // overlaps the end
  assert.equal(availabilitiesOverlapRange(availabilities, '0830', '0930'), true); // overlaps the start
});

test('availabilitiesOverlapRange is false for a range that only touches at the boundary', () => {
  // Adjacent, non-overlapping: one ends exactly where the other starts.
  const availabilities = [{ StartTime: '0900', EndTime: '1000' }];
  assert.equal(availabilitiesOverlapRange(availabilities, '1000', '1100'), false);
});

test('availabilitiesOverlapRange is false when nothing overlaps', () => {
  const availabilities = [
    { StartTime: '0700', EndTime: '0900' },
    { StartTime: '1700', EndTime: '2200' },
  ];
  assert.equal(availabilitiesOverlapRange(availabilities, '1200', '1300'), false);
});

test('availabilitiesOverlapRange is false for an empty or missing availabilities list', () => {
  assert.equal(availabilitiesOverlapRange([], '0900', '1000'), false);
  assert.equal(availabilitiesOverlapRange(undefined, '0900', '1000'), false);
});

// --- slotsToAvailabilities --------------------------------------------------

test('slotsToAvailabilities merges adjacent and overlapping 60-minute slots', () => {
  // 09:00-10:00, 09:30-10:30 (overlap), 10:00-11:00 (adjacent) should union
  // into a single 09:00-11:00 range.
  const result = slotsToAvailabilities(['09:00', '09:30', '10:00'], 0, 1440);
  assert.deepEqual(result, [{ StartTime: '0900', EndTime: '1100' }]);
});

test('slotsToAvailabilities keeps non-adjacent slots as separate ranges', () => {
  const result = slotsToAvailabilities(['09:00', '14:00'], 0, 1440);
  assert.deepEqual(result, [
    { StartTime: '0900', EndTime: '1000' },
    { StartTime: '1400', EndTime: '1500' },
  ]);
});

test('slotsToAvailabilities clips ranges to the day\'s open hours', () => {
  // A slot starting at 21:30 (open until 22:00) yields a nominal 21:30-22:30
  // window, which should be clipped to the day's real close of 22:00.
  const result = slotsToAvailabilities(['21:30'], hhmmToMin('0700'), hhmmToMin('2200'));
  assert.deepEqual(result, [{ StartTime: '2130', EndTime: '2200' }]);
});

test('slotsToAvailabilities drops ranges that fall entirely outside open hours', () => {
  const result = slotsToAvailabilities(['05:00'], hhmmToMin('0700'), hhmmToMin('2200'));
  assert.deepEqual(result, []);
});

test('slotsToAvailabilities handles unsorted input and returns sorted ranges', () => {
  // 09:00 and 09:30 overlap (09:00-10:00 and 09:30-10:30), merging into one
  // 09:00-10:30 range; 14:00 stays separate.
  const result = slotsToAvailabilities(['14:00', '09:00', '09:30'], 0, 1440);
  assert.deepEqual(result, [
    { StartTime: '0900', EndTime: '1030' },
    { StartTime: '1400', EndTime: '1500' },
  ]);
});

test('slotsToAvailabilities returns an empty array for no slots', () => {
  assert.deepEqual(slotsToAvailabilities([], 0, 1440), []);
});

// --- gapsAsBooked ------------------------------------------------------------

test('gapsAsBooked returns the complement of available ranges within open hours', () => {
  const avail = [
    { StartTime: '0900', EndTime: '1000' },
    { StartTime: '1400', EndTime: '1500' },
  ];
  const result = gapsAsBooked(avail, hhmmToMin('0700'), hhmmToMin('2200'));
  assert.deepEqual(result, [
    { StartTime: '0700', EndTime: '0900' },
    { StartTime: '1000', EndTime: '1400' },
    { StartTime: '1500', EndTime: '2200' },
  ]);
});

test('gapsAsBooked returns the whole day when nothing is available', () => {
  const result = gapsAsBooked([], hhmmToMin('0700'), hhmmToMin('2200'));
  assert.deepEqual(result, [{ StartTime: '0700', EndTime: '2200' }]);
});

test('gapsAsBooked returns nothing when the whole day is available', () => {
  const avail = [{ StartTime: '0700', EndTime: '2200' }];
  const result = gapsAsBooked(avail, hhmmToMin('0700'), hhmmToMin('2200'));
  assert.deepEqual(result, []);
});

test('slotsToAvailabilities then gapsAsBooked round-trips real-shaped data consistently', () => {
  // Regression guard for the pairing app.js (the landing page) relies on: whatever
  // slotsToAvailabilities confirms as available, gapsAsBooked must treat as
  // the exact complement, with no gaps or overlaps at the boundaries.
  const dayStart = hhmmToMin('0700');
  const dayEnd = hhmmToMin('2200');
  const avail = slotsToAvailabilities(['07:00', '07:30', '08:00', '15:00', '15:30'], dayStart, dayEnd);
  const booked = gapsAsBooked(avail, dayStart, dayEnd);

  const allRanges = [...avail.map((a) => ['avail', a]), ...booked.map((b) => ['booked', b])]
    .map(([kind, r]) => [hhmmToMin(r.StartTime), hhmmToMin(r.EndTime), kind])
    .sort((a, b) => a[0] - b[0]);

  assert.equal(allRanges[0][0], dayStart, 'ranges should start at day open');
  assert.equal(allRanges[allRanges.length - 1][1], dayEnd, 'ranges should end at day close');
  for (let i = 1; i < allRanges.length; i++) {
    assert.equal(allRanges[i][0], allRanges[i - 1][1], 'ranges must be contiguous with no gap or overlap');
  }
});
