const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fakeResponse, withFetchMock: withFetchMockShared } = require('./helpers/mock-fetch');

const FUNCTION_PATH = path.join(__dirname, '..', 'netlify', 'functions', 'courts.js');
const REAL_COURTS_JSON = fs.readFileSync(path.join(__dirname, 'fixtures', 'courts-response.json'), 'utf8');

// Bound to this module's path so call sites don't have to repeat it. Also
// requires a fresh copy of courts.js per test so its module-level `cache`
// variable starts empty every time.
function withFetchMock(responses, fn) {
  return withFetchMockShared(FUNCTION_PATH, responses, fn);
}

test('courts.js passes through the real upstream body verbatim on success', async () => {
  await withFetchMock([fakeResponse({ status: 200, textBody: REAL_COURTS_JSON })], async ({ handler }) => {
    const result = await handler();
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(result.body, REAL_COURTS_JSON);

    // Sanity check it really is the real fixture shape, not just any string.
    const parsed = JSON.parse(result.body);
    assert.equal(parsed.status, 200);
    assert.ok(Object.keys(parsed.data).length > 0);
  });
});

test('courts.js requests the expected upstream URL with the expected headers', async () => {
  await withFetchMock([fakeResponse({ status: 200, textBody: REAL_COURTS_JSON })], async ({ handler }, mock) => {
    await handler();
    assert.equal(mock.calls.length, 1);
    const [{ url, init }] = mock.calls;
    assert.match(url, /^https:\/\/www\.victoria\.ca\/perfectmind\/api\/courts\?/);
    assert.match(url, /locations%5B%5D=banfield_park/);
    assert.match(url, /types%5B%5D=pickleball/);
    assert.equal(init.headers.Accept, 'application/json');
    assert.equal(init.headers['User-Agent'], 'pickleballz-app');
  });
});

test('courts.js caches the response and does not refetch within the TTL', async () => {
  await withFetchMock([fakeResponse({ status: 200, textBody: REAL_COURTS_JSON })], async ({ handler }, mock) => {
    const first = await handler();
    const second = await handler();
    assert.equal(mock.calls.length, 1, 'second call should be served from cache, not refetched');
    assert.equal(second.body, first.body);
  });
});

test('courts.js refetches once the cache TTL has expired', async (t) => {
  await withFetchMock(
    [
      fakeResponse({ status: 200, textBody: REAL_COURTS_JSON }),
      fakeResponse({ status: 200, textBody: REAL_COURTS_JSON }),
    ],
    async ({ handler }, mock) => {
      t.mock.timers.enable({ apis: ['Date'] });
      await handler();
      t.mock.timers.tick(61 * 1000); // CACHE_TTL_MS is 60s
      await handler();
      assert.equal(mock.calls.length, 2);
    }
  );
});

test('courts.js returns 502 with detail when the upstream request fails', async () => {
  await withFetchMock([fakeResponse({ status: 503, ok: false, textBody: 'nope' })], async ({ handler }) => {
    const result = await handler();
    assert.equal(result.statusCode, 502);
    const body = JSON.parse(result.body);
    assert.equal(body.error, 'Failed to fetch court data');
    assert.match(body.detail, /Upstream status 503/);
  });
});

test('courts.js recovers on the next call after a failed fetch (failure is not cached)', async () => {
  await withFetchMock(
    [fakeResponse({ status: 500, ok: false, textBody: 'fail' }), fakeResponse({ status: 200, textBody: REAL_COURTS_JSON })],
    async ({ handler }, mock) => {
      const failed = await handler();
      const succeeded = await handler();
      assert.equal(failed.statusCode, 502);
      assert.equal(succeeded.statusCode, 200);
      assert.equal(succeeded.body, REAL_COURTS_JSON);
      assert.equal(mock.calls.length, 2);
    }
  );
});
