const BOOKING_WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
function bookingUrl(courtId) {
  return `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages/Facility?facilityId=${courtId}&widgetId=${BOOKING_WIDGET_ID}`;
}

const PARK_ORDER = [
  'Banfield Park', 'Barnard Park', 'Beacon Hill Park', 'Central Park',
  'Franklin Green', 'Hollywood Park', 'Oaklands Park', 'Stadacona Park',
  'Todd Park', 'Topaz Park',
];

const state = {
  courts: [],
  dates: [],
  selectedDate: null,
  sport: 'All',
  parks: new Set(PARK_ORDER),
};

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

async function load() {
  const statusEl = document.getElementById('status');
  try {
    const res = await fetch('/api/courts');
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    const json = await res.json();
    if (json.status !== 200) throw new Error('Upstream API error');
    state.courts = Object.values(json.data);
    if (state.courts.length === 0) throw new Error('No court data returned');
    state.dates = Object.keys(state.courts[0].Dates).sort();
    state.selectedDate = state.dates.includes(todayStr()) ? todayStr() : state.dates[0];

    statusEl.hidden = true;
    document.getElementById('app').hidden = false;
    renderControls();
    renderDayTabs();
    renderAll();
  } catch (err) {
    statusEl.textContent = `Couldn't load court data: ${err.message}`;
    statusEl.classList.add('error');
  }
}

function renderControls() {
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

  const parkNames = PARK_ORDER.filter((p) => state.courts.some((c) => c.ParkName === p));
  const parkEl = document.getElementById('park-filter');
  parkEl.innerHTML = '';
  parkNames.forEach((p) => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (state.parks.has(p) ? ' active' : '');
    chip.textContent = p;
    chip.addEventListener('click', () => {
      if (state.parks.has(p)) state.parks.delete(p);
      else state.parks.add(p);
      renderControls();
      renderAll();
    });
    parkEl.appendChild(chip);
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
  return state.courts.filter(
    (c) => (state.sport === 'All' || c.FacilityType === state.sport) && state.parks.has(c.ParkName)
  );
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
  return [min, max];
}

function renderRightNow() {
  const section = document.getElementById('right-now');
  const list = document.getElementById('right-now-list');
  const today = todayStr();
  if (state.selectedDate !== today) {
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
  available.forEach((c) => {
    const chip = document.createElement('a');
    chip.className = 'chip';
    chip.textContent = c.RecordName;
    chip.href = bookingUrl(c.ID);
    chip.target = '_blank';
    chip.rel = 'noopener';
    chip.title = 'Book this court';
    list.appendChild(chip);
  });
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

  (day.Availabilities || []).forEach((a) => {
    const s = hhmmToMin(a.StartTime);
    const e = hhmmToMin(a.EndTime);
    const block = document.createElement('div');
    block.className = 'block available';
    block.style.left = `${((s - axisMin) / span) * 100}%`;
    block.style.width = `${((e - s) / span) * 100}%`;
    block.title = a.Schedule || `Available ${minToLabel(s)}–${minToLabel(e)}`;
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

function renderAll() {
  renderRightNow();

  const groupsEl = document.getElementById('groups');
  groupsEl.innerHTML = '';

  const courts = filteredCourts();
  if (courts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No courts match the current filters.';
    groupsEl.appendChild(empty);
    return;
  }

  const [axisMin, axisMax] = axisRangeForDate(state.selectedDate);

  const byPark = new Map();
  courts.forEach((c) => {
    if (!byPark.has(c.ParkName)) byPark.set(c.ParkName, []);
    byPark.get(c.ParkName).push(c);
  });

  const parkNames = PARK_ORDER.filter((p) => byPark.has(p));

  parkNames.forEach((parkName, idx) => {
    const list = byPark.get(parkName).sort((a, b) => {
      if (a.FacilityType !== b.FacilityType) return a.FacilityType.localeCompare(b.FacilityType);
      return a.RecordName.localeCompare(b.RecordName, undefined, { numeric: true });
    });

    const group = document.createElement('section');
    group.className = 'group';

    const header = document.createElement('div');
    header.className = 'group-header';
    header.innerHTML = `<h3>${parkName}</h3><span class="count">${list.length} court${list.length === 1 ? '' : 's'}</span>`;
    group.appendChild(header);

    if (idx === 0) {
      const gridWrap = document.createElement('div');
      gridWrap.className = 'axis-row';
      const spacer = document.createElement('div');
      const axisInner = document.createElement('div');
      axisInner.className = 'hour-axis';
      const span = axisMax - axisMin || 1;
      for (let m = axisMin; m <= axisMax; m += 60) {
        const label = document.createElement('span');
        label.style.left = `${((m - axisMin) / span) * 100}%`;
        label.textContent = minToLabel(m);
        axisInner.appendChild(label);
      }
      gridWrap.appendChild(spacer);
      gridWrap.appendChild(axisInner);
      group.appendChild(gridWrap);
    }

    list.forEach((court) => {
      const row = document.createElement('div');
      row.className = 'court-row';
      row.id = `row-${court.ID}`;

      const label = document.createElement('div');
      label.className = 'court-label';
      const pillClass = court.FacilityType.toLowerCase();
      const shortName = court.RecordName.replace(parkName + ' - ' + court.FacilityType + ' - ', '');
      label.innerHTML = `<span class="type-pill ${pillClass}">${court.FacilityType}</span><br>${shortName} <a class="book-link" href="${bookingUrl(court.ID)}" target="_blank" rel="noopener">Book →</a>`;
      row.appendChild(label);

      row.appendChild(renderTimeline(court, state.selectedDate, axisMin, axisMax));
      group.appendChild(row);
    });

    groupsEl.appendChild(group);
  });
}

load();
setInterval(() => {
  if (state.selectedDate === todayStr()) renderAll();
}, 60 * 1000);
