const test = require('node:test');
const assert = require('node:assert/strict');

const { fakeResponse } = require('../helpers/mock-fetch.js');

const {
  COOLDOWN_STORAGE_KEY,
  COOLDOWN_DURATION_MS,
  getCooldownRemainingMs,
  startCooldown,
  formatRemaining,
  CooldownError,
  apiFetch,
  retryAfterCooldown,
} = require('../../public/lib/rateLimit.js');

// Minimal Storage-like fake — just enough of the interface apiFetch touches.
function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    _data: data,
  };
}

test('getCooldownRemainingMs is 0 when nothing has been stored', () => {
  const storage = fakeStorage();
  assert.equal(getCooldownRemainingMs(storage, Date.now()), 0);
});

test('getCooldownRemainingMs is 0 once the stored timestamp is in the past', () => {
  const storage = fakeStorage();
  startCooldown(storage, 1000);
  assert.equal(getCooldownRemainingMs(storage, 1000 + COOLDOWN_DURATION_MS + 1), 0);
});

test('startCooldown records a timestamp COOLDOWN_DURATION_MS in the future', () => {
  const storage = fakeStorage();
  startCooldown(storage, 1000);
  assert.equal(storage.getItem(COOLDOWN_STORAGE_KEY), String(1000 + COOLDOWN_DURATION_MS));
  assert.equal(getCooldownRemainingMs(storage, 1000), COOLDOWN_DURATION_MS);
  assert.equal(getCooldownRemainingMs(storage, 1000 + 60000), COOLDOWN_DURATION_MS - 60000);
});

test('getCooldownRemainingMs tolerates garbage in storage', () => {
  const storage = fakeStorage({ [COOLDOWN_STORAGE_KEY]: 'not-a-number' });
  assert.equal(getCooldownRemainingMs(storage, Date.now()), 0);
});

test('getCooldownRemainingMs tolerates a storage that throws (e.g. private browsing)', () => {
  const storage = {
    getItem: () => {
      throw new Error('storage disabled');
    },
  };
  assert.equal(getCooldownRemainingMs(storage, Date.now()), 0);
});

test('formatRemaining renders minutes and seconds, and bare seconds under a minute', () => {
  assert.equal(formatRemaining(305000), '5m 05s');
  assert.equal(formatRemaining(60000), '1m 00s');
  assert.equal(formatRemaining(8000), '8s');
  assert.equal(formatRemaining(0), '1s'); // never claims "0s left" and done
});

test('apiFetch makes the request and returns the response on success', async () => {
  const storage = fakeStorage();
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    return fakeResponse({ status: 200, jsonBody: { ok: true } });
  };

  const res = await apiFetch('/api/courts', { method: 'GET' }, { storage, fetchFn, now: 1000 });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/courts');
  assert.equal(getCooldownRemainingMs(storage, 1000), 0);
});

test('apiFetch starts a cooldown and rejects on a 500 response', async () => {
  const storage = fakeStorage();
  const fetchFn = async () => fakeResponse({ status: 500 });

  await assert.rejects(
    apiFetch('/api/courts', {}, { storage, fetchFn, now: 1000 }),
    (err) => err instanceof CooldownError && err.remainingMs === COOLDOWN_DURATION_MS
  );
  assert.equal(getCooldownRemainingMs(storage, 1000), COOLDOWN_DURATION_MS);
});

test('apiFetch starts a cooldown and rejects on a 400 response', async () => {
  const storage = fakeStorage();
  const fetchFn = async () => fakeResponse({ status: 400 });

  await assert.rejects(apiFetch('/api/verify', {}, { storage, fetchFn, now: 1000 }), CooldownError);
  assert.equal(getCooldownRemainingMs(storage, 1000), COOLDOWN_DURATION_MS);
});

test('apiFetch does not touch fetch at all once a cooldown is active', async () => {
  const storage = fakeStorage();
  startCooldown(storage, 1000);

  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls++;
    return fakeResponse({ status: 200 });
  };

  await assert.rejects(apiFetch('/api/courts', {}, { storage, fetchFn, now: 1500 }), CooldownError);
  assert.equal(fetchCalls, 0);
});

test('apiFetch allows requests again once the cooldown has fully elapsed', async () => {
  const storage = fakeStorage();
  startCooldown(storage, 1000);

  const fetchFn = async () => fakeResponse({ status: 200 });
  const res = await apiFetch('/api/courts', {}, { storage, fetchFn, now: 1000 + COOLDOWN_DURATION_MS + 1 });
  assert.equal(res.status, 200);
});

test('a 2xx/3xx response never starts a cooldown', async () => {
  const storage = fakeStorage();
  const fetchFn = async () => fakeResponse({ status: 304 });
  await apiFetch('/api/courts', {}, { storage, fetchFn, now: 1000 });
  assert.equal(getCooldownRemainingMs(storage, 1000), 0);
});

test('retryAfterCooldown schedules retryFn after a CooldownError and reports true', () => {
  const originalSetTimeout = global.setTimeout;
  let scheduled = null;
  global.setTimeout = (fn, ms) => {
    scheduled = { fn, ms };
    return 0;
  };
  try {
    const retryFn = () => {};
    const err = new CooldownError('paused', 12345);
    const didSchedule = retryAfterCooldown(err, retryFn);
    assert.equal(didSchedule, true);
    assert.equal(scheduled.fn, retryFn);
    assert.equal(scheduled.ms, 12345 + 500);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('retryAfterCooldown is a no-op for a non-CooldownError', () => {
  let called = false;
  const didSchedule = retryAfterCooldown(new Error('boom'), () => {
    called = true;
  });
  assert.equal(didSchedule, false);
  assert.equal(called, false);
});
