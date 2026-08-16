// Shared sport/time-filter <-> URL query param logic, used by both app.js
// and location.js so their URLs stay in the same shape. See
// public/lib/time.js for the browser/Node dual loading pattern used across
// public/lib/.
//
// Deliberately pure: takes/returns plain values rather than touching
// `location`/`history` itself, so each page's own syncURL()/init() stay
// thin wrappers around this and the actual param logic is unit-testable
// without a DOM.
const filtersTimeDep = typeof module !== 'undefined' && module.exports ? require('./time.js') : window;

// Returns the `sport`/`start`/`end` entries a URL should carry for the given
// filter state, omitting any that are at their default (sport === 'All', no
// time filter) so default views keep a clean URL.
function sportAndTimeQueryParams(sport, timeStart, timeEnd) {
  const params = {};
  if (sport && sport !== 'All') params.sport = sport.toLowerCase();
  if (timeStart && timeEnd) {
    params.start = timeStart;
    params.end = timeEnd;
  }
  return params;
}

// Parses `sport`/`start`/`end` back out of a URLSearchParams (or anything
// with a `.get(name)` method). Only returns keys that were validly present,
// so callers can spread the result over their own defaults rather than
// having every field forced to a value.
function parseSportAndTimeParams(searchParams) {
  const result = {};

  const sportParam = searchParams.get('sport');
  if (sportParam === 'pickleball') result.sport = 'Pickleball';
  else if (sportParam === 'tennis') result.sport = 'Tennis';

  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');
  if (
    startParam && endParam &&
    /^\d{4}$/.test(startParam) && /^\d{4}$/.test(endParam) &&
    filtersTimeDep.hhmmToMin(startParam) < filtersTimeDep.hhmmToMin(endParam)
  ) {
    result.timeStart = startParam;
    result.timeEnd = endParam;
  }

  return result;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { sportAndTimeQueryParams, parseSportAndTimeParams };
}
