const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fakeResponse, withFetchMock: withFetchMockShared } = require('./helpers/mock-fetch');

const FUNCTION_PATH = path.join(__dirname, '..', 'netlify', 'functions', 'verify.js');
const REAL_BOOTSTRAP_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'verify-bootstrap.html'), 'utf8');
const REAL_AVAILABILITY_JSON = require('./fixtures/verify-availability-response.json');

// The fixtures above are live-data snapshots re-captured by
// scripts/capture-fixtures.js, so their exact token/slot values change every
// time they're refreshed. Rather than hardcode today's snapshot values (which
// would just go stale on the next capture), derive expectations straight
// from the fixture files using a small independent reference implementation
// — still a real check against real data, just not brittle to re-capturing.
const EXPECTED_TOKEN = REAL_BOOTSTRAP_HTML.match(
  /__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/
)[1];

function referenceDotNetDateToISO(raw) {
  const m = /\/Date\((\d+)\)\//.exec(raw || '');
  const d = new Date(Number(m[1]));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function expectedDaysFromFixture() {
  const days = {};
  REAL_AVAILABILITY_JSON.availabilities.forEach((day) => {
    const dateStr = referenceDotNetDateToISO(day.Date);
    const slots = new Set();
    (day.BookingGroups || []).forEach((group) => {
      (group.AvailableSpots || []).forEach((spot) => {
        if (spot.IsDisabled) return;
        const hh = String(spot.Time.Hours).padStart(2, '0');
        const mm = String(spot.Time.Minutes).padStart(2, '0');
        slots.add(`${hh}:${mm}`);
      });
    });
    days[dateStr] = Array.from(slots).sort();
  });
  return days;
}

// Same facility the fixtures were captured for (Barnard Park - Pickleball -
// Court #1). The facilityId format only needs to satisfy verify.js's own
// regex; it doesn't need to match the fixture data for the validation tests.
const FACILITY_ID = 'cd7df715-f983-4a74-87cb-dfe2fd612eae';
const FACILITY_TYPE = 'Pickleball';
const RANGE_START_DATE = '2026-08-16';

// Real raw Set-Cookie header values, in the shape Node's
// Headers#getSetCookie() returns them (one string per cookie).
const REAL_SET_COOKIES = [
  'PMSessionId=ykx55021pjw2fmp201l43oto; domain=cityofvictoria.perfectmind.com; path=/; secure; HttpOnly; SameSite=None',
  'ClusterId=ga3-member; expires=Mon, 16-Aug-2027 22:25:41 GMT; path=/; secure; SameSite=None',
  'perfectmindmobilefeature=0; path=/; secure; SameSite=None',
];

function withFetchMock(responses, fn) {
  return withFetchMockShared(FUNCTION_PATH, responses, fn);
}

// Builds a valid event by default; pass e.g. `{ facilityId: undefined }` to
// explicitly omit a param (as opposed to not mentioning the key at all,
// which keeps the default) for the validation tests below.
function event(overrides = {}) {
  const params = { facilityId: FACILITY_ID, date: RANGE_START_DATE, facilityType: FACILITY_TYPE };
  for (const key of Object.keys(overrides)) {
    if (overrides[key] === undefined) delete params[key];
    else params[key] = overrides[key];
  }
  return { queryStringParameters: params };
}

function realBootstrapResponse() {
  return fakeResponse({ status: 200, textBody: REAL_BOOTSTRAP_HTML, setCookies: REAL_SET_COOKIES });
}

function realAvailabilityResponse() {
  return fakeResponse({ status: 200, jsonBody: REAL_AVAILABILITY_JSON });
}

// --- input validation (no fetch involved) ---------------------------------

test('verify.js rejects a missing facilityId', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ facilityId: undefined }));
    assert.equal(result.statusCode, 400);
    assert.match(JSON.parse(result.body).error, /facilityId/);
  });
});

test('verify.js rejects a malformed facilityId', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ facilityId: 'not-a-uuid' }));
    assert.equal(result.statusCode, 400);
  });
});

test('verify.js rejects a missing date', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ date: undefined }));
    assert.equal(result.statusCode, 400);
    assert.match(JSON.parse(result.body).error, /date/);
  });
});

test('verify.js rejects a malformed date', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ date: '08-16-2026' }));
    assert.equal(result.statusCode, 400);
  });
});

test('verify.js rejects a missing facilityType', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ facilityType: undefined }));
    assert.equal(result.statusCode, 400);
    assert.match(JSON.parse(result.body).error, /facilityType/);
  });
});

test('verify.js rejects an unsupported facilityType', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ facilityType: 'Basketball' }));
    assert.equal(result.statusCode, 400);
  });
});

// --- success path, using real captured upstream data ----------------------

test('verify.js returns real bookable start times per date on success', async () => {
  await withFetchMock([realBootstrapResponse(), realAvailabilityResponse()], async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 200);
    const { days } = JSON.parse(result.body);

    assert.deepEqual(days, expectedDaysFromFixture());
  });
});

