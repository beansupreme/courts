// Landing page ("Live availability by location"). Pick one park, and every
// court at that park gets checked against the live booking widget's real-time
// endpoint (/api/verify -> netlify/functions/verify.js) — a small pool of
// concurrent requests (POOL_SIZE), not sequential and not fully parallel,
// and only ever for the one park a user explicitly selected. Each call
// fetches a court's whole ~22-day window in one shot, so switching the
// selected date afterwards is a local re-render, not a new fetch. Never
// extend this to "check all parks" or an automatic/background refresh.
//
// POOL_SIZE was chosen after spiking real concurrent load against the live
// endpoint (44 GET+POST pairs across pool sizes 2-11, including back-to-back
// 11-way bursts) — all succeeded with flat per-request latency and no signs
// of throttling. 3 was picked as a deliberately conservative middle ground:
// it captures nearly all the wall-clock win over sequential, while a spike
// on one afternoon from one IP isn't the same confidence level as sustained
// real-world usage, so there's no reason to run this at the tested ceiling
// just because the ceiling happened to hold once.

const PARK_ORDER = [
  'Banfield Park', 'Barnard Park', 'Beacon Hill Park', 'Central Park',
  'Franklin Green', 'Hollywood Park', 'Oaklands Park', 'Stadacona Park',
  'Todd Park', 'Topaz Park', VCC_PARK_NAME,
];

const BOOKING_WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
function bookingUrl(court) {
  if (court.BookingUrl) return court.BookingUrl; // Conference Centre — see lib/vcc.js
  const courtId = court.ID;
  return `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages/Facility?facilityId=${courtId}&widgetId=${BOOKING_WIDGET_ID}`;
}

const POOL_SIZE = 3;

// hhmmToMin, colonHHMMToMin, minToHHMM, minToLabel, todayStr, nowMinutes,
// timeOptionsList, availabilitiesOverlapRange, slotsToAvailabilities, and
// gapsAsBooked live in lib/time.js; runPool lives in lib/pool.js; isDropIn
// and parksWithSport live in lib/court.js; sportAndTimeQueryParams and
// parseSportAndTimeParams live in lib/filters.js; the Victoria Conference
// Centre helpers (VCC_*, vccCourts, applyVccResponse, vccAvailabilities,
// vccSessionRange, vccDayNotice, isVccCourt) live in lib/vcc.js. All loaded
// before this script — see index.html.

// Bookings only happen in 30-minute increments, so the time-filter dropdowns
// snap to that grid — same as the browse page's filter (see browse.js).
const SLOT_MINUTES = 30;

const TIME_PRESETS = [
  { label: 'Any time', start: null, end: null },
  { label: 'Morning', start: '0700', end: '1200' },
  { label: 'Afternoon', start: '1200', end: '1700' },
  { label: 'Happy Hour', start: '1400', end: '1800' },
  { label: 'Evening', start: '1700', end: '2200' },
];

const state = {
  courts: [],
  dates: [],
  selectedDate: null,
  selectedPark: null,
  sport: 'All',
  timeStart: null,
  timeEnd: null,
  timeRange: [420, 1320],
  results: new Map(), // facilityId -> { loading, error, days: {'YYYY-MM-DD': ['HH:MM', ...]} } — days covers the whole ~22-day window, fetched once
  requestGen: 0,
  pickleMode: false,
  // Conference Centre only: the dates the City has released sessions for
  // (lib/vcc.js vccSessionRange), or null if none. undefined until loaded.
  vccRange: undefined,
};

const PICKLE_MODE_KEY = 'pickleballz.pickleMode';

function computeGlobalTimeRange() {
  let min = Infinity;
  let max = -Infinity;
  state.courts.forEach((c) => {
    Object.values(c.Hours || {}).forEach((h) => {
      min = Math.min(min, hhmmToMin(h.StartTime));
      max = Math.max(max, hhmmToMin(h.EndTime));
    });
  });
  return isFinite(min) ? [min, max] : [420, 1320];
}

function syncURL() {
  const params = new URLSearchParams(sportAndTimeQueryParams(state.sport, state.timeStart, state.timeEnd));
  if (state.selectedPark) params.set('park', parkIdForName(state.selectedPark));
  if (state.selectedDate) params.set('date', state.selectedDate);
  const qs = params.toString();
  history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
}

