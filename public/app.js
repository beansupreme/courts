const BOOKING_WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
function bookingUrl(courtId) {
  return `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages/Facility?facilityId=${courtId}&widgetId=${BOOKING_WIDGET_ID}`;
}

const PARK_ORDER = [
  'Banfield Park', 'Barnard Park', 'Beacon Hill Park', 'Central Park',
  'Franklin Green', 'Hollywood Park', 'Oaklands Park', 'Stadacona Park',
  'Todd Park', 'Topaz Park',
];

const TIME_PRESETS = [
  { label: 'Any time', start: null, end: null },
  { label: 'Morning', start: '0700', end: '1200' },
  { label: 'Afternoon', start: '1200', end: '1700' },
  { label: 'Happy Hour', start: '1400', end: '1800' },
  { label: 'Evening', start: '1700', end: '2200' },
];

const HEADER_TEXT = {
  All: '🥒🎾 Victoria Courts',
  Pickleball: '🥒 Pickleball',
  Tennis: '🎾 Tennis',
};

const state = {
  courts: [],
  dates: [],
  selectedDate: null,
  sport: 'All',
  parks: new Set(PARK_ORDER),
  timeStart: null,
  timeEnd: null,
  timeRange: [420, 1320],
  rightNowExpanded: false,
  pickleMode: false,
};

const RIGHT_NOW_LIMIT = 6;
const PICKLE_MODE_KEY = 'pickleballz.pickleMode';

function hhmmToMin(hhmm) {
  return parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(2), 10);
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

function minToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}`;
}

// Bookings only happen in 30-minute increments, so the time-filter dropdowns
// and the timeline axis both snap to that grid.
const SLOT_MINUTES = 30;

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

function timeOptionsList(minMin, maxMin) {
  const opts = [];
  for (let m = minMin; m <= maxMin; m += SLOT_MINUTES) opts.push(minToHHMM(m));
  return opts;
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
        day.Events.forEach((ev) => intervals.push([hhmmToMin(ev.StartTime), hhmmToMin(ev.EndTime), c]));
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

      combined.sort((a, b) => hhmmToMin(a.StartTime) - hhmmToMin(b.StartTime));
      const merged = [];
      combined.forEach((ev) => {
        const s = hhmmToMin(ev.StartTime);
        const e = hhmmToMin(ev.EndTime);
        const last = merged[merged.length - 1];
        if (last && s <= last.end) last.end = Math.max(last.end, e);
        else merged.push({ start: s, end: e });
      });

      group.forEach((c) => {
        const day = c.Dates[dateStr];
        if (!day) return;
        const dayStart = hhmmToMin(day.StartTime);
        const dayEnd = hhmmToMin(day.EndTime);

        day.Events = merged.map((m) => ({
          StartTime: minToHHMM(m.start),
          EndTime: minToHHMM(m.end),
        }));

        const avail = [];
        let cursor = dayStart;
        merged.forEach((m) => {
          const s = Math.max(m.start, dayStart);
          const e = Math.min(m.end, dayEnd);
          if (s > cursor) avail.push({ StartTime: minToHHMM(cursor), EndTime: minToHHMM(s) });
          cursor = Math.max(cursor, e);
        });
        if (cursor < dayEnd) avail.push({ StartTime: minToHHMM(cursor), EndTime: minToHHMM(dayEnd) });
        day.Availabilities = avail;
      });
    });
  });
}

function parkIdForName(name) {
  const court = state.courts.find((c) => c.ParkName === name);
  return court ? court.ParkId : null;
}

function parkNameForId(id) {
  const court = state.courts.find((c) => c.ParkId === id);
  return court ? court.ParkName : null;
}

function defaultDate() {
  return state.dates.includes(todayStr()) ? todayStr() : state.dates[0];
}

// Parks that have at least one court of the currently selected sport —
// e.g. Stadacona (tennis-only) is excluded once "Pickleball" is chosen.
function parksForCurrentSport() {
  return PARK_ORDER.filter((p) =>
    state.courts.some((c) => c.ParkName === p && (state.sport === 'All' || c.FacilityType === state.sport))
  );
}

function applyURLParams() {
  const params = new URLSearchParams(location.search);

  const sportParam = params.get('sport');
  if (sportParam === 'pickleball') state.sport = 'Pickleball';
  else if (sportParam === 'tennis') state.sport = 'Tennis';

  const parksParam = params.get('parks');
  if (parksParam !== null) {
    const names = parksParam.split(',').filter(Boolean).map(parkNameForId).filter(Boolean);
    state.parks = new Set(names);
  }

  const dateParam = params.get('date');
  if (dateParam && state.dates.includes(dateParam)) state.selectedDate = dateParam;

  const startParam = params.get('start');
  const endParam = params.get('end');
  if (
    startParam && endParam &&
    /^\d{4}$/.test(startParam) && /^\d{4}$/.test(endParam) &&
    hhmmToMin(startParam) < hhmmToMin(endParam)
  ) {
    state.timeStart = startParam;
    state.timeEnd = endParam;
  }
}

function syncURL() {
  const params = new URLSearchParams();
  if (state.sport !== 'All') params.set('sport', state.sport.toLowerCase());

  const relevantParks = parksForCurrentSport();
  const selectedRelevant = relevantParks.filter((p) => state.parks.has(p));
  if (selectedRelevant.length !== relevantParks.length) {
    const ids = selectedRelevant.map(parkIdForName).filter(Boolean);
    params.set('parks', ids.join(','));
  }

  if (state.selectedDate !== defaultDate()) params.set('date', state.selectedDate);

  if (state.timeStart && state.timeEnd) {
    params.set('start', state.timeStart);
    params.set('end', state.timeEnd);
  }

  const qs = params.toString();
  history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
}

function initCopyLink() {
  const btn = document.getElementById('copy-link');
  btn.addEventListener('click', async () => {
    const original = btn.textContent;
    try {
      await navigator.clipboard.writeText(location.href);
      btn.textContent = '✓ Copied!';
    } catch (err) {
      window.prompt('Copy this link:', location.href);
      return;
    }
    setTimeout(() => {
      btn.textContent = original;
    }, 1500);
  });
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
    renderAll();
  });
}

function renderTimeFilter() {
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
      renderAll();
    });
    presetsEl.appendChild(chip);
  });

  const [globalMin, globalMax] = state.timeRange;
  const startSelect = document.getElementById('time-start');
  const endSelect = document.getElementById('time-end');

  const startVal = state.timeStart || minToHHMM(globalMin);
  const startOptions = timeOptionsList(globalMin, globalMax - SLOT_MINUTES);
  startSelect.innerHTML = startOptions
    .map((t) => `<option value="${t}"${t === startVal ? ' selected' : ''}>${minToLabel(hhmmToMin(t))}</option>`)
    .join('');

  const endOptions = timeOptionsList(hhmmToMin(startVal) + SLOT_MINUTES, globalMax);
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
    renderAll();
  }

  startSelect.addEventListener('change', apply);
  endSelect.addEventListener('change', apply);
}

async function load() {
  const statusEl = document.getElementById('status');
  try {
    const res = await fetch('/api/courts');
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    const json = await res.json();
    if (json.status !== 200) throw new Error('Upstream API error');
    state.courts = Object.values(json.data);
    if (state.courts.length === 0) throw new Error('No court data returned');
    mergeSharedCourtAvailability(state.courts);
    state.timeRange = computeGlobalTimeRange();
    state.dates = Object.keys(state.courts[0].Dates).sort();
    state.selectedDate = defaultDate();
    applyURLParams();

    statusEl.hidden = true;
    const appEl = document.getElementById('app');
    appEl.hidden = false;
    appEl.classList.add('fade-in');
    renderControls();
    renderDayTabs();
    renderTimeFilter();
    initTimeFilterInputs();
    initCopyLink();
    initRightNowToggle();
    renderAll();
  } catch (err) {
    statusEl.textContent = `Couldn't load court data: ${err.message}`;
    statusEl.classList.add('error');
  }
}

