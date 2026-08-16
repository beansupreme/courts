// "Live availability by location" page. Pick one park, and every court at
// that park gets checked against the live booking widget's real-time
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
  'Todd Park', 'Topaz Park',
];

const BOOKING_WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
function bookingUrl(courtId) {
  return `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages/Facility?facilityId=${courtId}&widgetId=${BOOKING_WIDGET_ID}`;
}

const POOL_SIZE = 3;

function hhmmToMin(hhmm) {
  return parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(2), 10);
}
function colonHHMMToMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
function minToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}`;
}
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
function isDropIn(court) {
  return /drop-in/i.test(court.RecordName);
}

// Runs `worker` over `items` with at most `concurrency` in flight at once —
// a small fixed-size pool, not a full Promise.all burst. `worker` receives
// (item, index) and its return value is ignored; use onDone for progress.
async function runPool(items, concurrency, worker, onDone) {
  let nextIndex = 0;
  let completed = 0;
  const size = Math.min(concurrency, items.length);
  const runners = new Array(size).fill(0).map(async () => {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      await worker(items[i], i);
      completed++;
      if (onDone) onDone(completed, items.length);
    }
  });
  await Promise.all(runners);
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

const state = {
  courts: [],
  dates: [],
  selectedDate: null,
  selectedPark: null,
  results: new Map(), // facilityId -> { loading, error, days: {'YYYY-MM-DD': ['HH:MM', ...]} } — days covers the whole ~22-day window, fetched once
  requestGen: 0,
};

function syncURL() {
  const params = new URLSearchParams();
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

function courtsForSelectedPark() {
  return state.courts
    .filter((c) => c.ParkName === state.selectedPark)
    .sort((a, b) => {
      if (a.FacilityType !== b.FacilityType) return a.FacilityType.localeCompare(b.FacilityType);
      return a.RecordName.localeCompare(b.RecordName, undefined, { numeric: true });
    });
}

function renderParkSelect() {
  const el = document.getElementById('park-select');
  el.innerHTML = '';
  const parkNames = PARK_ORDER.filter((p) => state.courts.some((c) => c.ParkName === p));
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
  const slots = (result.days && result.days[state.selectedDate]) || [];
  const availabilities = slotsToAvailabilities(slots, dayStartMin, dayEndMin);
  const events = gapsAsBooked(availabilities, dayStartMin, dayEndMin);

  availabilities.forEach((a) => {
    const s = hhmmToMin(a.StartTime);
    const e = hhmmToMin(a.EndTime);
    const block = document.createElement('div');
    block.className = 'block available' + (dropIn ? ' drop-in' : '');
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = `Confirmed live ${minToLabel(s)}–${minToLabel(e)}`;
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
  const result = state.results.get(court.ID);
  let statusNote = '';
  if (result && result.loading) statusNote = `<br><span class="shared-note">⏳ checking live…</span>`;
  else if (result && result.error) statusNote = `<br><span class="shared-note" title="${result.error}">⚠️ couldn't verify this court</span>`;

  label.innerHTML = `<span class="type-pill ${pillClass}">${court.FacilityType}</span>${dropInBadge}<br>${shortName} <a class="book-link" href="${bookingUrl(court.ID)}" target="_blank" rel="noopener">Book →</a>${statusNote}`;
  return label;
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
    document.getElementById('page-disclaimer').hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '👆 Pick a park above to check its courts live.';
    groupsEl.appendChild(empty);
    return;
  }

  legendEl.hidden = false;
  document.getElementById('page-disclaimer').hidden = false;

  const courts = courtsForSelectedPark();
  const [axisMin, axisMax] = axisRangeForSelectedDate(courts);
  state.currentAxis = [axisMin, axisMax];
  renderTimelineAxis(axisMin, axisMax);

  const group = document.createElement('section');
  group.className = 'group fade-in';

  const parkCourt = courts[0];
  const mapLink = (parkCourt && parkCourt.Latitude != null && parkCourt.Longitude != null)
    ? `<a class="map-link" href="https://www.google.com/maps/search/?api=1&query=${parkCourt.Latitude},${parkCourt.Longitude}" target="_blank" rel="noopener">📍 Map</a>`
    : '';
  const header = document.createElement('div');
  header.className = 'group-header';
  header.innerHTML = `<h3>${state.selectedPark}</h3><span class="count">${courts.length} court${courts.length === 1 ? '' : 's'}</span>${mapLink}`;
  group.appendChild(header);

  courts.forEach((court) => {
    const row = document.createElement('div');
    row.className = 'court-row';
    row.id = `row-${court.ID}`;
    row.appendChild(buildCourtLabel(court));
    row.appendChild(renderCourtTimeline(court, axisMin, axisMax));
    group.appendChild(row);
  });

  groupsEl.appendChild(group);
}

// Incremental update for one court once its own result lands — replaces
// only that row's contents in place, leaving every other row (and its
// already-settled animations) untouched.
function updateCourtRow(court) {
  const row = document.getElementById(`row-${court.ID}`);
  if (!row || !state.currentAxis) return;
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

  if (!state.selectedPark) {
    renderGroups();
    return;
  }

  const gen = ++state.requestGen;
  const courts = courtsForSelectedPark();
  const progressEl = document.getElementById('progress');

  state.results = new Map();
  courts.forEach((c) => state.results.set(c.ID, { loading: true }));
  renderGroups();

  progressEl.hidden = false;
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
        const res = await fetch(url);
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.error) {
          throw new Error((json && json.error) || `Server responded ${res.status}`);
        }
        state.results.set(court.ID, { loading: false, days: json.days || {} });
      } catch (err) {
        state.results.set(court.ID, { loading: false, error: err.message });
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
    progressEl.hidden = true;
  }
}

async function init() {
  const pageStatus = document.getElementById('page-status');
  try {
    const res = await fetch('/api/courts');
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    const json = await res.json();
    if (json.status !== 200) throw new Error('Upstream API error');
    state.courts = Object.values(json.data);
    if (state.courts.length === 0) throw new Error('No court data returned');
  } catch (err) {
    pageStatus.textContent = `Couldn't load court data: ${err.message}`;
    pageStatus.classList.add('error');
    return;
  }

  state.dates = Object.keys(state.courts[0].Dates).sort();
  state.selectedDate = state.dates.includes(todayStr()) ? todayStr() : state.dates[0];

  const params = new URLSearchParams(location.search);
  const parkParam = params.get('park');
  const dateParam = params.get('date');
  if (parkParam) {
    const name = parkNameForId(parkParam);
    if (name) state.selectedPark = name;
  }
  if (dateParam && state.dates.includes(dateParam)) state.selectedDate = dateParam;

  pageStatus.hidden = true;
  const appEl = document.getElementById('app');
  appEl.hidden = false;
  appEl.classList.add('fade-in');

  renderParkSelect();
  renderDayTabs();
  syncURL();

  if (state.selectedPark) {
    await runVerification();
  } else {
    renderGroups();
  }
}

init();