function parkIdForName(name) {
  const court = state.courts.find((c) => c.ParkName === name);
  return court ? court.ParkId : null;
}
function parkNameForId(id) {
  const court = state.courts.find((c) => c.ParkId === id);
  return court ? court.ParkName : null;
}

// Courts at the selected park matching the selected sport — the full scope
// for that park/sport (unaffected by the time filter, which only affects
// what's displayed once results are in; see visibleCourtsForRender).
function courtsForSelectedPark() {
  return state.courts
    .filter((c) => c.ParkName === state.selectedPark && (state.sport === 'All' || c.FacilityType === state.sport))
    .sort((a, b) => {
      if (a.FacilityType !== b.FacilityType) return a.FacilityType.localeCompare(b.FacilityType);
      return a.RecordName.localeCompare(b.RecordName, undefined, { numeric: true });
    });
}

function renderSportToggle() {
  const el = document.getElementById('sport-toggle');
  el.innerHTML = '';
  ['All', 'Pickleball', 'Tennis'].forEach((s) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (state.sport === s ? ' active' : '');
    chip.textContent = s;
    chip.addEventListener('click', () => {
      if (state.sport === s) return;
      state.sport = s;
      // A park whose courts don't include the new sport can't stay selected
      // — its chip is about to disappear from the (sport-filtered) list
      // below, so keeping it "selected" would leave stale content on screen
      // with nothing indicating it's still chosen.
      if (
        state.selectedPark &&
        !state.courts.some((c) => c.ParkName === state.selectedPark && (s === 'All' || c.FacilityType === s))
      ) {
        state.selectedPark = null;
      }
      renderSportToggle();
      renderParkSelect();
      syncURL();
      runVerification();
    });
    el.appendChild(chip);
  });
}

function renderParkSelect() {
  const el = document.getElementById('park-select');
  el.innerHTML = '';
  const parkNames = parksWithSport(state.courts, PARK_ORDER, state.sport);
  parkNames.forEach((p) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (state.selectedPark === p ? ' active' : '');
    chip.textContent = p;
    chip.addEventListener('click', () => {
      if (state.selectedPark === p) return;
      state.selectedPark = p;
      renderParkSelect();
      syncURL();
      runVerification();
    });
    el.appendChild(chip);
  });
}

function renderDayTabs() {
  const el = document.getElementById('day-tabs');
  el.hidden = !state.selectedPark;
  if (!state.selectedPark) return;
  el.innerHTML = '';
  const today = todayStr();
  state.dates.forEach((dateStr) => {
    const d = new Date(dateStr + 'T00:00:00');
    const tab = document.createElement('div');
    tab.className = 'day-tab' + (dateStr === state.selectedDate ? ' active' : '') + (dateStr === today ? ' today' : '');
    tab.innerHTML = `<span class="dow">${d.toLocaleDateString(undefined, { weekday: 'short' })}</span><span class="num">${d.getDate()}</span>`;
    tab.addEventListener('click', () => {
      if (state.selectedDate === dateStr) return;
      state.selectedDate = dateStr;
      renderDayTabs();
      syncURL();
      renderGroups(); // every court's full window is already fetched — just re-render
    });
    el.appendChild(tab);
  });
}

function renderTimeFilter() {
  const wrap = document.getElementById('time-filter');
  wrap.hidden = !state.selectedPark;
  if (!state.selectedPark) return;

  const presetsEl = document.getElementById('time-presets');
  presetsEl.innerHTML = '';
  TIME_PRESETS.forEach((p) => {
    const chip = document.createElement('button');
    const active = state.timeStart === p.start && state.timeEnd === p.end;
    chip.className = 'chip' + (active ? ' active' : '');
    chip.textContent = p.label;
    chip.addEventListener('click', () => {
      state.timeStart = p.start;
      state.timeEnd = p.end;
      renderTimeFilter();
      syncURL();
      renderGroups(); // already-fetched data — just re-render, no new fetch
    });
    presetsEl.appendChild(chip);
  });

  const [globalMin, globalMax] = state.timeRange;
  const startSelect = document.getElementById('time-start');
  const endSelect = document.getElementById('time-end');

  const startVal = state.timeStart || minToHHMM(globalMin);
  const startOptions = timeOptionsList(globalMin, globalMax - SLOT_MINUTES, SLOT_MINUTES);
  startSelect.innerHTML = startOptions
    .map((t) => `<option value="${t}"${t === startVal ? ' selected' : ''}>${minToLabel(hhmmToMin(t))}</option>`)
    .join('');

  const endOptions = timeOptionsList(hhmmToMin(startVal) + SLOT_MINUTES, globalMax, SLOT_MINUTES);
  const desiredEndVal = state.timeEnd || minToHHMM(globalMax);
  const endVal = endOptions.includes(desiredEndVal) ? desiredEndVal : endOptions[0];
  endSelect.innerHTML = endOptions
    .map((t) => `<option value="${t}"${t === endVal ? ' selected' : ''}>${minToLabel(hhmmToMin(t))}</option>`)
    .join('');

  // Keep state in sync if the end value had to be clamped to stay after the start.
  if (state.timeStart && state.timeEnd && endVal !== state.timeEnd) state.timeEnd = endVal;
}