function renderControls() {
  document.getElementById('app-title').textContent = HEADER_TEXT[state.sport];

  const sportEl = document.getElementById('sport-toggle');
  sportEl.innerHTML = '';
  ['All', 'Pickleball', 'Tennis'].forEach((s) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (state.sport === s ? ' active' : '');
    chip.textContent = s;
    chip.addEventListener('click', () => {
      state.sport = s;
      renderControls();
      renderAll();
    });
    sportEl.appendChild(chip);
  });

  const parkNames = parksForCurrentSport();
  const parkEl = document.getElementById('park-filter');
  parkEl.innerHTML = '';

  const clearBtn = document.createElement('button');
  clearBtn.className = 'chip chip-util';
  clearBtn.textContent = 'Clear all';
  clearBtn.title = 'Deselect all parks';
  clearBtn.addEventListener('click', () => {
    state.parks = new Set();
    renderControls();
    renderAll();
  });
  parkEl.appendChild(clearBtn);

  const selectAllBtn = document.createElement('button');
  selectAllBtn.className = 'chip chip-util';
  selectAllBtn.textContent = 'Select all';
  selectAllBtn.title = 'Select all parks';
  selectAllBtn.addEventListener('click', () => {
    state.parks = new Set(parkNames);
    renderControls();
    renderAll();
  });
  parkEl.appendChild(selectAllBtn);

  parkNames.forEach((p) => {
    const item = document.createElement('div');
    item.className = 'park-item';

    const chip = document.createElement('button');
    chip.className = 'chip' + (state.parks.has(p) ? ' active' : '');
    chip.textContent = p;
    chip.addEventListener('click', () => {
      if (state.parks.has(p)) state.parks.delete(p);
      else state.parks.add(p);
      renderControls();
      renderAll();
    });
    item.appendChild(chip);

    const onlyBtn = document.createElement('button');
    onlyBtn.className = 'only-btn';
    onlyBtn.textContent = 'only';
    onlyBtn.title = `Show only ${p}`;
    onlyBtn.addEventListener('click', () => {
      state.parks = new Set([p]);
      renderControls();
      renderAll();
    });
    item.appendChild(onlyBtn);

    parkEl.appendChild(item);
  });
}

function renderDayTabs() {
  const el = document.getElementById('day-tabs');
  el.innerHTML = '';
  const today = todayStr();
  state.dates.forEach((dateStr) => {
    const d = new Date(dateStr + 'T00:00:00');
    const tab = document.createElement('div');
    tab.className = 'day-tab' + (dateStr === state.selectedDate ? ' active' : '') + (dateStr === today ? ' today' : '');
    tab.innerHTML = `<span class="dow">${d.toLocaleDateString(undefined, { weekday: 'short' })}</span><span class="num">${d.getDate()}</span>`;
    tab.addEventListener('click', () => {
      state.selectedDate = dateStr;
      renderDayTabs();
      renderAll();
    });
    el.appendChild(tab);
  });
}

function filteredCourts() {
  return state.courts.filter((c) => {
    if (state.sport !== 'All' && c.FacilityType !== state.sport) return false;
    if (!state.parks.has(c.ParkName)) return false;
    if (state.timeStart && state.timeEnd) {
      const day = c.Dates[state.selectedDate];
      if (!day || !day.Availabilities) return false;
      const fs = hhmmToMin(state.timeStart);
      const fe = hhmmToMin(state.timeEnd);
      const overlaps = day.Availabilities.some((a) => hhmmToMin(a.StartTime) < fe && hhmmToMin(a.EndTime) > fs);
      if (!overlaps) return false;
    }
    return true;
  });
}

