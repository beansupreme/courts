const PARKS = [
  'banfield_park', 'barnard_park', 'beacon_hill_park', 'central_park',
  'franklin_green', 'hollywood_park', 'oaklands_park', 'stadacona_park',
  'todd_park', 'topaz_park',
];
const TYPES = ['pickleball', 'tennis'];

const UPSTREAM_URL =
  'https://www.victoria.ca/perfectmind/api/courts?' +
  PARKS.map((p) => `locations%5B%5D=${p}`).join('&') +
  '&' +
  TYPES.map((t) => `types%5B%5D=${t}`).join('&');

let cache = { body: null, expires: 0 };
const CACHE_TTL_MS = 60 * 1000;

async function fetchCourts() {
  const res = await fetch(UPSTREAM_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'pickleballz-app' },
  });
  if (!res.ok) throw new Error(`Upstream status ${res.status}`);
  return res.text();
}

exports.handler = async () => {
  const now = Date.now();
  try {
    if (!cache.body || cache.expires < now) {
      cache.body = await fetchCourts();
      cache.expires = now + CACHE_TTL_MS;
    }
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: cache.body,
    };
  } catch (err) {
    return {
      statusCode: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: 'Failed to fetch court data', detail: String(err) }),
    };
  }
};