function initTimeFilterInputs() {
  const startSelect = document.getElementById('time-start');
  const endSelect = document.getElementById('time-end');

  function apply() {
    state.timeStart = startSelect.value;
    state.timeEnd = endSelect.value;
    renderTimeFilter();
    syncURL();
    renderGroups();
  }

  startSelect.addEventListener('change', apply);
  endSelect.addEventListener('change', apply);
}

// Computes a court's confirmed-live availabilities for the selected date
// from its already-fetched result (or null if that's not known yet).
function courtAvailabilitiesForSelectedDate(court) {
  const result = state.results.get(court.ID);
  if (!result || result.loading || result.error) return null;
  if (isVccCourt(court)) return vccAvailabilities(result.sessions && result.sessions[state.selectedDate]);
  const day = court.Dates[state.selectedDate];
  const dayStartMin = day ? hhmmToMin(day.StartTime) : 420;
  const dayEndMin = day ? hhmmToMin(day.EndTime) : 1320;
  const slots = (result.days && result.days[state.selectedDate]) || [];
  return slotsToAvailabilities(slots, dayStartMin, dayEndMin);
}

// Whether a court should still be shown under the current time filter. A
// court whose result hasn't loaded yet (or failed) stays visible — there's
// nothing to judge it against, and hiding a still-loading row would look
// like it silently vanished once its result came in and failed the filter.
function courtMatchesTimeFilter(court) {
  if (!state.timeStart || !state.timeEnd) return true;
  const availabilities = courtAvailabilitiesForSelectedDate(court);
  if (availabilities === null) return true;
  return availabilitiesOverlapRange(availabilities, state.timeStart, state.timeEnd);
}

// courtsForSelectedPark() filtered by the time filter — the actual set of
// rows to render. Distinct from courtsForSelectedPark() itself, which stays
// the fetch scope and the "N courts" header count regardless of the time
// filter.
function visibleCourtsForRender() {
  return courtsForSelectedPark().filter(courtMatchesTimeFilter);
}

function axisRangeForSelectedDate(courts) {
  let min = Infinity;
  let max = -Infinity;
  courts.forEach((c) => {
    const day = c.Dates[state.selectedDate];
    if (!day) return;
    min = Math.min(min, hhmmToMin(day.StartTime));
    max = Math.max(max, hhmmToMin(day.EndTime));
  });
  if (!isFinite(min)) return [420, 1320];
  if (state.selectedDate === todayStr()) {
    min = Math.max(min, Math.min(nowMinutes(), max));
  }
  if (state.timeStart && state.timeEnd) {
    min = Math.max(min, hhmmToMin(state.timeStart));
    max = Math.min(max, hhmmToMin(state.timeEnd));
    if (min >= max) return [hhmmToMin(state.timeStart), hhmmToMin(state.timeEnd)];
  }
  return [min, max];
}

function axisTickStep(spanMinutes) {
  const narrow = window.innerWidth < 600;
  const railWidth = Math.min(window.innerWidth, 1100) - (narrow ? 32 : 242);
  const maxLabels = Math.max(3, Math.floor(railWidth / 64));
  const rawStep = spanMinutes / maxLabels;
  return Math.max(30, Math.ceil(rawStep / 30) * 30);
}