test('verify.js bootstraps then queries availability with the parsed real token and cookies', async () => {
  await withFetchMock([realBootstrapResponse(), realAvailabilityResponse()], async ({ handler }, mock) => {
    await handler(event());

    assert.equal(mock.calls.length, 2);
    const [bootstrapCall, availabilityCall] = mock.calls;

    assert.match(bootstrapCall.url, /\/Facility\?facilityId=cd7df715-f983-4a74-87cb-dfe2fd612eae&widgetId=/);

    assert.match(availabilityCall.url, /\/FacilityAvailability$/);
    assert.equal(availabilityCall.init.method, 'POST');
    // The real Set-Cookie values must be folded into a single Cookie header.
    assert.equal(
      availabilityCall.init.headers.Cookie,
      'PMSessionId=ykx55021pjw2fmp201l43oto; ClusterId=ga3-member; perfectmindmobilefeature=0'
    );

    const body = new URLSearchParams(availabilityCall.init.body);
    assert.equal(body.get('__RequestVerificationToken'), EXPECTED_TOKEN);
    assert.equal(body.get('facilityId'), FACILITY_ID);
    assert.equal(body.get('date'), `${RANGE_START_DATE}T00:00:00.000Z`);
    assert.equal(body.get('daysCount'), '22');
    assert.equal(body.get('serviceId'), '93119ed5-9c0c-4aaa-b403-fd0fa96a8d05');
  });
});

test('verify.js caches a result and does not re-bootstrap within the TTL', async () => {
  await withFetchMock([realBootstrapResponse(), realAvailabilityResponse()], async ({ handler }, mock) => {
    const first = await handler(event());
    const second = await handler(event());
    assert.equal(mock.calls.length, 2, 'second call should be served from cache, not re-fetched');
    assert.equal(second.body, first.body);
  });
});

test('verify.js treats a different facilityId as a separate cache entry', async () => {
  await withFetchMock(
    [realBootstrapResponse(), realAvailabilityResponse(), realBootstrapResponse(), realAvailabilityResponse()],
    async ({ handler }, mock) => {
      await handler(event({ facilityId: 'cd7df715-f983-4a74-87cb-dfe2fd612eae' }));
      await handler(event({ facilityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }));
      assert.equal(mock.calls.length, 4);
    }
  );
});

// --- upstream failure paths -------------------------------------------------

test('verify.js returns 502 when the bootstrap GET fails', async () => {
  await withFetchMock([fakeResponse({ status: 503, ok: false, textBody: 'nope' })], async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 502);
    const body = JSON.parse(result.body);
    assert.equal(body.error, 'Failed to reach the live booking system');
    assert.match(body.detail, /Bootstrap GET returned status 503/);
  });
});

test('verify.js returns 502 when the bootstrap page has no anti-forgery token', async () => {
  await withFetchMock(
    [fakeResponse({ status: 200, textBody: '<html><body>no form here</body></html>', setCookies: REAL_SET_COOKIES })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /Anti-forgery form token not found/);
    }
  );
});

test('verify.js returns 502 when the bootstrap response sets no cookies', async () => {
  await withFetchMock(
    [fakeResponse({ status: 200, textBody: REAL_BOOTSTRAP_HTML, setCookies: [] })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /Bootstrap response set no cookies/);
    }
  );
});

test('verify.js returns 502 when the runtime fetch has no getSetCookie support', async () => {
  const bootstrapResponse = realBootstrapResponse();
  bootstrapResponse.headers = {}; // simulates a fetch implementation without Headers#getSetCookie
  await withFetchMock([bootstrapResponse], async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 502);
    assert.match(JSON.parse(result.body).detail, /getSetCookie\(\) is unavailable/);
  });
});

test('verify.js returns 502 when the FacilityAvailability POST fails', async () => {
  await withFetchMock(
    [realBootstrapResponse(), fakeResponse({ status: 500, ok: false, textBody: 'boom' })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /FacilityAvailability POST returned status 500/);
    }
  );
});

test('verify.js returns 502 when the FacilityAvailability response has an unexpected shape', async () => {
  await withFetchMock(
    [realBootstrapResponse(), fakeResponse({ status: 200, jsonBody: { somethingElse: true } })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /Unexpected FacilityAvailability response shape/);
    }
  );
});

// --- slot extraction edge case (disabled spots) ----------------------------
// The real captured fixture happens to contain zero IsDisabled spots, so this
// exercises that documented filtering rule with a small hand-built response
// shaped exactly like a real day entry, rather than claiming it's real data.

test('verify.js excludes disabled spots and dedupes/sorts the remaining times', async () => {
  const syntheticAvailability = {
    availabilities: [
      {
        Date: '/Date(1786838400000)/', // 2026-08-16T00:00:00Z
        BookingGroups: [
          {
            Name: 'Morning',
            AvailableSpots: [
              { Time: { Hours: 9, Minutes: 0 }, IsDisabled: false },
              { Time: { Hours: 8, Minutes: 30 }, IsDisabled: true },
              { Time: { Hours: 9, Minutes: 0 }, IsDisabled: false }, // duplicate start time
            ],
          },
          {
            Name: 'Afternoon',
            AvailableSpots: [{ Time: { Hours: 13, Minutes: 0 }, IsDisabled: false }],
          },
        ],
      },
    ],
  };

  await withFetchMock(
    [realBootstrapResponse(), fakeResponse({ status: 200, jsonBody: syntheticAvailability })],
    async ({ handler }) => {
      const result = await handler(event());
      const { days } = JSON.parse(result.body);
      assert.deepEqual(days['2026-08-16'], ['09:00', '13:00']);
    }
  );
});
