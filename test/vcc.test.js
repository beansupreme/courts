const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fakeResponse, withFetchMock: withFetchMockShared } = require('./helpers/mock-fetch');

const FUNCTION_PATH = path.join(__dirname, '..', 'netlify', 'functions', 'vcc.js');
const REAL_BOOTSTRAP_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'vcc-bootstrap.html'), 'utf8');
const REAL_PAGE_1 = require('./fixtures/vcc-classes-page1.json');
const REAL_PAGE_2 = require('./fixtures/vcc-classes-page2.json');

// Like verify.test.js, expectations are derived from the fixtures rather
// than hardcoded, so re-capturing them doesn't break the tests.
const EXPECTED_TOKEN = REAL_BOOTSTRAP_HTML.match(/__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/)[1];

const RANGE_START_DATE = '2026-12-18';

const REAL_SET_COOKIES = [
  'PMSessionId=ykx55021pjw2fmp201l43oto; domain=cityofvictoria.perfectmind.com; path=/; secure; HttpOnly; SameSite=None',
  'ClusterId=ga3-member; expires=Mon, 16-Aug-2027 22:25:41 GMT; path=/; secure; SameSite=None',
];

const EMPTY_PAGE = { classes: [], classesMaxEndDateString: '', nextKey: '0001-01-01' };

function withFetchMock(responses, fn) {
  return withFetchMockShared(FUNCTION_PATH, responses, fn);
}

function event(params = { date: RANGE_START_DATE }) {
  return { queryStringParameters: params };
}

function bootstrapResponse() {
  return fakeResponse({ status: 200, textBody: REAL_BOOTSTRAP_HTML, setCookies: REAL_SET_COOKIES });
}

function pageResponse(json) {
  return fakeResponse({ status: 200, jsonBody: json });
}

// Two real pages, then two empty ones (the "nothing more" signal).
function realResponses() {
  return [
    bootstrapResponse(),
    pageResponse(REAL_PAGE_1),
    pageResponse(REAL_PAGE_2),
    pageResponse(EMPTY_PAGE),
    pageResponse(EMPTY_PAGE),
  ];
}

function referenceTo24h(s) {
  const [, h, m, ap] = /^(\d{1,2}):(\d{2}) ([AP])M$/.exec(s);
  return `${String((Number(h) % 12) + (ap === 'P' ? 12 : 0)).padStart(2, '0')}:${m}`;
}

// --- input validation -------------------------------------------------------

test('vcc.js rejects a missing date', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({}));
    assert.equal(result.statusCode, 400);
    assert.match(JSON.parse(result.body).error, /date/);
  });
});

test('vcc.js rejects a malformed date', async () => {
  await withFetchMock([], async ({ handler }) => {
    const result = await handler(event({ date: '12-18-2026' }));
    assert.equal(result.statusCode, 400);
  });
});

// --- success path, using real captured upstream data ------------------------

test('vcc.js groups every real session by court and date', async () => {
  await withFetchMock(realResponses(), async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 200);
    const { courts } = JSON.parse(result.body);

    [...REAL_PAGE_1.classes, ...REAL_PAGE_2.classes].forEach((cls) => {
      const name = cls.Facility.split(' - ').pop();
      const date = cls.OccurrenceDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      const start = referenceTo24h(cls.FormattedStartTime);
      const session = courts[name][date].find((s) => s.start === start);
      assert.ok(session, `missing ${name} ${date} ${start}`);
      assert.equal(session.end, referenceTo24h(cls.FormattedEndTime));
      assert.equal(session.status, cls.BookButtonText === 'Book' ? 'available' : 'unavailable');
      assert.equal(session.spots, cls.Spots);
    });
  });
});

test('vcc.js bootstraps, then pages through ClassesV2 by following nextKey as `after`', async () => {
  await withFetchMock(realResponses(), async ({ handler }, mock) => {
    await handler(event());
    const [bootstrapCall, p0, p1, p2] = mock.calls;

    assert.match(bootstrapCall.url, /\/BookMe4BookingPages\/Classes\?calendarId=/);

    [p0, p1, p2].forEach((call) => {
      assert.match(call.url, /\/BookMe4BookingPagesV2\/ClassesV2$/);
      assert.equal(call.init.method, 'POST');
      assert.equal(call.init.headers.Cookie, 'PMSessionId=ykx55021pjw2fmp201l43oto; ClusterId=ga3-member');
      assert.equal(new URLSearchParams(call.init.body).get('__RequestVerificationToken'), EXPECTED_TOKEN);
    });

    const b0 = new URLSearchParams(p0.init.body);
    assert.equal(b0.get('page'), '0');
    assert.equal(b0.get('dateString'), RANGE_START_DATE);
    assert.equal(b0.get('after'), null);

    // `page` must NOT advance while results keep coming: it's not a page
    // counter, and bumping it skips a whole chunk of days. `after` is the cursor.
    const b1 = new URLSearchParams(p1.init.body);
    assert.equal(b1.get('page'), '0');
    assert.equal(b1.get('after'), REAL_PAGE_1.nextKey);

    const b2 = new URLSearchParams(p2.init.body);
    assert.equal(b2.get('page'), '0');
    assert.equal(b2.get('after'), REAL_PAGE_2.nextKey);
  });
});

