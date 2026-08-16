// Standalone "verify live availability" page. Looks up ONE court on ONE
// date against the live booking widget's real-time endpoint (via
// /api/verify -> netlify/functions/verify.js), triggered only by loading
// this page directly or by clicking a day-tab on it.
//
// This page itself never loops or batches across courts. The one
// deliberate, bounded exception to the original "never batch" plan is
// location.html/location.js, which sequentially (not in parallel) checks
// every court at a single user-selected park, paced with a delay between
// calls. Don't extend that further (e.g. to "check all parks") and don't
// add batching here without the same care.

const BOOKING_WIDGET_ID = '2d849259-dcf3-41d0-a5d4-fea2489cc704';
function bookingUrl(courtId) {
  return `https://cityofvictoria.perfectmind.com/23404/Clients/BookMe4LandingPages/Facility?facilityId=${courtId}&widgetId=${BOOKING_WIDGET_ID}`;
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function hhmmToLabel(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  let hh = h % 12;
  if (hh === 0) hh = 12;
  return m === 0 ? `${hh}${ampm}` : `${hh}:${String(m).padStart(2, '0')}${ampm}`;
}

const state = {
  court: null,
  dates: [],
  selectedDate: null,
  days: null, // { 'YYYY-MM-DD': ['HH:MM', ...] } for the whole ~22-day window, fetched once
  loading: false,
  error: null,
};

function syncURL() {
  const params = new URLSearchParams();
  if (state.court) params.set('facilityId', state.court.ID);
  if (state.selectedDate) params.set('date', state.selectedDate);
  history.replaceState(null, '', location.pathname + '?' + params.toString());
}

async function loadCourt(facilityId) {
  const res = await fetch('/api/courts');
  if (!res.ok) throw new Error(`Server responded ${res.status}`);
  const json = await res.json();
  if (json.status !== 200) throw new Error('Upstream API error');
  const court = Object.values(json.data).find((c) => c.ID === facilityId);
  if (!court) throw new Error('Court not found — it may have moved or been removed from the schedule.');
  return court;
}

// Fetches the whole ~22-day window in one call — `date` is the start of the
// range (the earliest date in state.dates), not a single day to check.
async function loadDays(facilityId, rangeStartDate, facilityType) {
  const url = `/api/verify?facilityId=${encodeURIComponent(facilityId)}&date=${encodeURIComponent(rangeStartDate)}&facilityType=${encodeURIComponent(facilityType)}`;
  const res = await fetch(url);
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.error) {
    throw new Error((json && json.error) || `Server responded ${res.status}`);
  }
  return json.days || {};
}

function renderCourtInfo() {
  const c = state.court;
  const pillClass = c.FacilityType.toLowerCase();
  const shortName = c.RecordName.replace(c.ParkName + ' - ' + c.FacilityType + ' - ', '');
  document.getElementById('court-info').innerHTML =
    `<span class="type-pill ${pillClass}">${c.FacilityType}</span><h2>${c.ParkName} — ${shortName}</h2>`;
}

function renderDayTabs() {
  const el = document.getElementById('day-tabs');
  el.innerHTML = '';
  const today = todayStr();
  state.dates.forEach((dateStr) => {
    const d = new Date(dateStr + 'T00:00:00');
    const tab = document.createElement('div');
    tab.className =
      'day-tab' + (dateStr === state.selectedDate ? ' active' : '') + (dateStr === today ? ' today' : '');
    tab.innerHTML = `<span class="dow">${d.toLocaleDateString(undefined, { weekday: 'short' })}</span><span class="num">${d.getDate()}</span>`;
    tab.addEventListener('click', () => {
      if (state.selectedDate === dateStr) return;
      state.selectedDate = dateStr;
      renderDayTabs();
      syncURL();
      renderSlots(); // already fetched for the whole range — just re-render
    });
    el.appendChild(tab);
  });
}

function renderSlots() {
  const statusEl = document.getElementById('verify-status');
  const wrap = document.getElementById('slots-wrap');

  if (state.loading) {
    statusEl.hidden = false;
    statusEl.className = 'status';
    statusEl.textContent = 'Checking live availability for the next few weeks…';
    wrap.hidden = true;
    return;
  }

  if (state.error) {
    statusEl.hidden = false;
    statusEl.className = 'status error';
    statusEl.innerHTML =
      `Couldn't reach the live booking system — try the ` +
      `<a href="${bookingUrl(state.court.ID)}" target="_blank" rel="noopener">official booking page</a> instead.` +
      `<div class="error-detail">${state.error}</div>`;
    wrap.hidden = true;
    return;
  }

  statusEl.hidden = true;
  wrap.hidden = false;
  wrap.innerHTML = '';

  const slots = (state.days && state.days[state.selectedDate]) || [];
  if (slots.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No bookable start times found for this date.';
    wrap.appendChild(empty);
    return;
  }

  const label = document.createElement('div');
  label.className = 'slots-label';
  label.textContent = `${slots.length} bookable start time${slots.length === 1 ? '' : 's'} confirmed live:`;
  wrap.appendChild(label);

  const grid = document.createElement('div');
  grid.className = 'slot-grid';
  slots.forEach((hhmm) => {
    const chip = document.createElement('span');
    chip.className = 'chip slot-chip';
    chip.textContent = hhmmToLabel(hhmm);
    grid.appendChild(chip);
  });
  wrap.appendChild(grid);
}

// Fetches the whole ~22-day window once. Date-tab clicks after this just
// re-render from state.days (see renderDayTabs) — no new network call.
async function fetchAndRenderDays() {
  state.loading = true;
  state.error = null;
  renderSlots();
  try {
    state.days = await loadDays(state.court.ID, state.dates[0], state.court.FacilityType);
  } catch (err) {
    state.error = err.message;
    state.days = null;
  } finally {
    state.loading = false;
    renderSlots();
  }
}

async function init() {
  const params = new URLSearchParams(location.search);
  const facilityId = params.get('facilityId');
  const dateParam = params.get('date');
  const pageStatus = document.getElementById('page-status');

  if (!facilityId) {
    pageStatus.textContent =
      'Missing facilityId in the URL. Go back to the main app and click "Verify live availability" on a court.';
    pageStatus.classList.add('error');
    return;
  }

  try {
    state.court = await loadCourt(facilityId);
  } catch (err) {
    pageStatus.textContent = `Couldn't load court info: ${err.message}`;
    pageStatus.classList.add('error');
    return;
  }

  state.dates = Object.keys(state.court.Dates).sort();
  state.selectedDate =
    dateParam && state.dates.includes(dateParam)
      ? dateParam
      : state.dates.includes(todayStr())
        ? todayStr()
        : state.dates[0];

  pageStatus.hidden = true;
  const verifyApp = document.getElementById('verify-app');
  verifyApp.hidden = false;
  verifyApp.classList.add('fade-in');

  renderCourtInfo();
  renderDayTabs();
  syncURL();

  document.getElementById('official-book-link').href = bookingUrl(state.court.ID);

  await fetchAndRenderDays();
}

init();