function renderTimelineAxis(axisMin, axisMax) {
  const axisEl = document.getElementById('timeline-axis');
  axisEl.innerHTML = '';
  axisEl.hidden = false;

  const spacer = document.createElement('div');
  const axisInner = document.createElement('div');
  axisInner.className = 'hour-axis';
  const span = axisMax - axisMin || 1;
  const step = axisTickStep(span);
  const firstTick = Math.ceil(axisMin / step) * step;
  for (let m = firstTick; m <= axisMax; m += step) {
    const label = document.createElement('span');
    label.style.left = `${((m - axisMin) / span) * 100}%`;
    label.textContent = minToLabel(m);
    axisInner.appendChild(label);
  }
  axisEl.appendChild(spacer);
  axisEl.appendChild(axisInner);
}

function renderCourtTimeline(court, axisMin, axisMax) {
  const wrap = document.createElement('div');
  wrap.className = 'timeline-wrap';
  const track = document.createElement('div');
  const span = axisMax - axisMin || 1;

  const result = state.results.get(court.ID);
  const dropIn = isDropIn(court);

  if (!result || result.loading) {
    track.className = 'timeline loading';
    wrap.appendChild(track);
    return wrap;
  }

  track.className = 'timeline closed';

  if (result.error) {
    track.title = result.error;
    const block = document.createElement('div');
    block.className = 'block error-block';
    block.style.left = '0%';
    block.style.width = '100%';
    block.title = `Couldn't verify: ${result.error}`;
    track.appendChild(block);
    wrap.appendChild(track);
    return wrap;
  }

  const day = court.Dates[state.selectedDate];
  const dayStartMin = day ? hhmmToMin(day.StartTime) : 420;
  const dayEndMin = day ? hhmmToMin(day.EndTime) : 1320;
  const availabilities = courtAvailabilitiesForSelectedDate(court) || [];
  const events = gapsAsBooked(availabilities, dayStartMin, dayEndMin);

  availabilities.forEach((a) => {
    const s = hhmmToMin(a.StartTime);
    const e = hhmmToMin(a.EndTime);
    const block = document.createElement('div');
    block.className = 'block available' + (dropIn ? ' drop-in' : '');
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = isVccCourt(court)
      ? `Bookable session ${minToLabel(s)}–${minToLabel(e)} ($30 per 90 min)`
      : `Confirmed live ${minToLabel(s)}–${minToLabel(e)}`;
    track.appendChild(block);
  });

  events.forEach((ev) => {
    const s = hhmmToMin(ev.StartTime);
    const e = hhmmToMin(ev.EndTime);
    const block = document.createElement('div');
    block.className = 'block booked';
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = `Not currently bookable ${minToLabel(s)}–${minToLabel(e)}`;
    track.appendChild(block);
  });

  if (state.selectedDate === todayStr()) {
    const nowMin = nowMinutes();
    if (nowMin >= axisMin && nowMin <= axisMax) {
      const line = document.createElement('div');
      line.className = 'now-line';
      line.style.left = `${((nowMin - axisMin) / span) * 100}%`;
      track.appendChild(line);
    }
  }

  wrap.appendChild(track);
  return wrap;
}

function buildCourtLabel(court) {
  const label = document.createElement('div');
  label.className = 'court-label';
  const pillClass = court.FacilityType.toLowerCase();
  const shortName = court.RecordName.replace(court.ParkName + ' - ' + court.FacilityType + ' - ', '');
  const dropInBadge = isDropIn(court)
    ? `<span class="dropin-pill" title="Drop-in court — no reservation needed, first come first served">Drop-in</span>`
    : '';
  const indoorBadge = isVccCourt(court)
    ? `<span class="dropin-pill" title="Indoor court, booked in fixed 90-minute sessions ($30)">Indoor · 90 min</span>`
    : '';
  const result = state.results.get(court.ID);
  let statusNote = '';
  if (result && result.loading) statusNote = `<br><span class="shared-note">⏳ checking live…</span>`;
  else if (result && result.error) statusNote = `<br><span class="shared-note" title="${result.error}">⚠️ couldn't verify this court</span>`;

  const bookLabel = state.pickleMode ? 'Dill with it 🥒' : 'Book →';
  label.innerHTML = `<span class="type-pill ${pillClass}">${court.FacilityType}</span>${dropInBadge}${indoorBadge}<br>${shortName} <a class="book-link" href="${bookingUrl(court)}" target="_blank" rel="noopener">${bookLabel}</a>${statusNote}`;
  return label;
}