test('vcc.js jumps a gap like the booking page: on an empty page, bump `page` and retry the same `after`', async () => {
  // Real shape of the Jan 1 closure: the cursor lands on Dec 31, the next
  // request comes back empty, and only page+1 (same `after`) gets Jan 2 onward.
  await withFetchMock(
    [bootstrapResponse(), pageResponse(REAL_PAGE_1), pageResponse(EMPTY_PAGE), pageResponse(REAL_PAGE_2), pageResponse(EMPTY_PAGE), pageResponse(EMPTY_PAGE)],
    async ({ handler }, mock) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 200);
      const bodies = mock.calls.slice(1).map((c) => new URLSearchParams(c.init.body));
      assert.deepEqual(
        bodies.map((b) => [b.get('page'), b.get('after')]),
        [
          ['0', null],
          ['0', REAL_PAGE_1.nextKey], // empty: the gap
          ['1', REAL_PAGE_1.nextKey], // same cursor, next page: past the gap
          ['1', REAL_PAGE_2.nextKey], // empty
          ['2', REAL_PAGE_2.nextKey], // empty again: two in a row, stop
        ]
      );

      // Sessions from both sides of the gap made it into the result.
      const { courts } = JSON.parse(result.body);
      const dates = new Set(Object.values(courts).flatMap((d) => Object.keys(d)));
      const iso = (raw) => raw.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      assert.ok(dates.has(iso(REAL_PAGE_1.classes[0].OccurrenceDate)));
      assert.ok(dates.has(iso(REAL_PAGE_2.classes[0].OccurrenceDate)));
    }
  );
});

test('vcc.js stops paging once nextKey reaches the end of the 22-day window', async () => {
  const farPage = { ...REAL_PAGE_1, nextKey: '2027-01-09' }; // 2026-12-18 + 22 days
  await withFetchMock([bootstrapResponse(), pageResponse(farPage)], async ({ handler }, mock) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 200);
    assert.equal(mock.calls.length, 2);
  });
});

test('vcc.js never pages more than MAX_PAGES times, even if the cursor never ends', async () => {
  const { _internal } = require(FUNCTION_PATH);
  // A cursor that keeps pointing at the same early date would loop forever without the cap.
  const stuck = { ...REAL_PAGE_1, nextKey: '2026-12-19' };
  const responses = [bootstrapResponse()];
  for (let i = 0; i < _internal.MAX_PAGES; i++) responses.push(pageResponse(stuck));
  await withFetchMock(responses, async ({ handler }, mock) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 200);
    assert.equal(mock.calls.length, 1 + _internal.MAX_PAGES);
  });
});

test('vcc.js caches a result and does not re-fetch within the TTL', async () => {
  await withFetchMock(realResponses(), async ({ handler }, mock) => {
    const first = await handler(event());
    const second = await handler(event());
    assert.equal(mock.calls.length, 5);
    assert.equal(second.body, first.body);
  });
});

// --- upstream failure paths -------------------------------------------------

test('vcc.js returns 502 when the bootstrap GET fails', async () => {
  await withFetchMock([fakeResponse({ status: 503, ok: false, textBody: 'nope' })], async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 502);
    assert.match(JSON.parse(result.body).detail, /Bootstrap GET returned status 503/);
  });
});

test('vcc.js returns 502 when the bootstrap page has no anti-forgery token', async () => {
  await withFetchMock(
    [fakeResponse({ status: 200, textBody: '<html></html>', setCookies: REAL_SET_COOKIES })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /Anti-forgery form token not found/);
    }
  );
});

test('vcc.js returns 502 when a ClassesV2 POST fails', async () => {
  await withFetchMock(
    [bootstrapResponse(), fakeResponse({ status: 500, ok: false, textBody: 'boom' })],
    async ({ handler }) => {
      const result = await handler(event());
      assert.equal(result.statusCode, 502);
      assert.match(JSON.parse(result.body).detail, /ClassesV2 POST returned status 500/);
    }
  );
});

test('vcc.js returns 502 when ClassesV2 returns an unexpected shape', async () => {
  await withFetchMock([bootstrapResponse(), pageResponse({ nope: true })], async ({ handler }) => {
    const result = await handler(event());
    assert.equal(result.statusCode, 502);
    assert.match(JSON.parse(result.body).detail, /Unexpected ClassesV2 response shape/);
  });
});

// --- parsing helpers --------------------------------------------------------

test('vcc.js to24h handles noon, midnight, and malformed input', () => {
  const { _internal } = require(FUNCTION_PATH);
  assert.equal(_internal.to24h('12:00 PM'), '12:00');
  assert.equal(_internal.to24h('12:30 AM'), '00:30');
  assert.equal(_internal.to24h('01:00 PM'), '13:00');
  assert.equal(_internal.to24h('7:00 pm'), '19:00');
  assert.equal(_internal.to24h('nonsense'), null);
});

test('vcc.js groupSessions drops sessions outside the window and dedupes page overlaps', () => {
  const { _internal } = require(FUNCTION_PATH);
  const base = REAL_PAGE_1.classes[0];
  const before = { ...base, OccurrenceDate: '20261217' };
  const grouped = _internal.groupSessions([base, base, before], '2026-12-18', '2027-01-09');
  const name = base.Facility.split(' - ').pop();
  const date = base.OccurrenceDate.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  assert.equal(grouped[name][date].length, 1);
  assert.equal(grouped[name]['2026-12-17'], undefined);
});