function axisRangeForDate(dateStr) {
  let min = Infinity;
  let max = -Infinity;
  state.courts.forEach((c) => {
    const day = c.Dates[dateStr];
    if (!day) return;
    min = Math.min(min, hhmmToMin(day.StartTime));
    max = Math.max(max, hhmmToMin(day.EndTime));
  });
  if (!isFinite(min)) return [420, 1320];
  if (dateStr === todayStr()) {
    // The API omits past-today slots entirely (nothing to book), so clip the
    // visible range to "now" onward rather than showing that gap as "closed".
    min = Math.max(min, Math.min(nowMinutes(), max));
  }
  if (state.timeStart && state.timeEnd) {
    min = Math.max(min, hhmmToMin(state.timeStart));
    max = Math.min(max, hhmmToMin(state.timeEnd));
    if (min >= max) return [hhmmToMin(state.timeStart), hhmmToMin(state.timeEnd)];
  }
  return [min, max];
}

function renderRightNow() {
  const section = document.getElementById('right-now');
  const list = document.getElementById('right-now-list');
  const today = todayStr();
  if (state.selectedDate !== today || (state.timeStart && state.timeEnd)) {
    section.hidden = true;
    return;
  }
  const nowMin = nowMinutes();
  const available = filteredCourts().filter((c) => {
    const day = c.Dates[today];
    if (!day || !day.Availabilities) return false;
    return day.Availabilities.some((a) => hhmmToMin(a.StartTime) <= nowMin && nowMin < hhmmToMin(a.EndTime));
  });

  if (available.length === 0) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  list.innerHTML = '';

  const shown = state.rightNowExpanded ? available : available.slice(0, RIGHT_NOW_LIMIT);
  shown.forEach((c) => {
    const dropIn = isDropIn(c);
    const chip = document.createElement(dropIn ? 'span' : 'a');
    chip.className = 'chip';
    chip.textContent = c.RecordName + (dropIn ? ' (drop-in)' : '');
    if (dropIn) {
      chip.title = 'Drop-in court — no reservation needed';
    } else {
      chip.href = bookingUrl(c.ID);
      chip.target = '_blank';
      chip.rel = 'noopener';
      chip.title = 'Book this court';
    }
    list.appendChild(chip);
  });

  const toggleBtn = document.getElementById('right-now-toggle');
  if (available.length > RIGHT_NOW_LIMIT) {
    toggleBtn.hidden = false;
    toggleBtn.textContent = state.rightNowExpanded ? 'Show less' : `Show ${available.length - RIGHT_NOW_LIMIT} more`;
  } else {
    toggleBtn.hidden = true;
    state.rightNowExpanded = false;
  }
}

function initRightNowToggle() {
  document.getElementById('right-now-toggle').addEventListener('click', () => {
    state.rightNowExpanded = !state.rightNowExpanded;
    renderRightNow();
  });
}

function isDropIn(court) {
  return /drop-in/i.test(court.RecordName);
}