function buildGroupHeader(courts) {
  const parkCourt = courts[0];
  const mapLink = (parkCourt && parkCourt.Latitude != null && parkCourt.Longitude != null)
    ? `<a class="map-link" href="https://www.google.com/maps/search/?api=1&query=${parkCourt.Latitude},${parkCourt.Longitude}" target="_blank" rel="noopener">📍 Map</a>`
    : '';
  const header = document.createElement('div');
  header.className = 'group-header';
  header.innerHTML = `<h3>${state.selectedPark}</h3><span class="count">${courts.length} court${courts.length === 1 ? '' : 's'}</span>${mapLink}`;
  return header;
}

// Structural render: park header + one row per court, each reflecting
// whatever's currently in state.results (loading/error/data). Called once
// per park/date selection — NOT on every court's async result, so
// already-finished rows don't get torn down and re-animated every time a
// different court finishes (see updateCourtRow for that).
function renderGroups() {
  const groupsEl = document.getElementById('groups');
  const legendEl = document.getElementById('legend');
  groupsEl.innerHTML = '';

  if (!state.selectedPark) {
    document.getElementById('timeline-axis').hidden = true;
    legendEl.hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '👆 Pick a park above to check its courts live.';
    groupsEl.appendChild(empty);
    return;
  }

  legendEl.hidden = false;

  const courts = courtsForSelectedPark();
  if (courts.length === 0) {
    document.getElementById('timeline-axis').hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = `${state.selectedPark} has no ${state.sport} courts.`;
    groupsEl.appendChild(empty);
    return;
  }

  // Conference Centre days with no sessions at all (before the City's
  // released range, after it, or a closed day inside it) get one
  // explanatory message instead of four all-red rows.
  const vccNotice =
    state.selectedPark === VCC_PARK_NAME && state.vccRange !== undefined
      ? vccDayNotice(state.vccRange, state.selectedDate)
      : null;
  if (vccNotice) {
    document.getElementById('timeline-axis').hidden = true;
    legendEl.hidden = true;
    state.currentAxis = null;
    const group = document.createElement('section');
    group.className = 'group fade-in';
    group.appendChild(buildGroupHeader(courts));
    const notice = document.createElement('div');
    notice.className = 'empty-state vcc-notice';
    notice.textContent = vccNotice;
    group.appendChild(notice);
    groupsEl.appendChild(group);
    return;
  }

  const visible = visibleCourtsForRender();
  const [axisMin, axisMax] = axisRangeForSelectedDate(courts);
  state.currentAxis = [axisMin, axisMax];

  if (visible.length === 0) {
    document.getElementById('timeline-axis').hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No courts match the current filters.';
    groupsEl.appendChild(empty);
    return;
  }

  renderTimelineAxis(axisMin, axisMax);

  const group = document.createElement('section');
  group.className = 'group fade-in';

  group.appendChild(buildGroupHeader(courts));

  visible.forEach((court) => {
    const row = document.createElement('div');
    row.className = 'court-row';
    row.id = `row-${court.ID}`;
    row.appendChild(buildCourtLabel(court));
    row.appendChild(renderCourtTimeline(court, axisMin, axisMax));
    group.appendChild(row);
  });

  groupsEl.appendChild(group);
}

// If removing a filtered-out row (see updateCourtRow) leaves zero rows
// behind, the group would otherwise sit there as a header with nothing
// under it — swap in the same "no matches" message renderGroups() shows
// when the time filter already excludes everything at render time.
function reconcileEmptyGroup() {
  const groupsEl = document.getElementById('groups');
  if (groupsEl.querySelector('.court-row')) return;
  if (!groupsEl.querySelector('.group')) return; // nothing to reconcile
  groupsEl.innerHTML = '';
  document.getElementById('timeline-axis').hidden = true;
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.textContent = 'No courts match the current filters.';
  groupsEl.appendChild(empty);
}

