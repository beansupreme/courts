const test = require('node:test');
const assert = require('node:assert/strict');

const { sportAndTimeQueryParams, parseSportAndTimeParams } = require('../../public/lib/filters.js');

// --- sportAndTimeQueryParams --------------------------------------------

test('sportAndTimeQueryParams omits sport when it is the default "All"', () => {
  assert.deepEqual(sportAndTimeQueryParams('All', null, null), {});
});

test('sportAndTimeQueryParams lowercases a non-default sport', () => {
  assert.deepEqual(sportAndTimeQueryParams('Pickleball', null, null), { sport: 'pickleball' });
  assert.deepEqual(sportAndTimeQueryParams('Tennis', null, null), { sport: 'tennis' });
});

test('sportAndTimeQueryParams includes start/end only when both are set', () => {
  assert.deepEqual(sportAndTimeQueryParams('All', '1600', '1700'), { start: '1600', end: '1700' });
  assert.deepEqual(sportAndTimeQueryParams('All', '1600', null), {});
  assert.deepEqual(sportAndTimeQueryParams('All', null, '1700'), {});
});

test('sportAndTimeQueryParams combines sport and time when both are set', () => {
  assert.deepEqual(sportAndTimeQueryParams('Tennis', '0700', '1200'), {
    sport: 'tennis',
    start: '0700',
    end: '1200',
  });
});

// --- parseSportAndTimeParams ---------------------------------------------

test('parseSportAndTimeParams maps "pickleball"/"tennis" to the capitalized sport', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('sport=pickleball')), { sport: 'Pickleball' });
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('sport=tennis')), { sport: 'Tennis' });
});

test('parseSportAndTimeParams omits sport for an unrecognized or missing value', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('sport=badminton')), {});
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('')), {});
});

test('parseSportAndTimeParams parses a valid start/end pair', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=0700&end=1200')), {
    timeStart: '0700',
    timeEnd: '1200',
  });
});

test('parseSportAndTimeParams omits time when only one of start/end is present', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=0700')), {});
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('end=1200')), {});
});

test('parseSportAndTimeParams omits time when start is not before end', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=1200&end=1200')), {});
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=1300&end=1200')), {});
});

test('parseSportAndTimeParams omits time for malformed values', () => {
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=7am&end=noon')), {});
  assert.deepEqual(parseSportAndTimeParams(new URLSearchParams('start=700&end=1200')), {}); // not 4 digits
});

test('parseSportAndTimeParams round-trips through sportAndTimeQueryParams', () => {
  const original = { sport: 'Tennis', timeStart: '0700', timeEnd: '1200' };
  const qs = new URLSearchParams(sportAndTimeQueryParams(original.sport, original.timeStart, original.timeEnd));
  assert.deepEqual(parseSportAndTimeParams(qs), original);
});