function renderTimeline(court, dateStr, axisMin, axisMax) {
  const wrap = document.createElement('div');
  wrap.className = 'timeline-wrap';

  const day = court.Dates[dateStr];
  const track = document.createElement('div');
  const span = axisMax - axisMin || 1;

  if (!day) {
    track.className = 'timeline closed';
    wrap.appendChild(track);
    return wrap;
  }

  track.className = 'timeline closed';
  const dropIn = isDropIn(court);

  (day.Availabilities || []).forEach((a) => {
    const s = hhmmToMin(a.StartTime);
    const e = hhmmToMin(a.EndTime);
    const block = document.createElement('div');
    block.className = 'block available' + (dropIn ? ' drop-in' : '');
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = (a.Schedule || `Available ${minToLabel(s)}–${minToLabel(e)}`) + (dropIn ? ' (drop-in, no reservation)' : '');
    track.appendChild(block);
  });

  (day.Events || []).forEach((ev) => {
    const s = hhmmToMin(ev.StartTime);
    const e = hhmmToMin(ev.EndTime);
    const block = document.createElement('div');
    block.className = 'block booked';
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = `Booked ${minToLabel(s)}–${minToLabel(e)}`;
    track.appendChild(block);
  });

  if (dateStr === todayStr()) {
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

// Picks a label spacing (a multiple of 30 min) so ticks stay legible instead
// of crowding together on narrow screens.
function axisTickStep(spanMinutes) {
  const narrow = window.innerWidth < 600;
  const railWidth = Math.min(window.innerWidth, 1100) - (narrow ? 32 : 242);
  const maxLabels = Math.max(3, Math.floor(railWidth / 64));
  const rawStep = spanMinutes / maxLabels;
  return Math.max(SLOT_MINUTES, Math.ceil(rawStep / SLOT_MINUTES) * SLOT_MINUTES);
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

function renderAll() {
  syncURL();
  renderRightNow();

  const groupsEl = document.getElementById('groups');
  groupsEl.innerHTML = '';

  const courts = filteredCourts();
  if (courts.length === 0) {
    document.getElementById('timeline-axis').hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No courts match the current filters.';
    groupsEl.appendChild(empty);
    return;
  }

  const [axisMin, axisMax] = axisRangeForDate(state.selectedDate);
  renderTimelineAxis(axisMin, axisMax);

  const byPark = new Map();
  courts.forEach((c) => {
    if (!byPark.has(c.ParkName)) byPark.set(c.ParkName, []);
    byPark.get(c.ParkName).push(c);
  });

  const parkNames = PARK_ORDER.filter((p) => byPark.has(p));

  parkNames.forEach((parkName) => {
    const list = byPark.get(parkName).sort((a, b) => {
      if (a.FacilityType !== b.FacilityType) return a.FacilityType.localeCompare(b.FacilityType);
      return a.RecordName.localeCompare(b.RecordName, undefined, { numeric: true });
    });

    const group = document.createElement('section');
    group.className = 'group';

    const header = document.createElement('div');
    header.className = 'group-header';
    const parkCourt = list[0];
    const mapLink = (parkCourt.Latitude != null && parkCourt.Longitude != null)
      ? `<a class="map-link" href="https://www.google.com/maps/search/?api=1&query=${parkCourt.Latitude},${parkCourt.Longitude}" target="_blank" rel="noopener">📍 Map</a>`
      : '';
    header.innerHTML = `<h3>${parkName}</h3><span class="count">${list.length} court${list.length === 1 ? '' : 's'}</span>${mapLink}`;
    group.appendChild(header);

    list.forEach((court) => {
      const row = document.createElement('div');
      row.className = 'court-row';
      row.id = `row-${court.ID}`;

      const label = document.createElement('div');
      label.className = 'court-label';
      const pillClass = court.FacilityType.toLowerCase();
      const shortName = court.RecordName.replace(parkName + ' - ' + court.FacilityType + ' - ', '');
      const dropIn = isDropIn(court);
      const dropInBadge = dropIn
        ? `<span class="dropin-pill" title="Drop-in court — no reservation needed, first come first served">Drop-in</span>`
        : '';
      const bookLabel = state.pickleMode ? 'Dill with it 🥒' : 'Book →';
      const bookLink = dropIn
        ? ''
        : ` <a class="book-link" href="${bookingUrl(court.ID)}" target="_blank" rel="noopener">${bookLabel}</a>`;
      const verifyLink = ` <a class="verify-link" href="verify.html?facilityId=${encodeURIComponent(court.ID)}&date=${encodeURIComponent(state.selectedDate)}" target="_blank" rel="noopener" title="Check real-time availability directly on the official booking system for just this court">🔎 Verify</a>`;
      const sharedNote = court.sharedWith && court.sharedWith.length
        ? `<br><span class="shared-note" title="This is the same physical court as ${court.sharedWith.join(' / ')} — a booking on either blocks both.">⇄ same court as ${court.sharedWith.join(', ')}</span>`
        : '';
      label.innerHTML = `<span class="type-pill ${pillClass}">${court.FacilityType}</span>${dropInBadge}<br>${shortName}${bookLink}${verifyLink}${sharedNote}`;
      row.appendChild(label);

      row.appendChild(renderTimeline(court, state.selectedDate, axisMin, axisMax));
      group.appendChild(row);
    });

    groupsEl.appendChild(group);
  });
}

initPickleMode();
load();
setInterval(() => {
  if (state.selectedDate === todayStr()) renderAll();
}, 60 * 1000);

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.courts.length) renderAll();
  }, 150);
});