// Incremental update for one court once its own result lands — replaces
// only that row's contents in place, leaving every other row (and its
// already-settled animations) untouched. If a time filter is active and
// this court's now-known result doesn't match it, the row is removed
// instead — it was shown while loading (nothing to judge it against yet),
// but now there's an answer.
function updateCourtRow(court) {
  const row = document.getElementById(`row-${court.ID}`);
  if (!row || !state.currentAxis) return;

  if (!courtMatchesTimeFilter(court)) {
    row.remove();
    reconcileEmptyGroup();
    return;
  }

  const [axisMin, axisMax] = state.currentAxis;
  row.innerHTML = '';
  row.appendChild(buildCourtLabel(court));
  row.appendChild(renderCourtTimeline(court, axisMin, axisMax));
}

// Fetches each court's whole ~22-day window once, POOL_SIZE at a time.
// Triggered only by picking a park (not by switching dates afterwards —
// renderGroups() re-derives that date's view from the already-fetched data).
async function runVerification() {
  renderDayTabs();
  renderTimeFilter();

  if (!state.selectedPark) {
    renderGroups();
    return;
  }

  const gen = ++state.requestGen;
  const courts = courtsForSelectedPark();
  const progressEl = document.getElementById('progress');
  let cooldownError = null; // set once apiFetch trips the circuit breaker — see lib/rateLimit.js

  state.results = new Map();
  courts.forEach((c) => state.results.set(c.ID, { loading: true }));
  renderGroups();

  if (state.selectedPark === VCC_PARK_NAME) {
    await runVccVerification(gen, courts, progressEl);
    return;
  }

  progressEl.hidden = false;
  progressEl.className = 'status';
  progressEl.textContent = `Checking ${courts.length} court${courts.length === 1 ? '' : 's'} live — 0 of ${courts.length} done…`;

  await runPool(
    courts,
    POOL_SIZE,
    async (court) => {
      if (state.requestGen !== gen) return; // a newer park/date selection superseded this run

      // date param is the start of the range to fetch, not a single day —
      // the response covers the court's whole ~22-day window.
      const url = `/api/verify?facilityId=${encodeURIComponent(court.ID)}&date=${encodeURIComponent(state.dates[0])}&facilityType=${encodeURIComponent(court.FacilityType)}`;
      try {
        const res = await apiFetch(url);
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.error) {
          throw new Error((json && json.error) || `Server responded ${res.status}`);
        }
        state.results.set(court.ID, { loading: false, days: json.days || {} });
      } catch (err) {
        state.results.set(court.ID, { loading: false, error: err.message });
        if (err instanceof CooldownError) cooldownError = err;
      }

      if (state.requestGen !== gen) return;
      updateCourtRow(court);
    },
    (completed, total) => {
      if (state.requestGen !== gen) return;
      progressEl.textContent = `Checking ${total} court${total === 1 ? '' : 's'} live — ${completed} of ${total} done…`;
    }
  );

  if (state.requestGen === gen) {
    if (cooldownError) {
      // Later queued courts already stopped themselves — apiFetch refuses
      // to make a request at all once the cooldown it just started is
      // active (see lib/rateLimit.js) — this just makes that visible as one
      // clear banner instead of a wall of identical per-row errors.
      progressEl.hidden = false;
      progressEl.className = 'status error';
      progressEl.textContent = cooldownError.message;
      retryAfterCooldown(cooldownError, runVerification);
    } else {
      progressEl.hidden = true;
    }
  }
}

// The Conference Centre's courts all come from one calendar, so one
// /api/vcc call (not one per court) covers all of them for the whole window.
async function runVccVerification(gen, courts, progressEl) {
  progressEl.hidden = false;
  progressEl.className = 'status';
  progressEl.textContent = `Checking ${courts.length} court${courts.length === 1 ? '' : 's'} live…`;

  const vcc = state.courts.filter(isVccCourt);
  state.vccRange = undefined;
  try {
    const res = await apiFetch(`/api/vcc?date=${encodeURIComponent(state.dates[0])}`);
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) throw new Error((json && json.error) || `Server responded ${res.status}`);
    if (state.requestGen !== gen) return;
    applyVccResponse(vcc, json).forEach((result, id) => state.results.set(id, result));
    state.vccRange = vccSessionRange(json);
  } catch (err) {
    if (state.requestGen !== gen) return;
    vcc.forEach((c) => state.results.set(c.ID, { loading: false, error: err.message }));
    if (err instanceof CooldownError) {
      progressEl.className = 'status error';
      progressEl.textContent = err.message;
      retryAfterCooldown(err, runVerification);
      renderGroups();
      return;
    }
  }

  progressEl.hidden = true;
  // Day bounds may have changed (see applyVccResponse), so redraw the whole
  // group, axis included — not just each row.
  renderGroups();
}

const PICKLE_RAIN_EMOJI = ['🥒', '🥒', '🥒', '✨', '🎾'];
const PICKLE_RAIN_COUNT = 18;

function startPickleRain() {
  const rain = document.getElementById('pickle-rain');
  rain.innerHTML = '';
  for (let i = 0; i < PICKLE_RAIN_COUNT; i++) {
    const drop = document.createElement('span');
    drop.className = 'pickle-drop';
    drop.textContent = PICKLE_RAIN_EMOJI[Math.floor(Math.random() * PICKLE_RAIN_EMOJI.length)];
    drop.style.left = `${Math.random() * 100}%`;
    drop.style.fontSize = `${18 + Math.random() * 22}px`;
    drop.style.animationDuration = `${6 + Math.random() * 8}s`;
    drop.style.animationDelay = `-${Math.random() * 10}s`;
    rain.appendChild(drop);
  }
}

function stopPickleRain() {
  document.getElementById('pickle-rain').innerHTML = '';
}

function pickleConfettiBurst() {
  const burst = document.createElement('div');
  burst.className = 'pickle-confetti-burst';
  const emoji = ['🥒', '🎉', '✨', '🎾'];
  for (let i = 0; i < 28; i++) {
    const piece = document.createElement('span');
    piece.textContent = emoji[Math.floor(Math.random() * emoji.length)];
    piece.style.setProperty('--angle', `${Math.random() * 360}deg`);
    piece.style.setProperty('--distance', `${120 + Math.random() * 200}px`);
    piece.style.animationDelay = `${Math.random() * 0.15}s`;
    burst.appendChild(piece);
  }
  document.body.appendChild(burst);
  setTimeout(() => burst.remove(), 1600);
}

function applyPickleMode() {
  document.body.classList.toggle('pickle-mode', state.pickleMode);
  document.getElementById('pickle-toggle').classList.toggle('active', state.pickleMode);
  if (state.pickleMode) startPickleRain();
  else stopPickleRain();
}

function initPickleMode() {
  try {
    state.pickleMode = localStorage.getItem(PICKLE_MODE_KEY) === '1';
  } catch (err) {
    state.pickleMode = false;
  }
  applyPickleMode();

  document.getElementById('pickle-toggle').addEventListener('click', () => {
    state.pickleMode = !state.pickleMode;
    try {
      localStorage.setItem(PICKLE_MODE_KEY, state.pickleMode ? '1' : '0');
    } catch (err) {
      // localStorage unavailable — pickle mode just won't persist across reloads
    }
    applyPickleMode();
    if (state.pickleMode) pickleConfettiBurst();
    renderGroups();
  });
}

async function init() {
  const pageStatus = document.getElementById('page-status');
  try {
    const res = await apiFetch('/api/courts');
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    const json = await res.json();
    if (json.status !== 200) throw new Error('Upstream API error');
    state.courts = Object.values(json.data);
    if (state.courts.length === 0) throw new Error('No court data returned');
  } catch (err) {
    pageStatus.textContent = `Couldn't load court data: ${err.message}`;
    pageStatus.classList.add('error');
    retryAfterCooldown(err, init); // recovers on its own once the pause ends, if this page is left open
    return;
  }

  state.dates = Object.keys(state.courts[0].Dates).sort();
  state.courts.push(...vccCourts(state.dates));
  state.timeRange = computeGlobalTimeRange();

  const params = new URLSearchParams(location.search);
  Object.assign(state, parseSportAndTimeParams(params));

  const parkParam = params.get('park');
  const dateParam = params.get('date');
  if (parkParam) {
    const name = parkNameForId(parkParam);
    if (name) state.selectedPark = name;
  }
  state.selectedDate = resolveSelectedDate(dateParam, state.dates, todayStr());

  pageStatus.hidden = true;
  const appEl = document.getElementById('app');
  appEl.hidden = false;
  appEl.classList.add('fade-in');

  renderSportToggle();
  renderParkSelect();
  renderDayTabs();
  renderTimeFilter();
  initTimeFilterInputs();
  syncURL();

  if (state.selectedPark) {
    await runVerification();
  } else {
    renderGroups();
  }
}

initPickleMode();
init();
