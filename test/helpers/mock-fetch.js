// Minimal global.fetch mock: install a queue of canned responses, each
// consumed in order as the code under test calls fetch(). Every function in
// netlify/functions/ only ever touches res.ok, res.status, res.text(),
// res.json(), and res.headers.getSetCookie() on a fetch Response, so the
// fake response objects here only need to implement that subset.

function fakeResponse({ status = 200, ok, textBody, jsonBody, setCookies = [] } = {}) {
  const body = jsonBody !== undefined ? JSON.stringify(jsonBody) : textBody ?? '';
  return {
    ok: ok !== undefined ? ok : status >= 200 && status < 300,
    status,
    async text() {
      return body;
    },
    async json() {
      return jsonBody !== undefined ? jsonBody : JSON.parse(body);
    },
    headers: { getSetCookie: () => setCookies },
  };
}

// `responses` is an array of fakeResponse(...) results (or thrown Errors),
// consumed in call order. Throws if fetch is called more times than there
// are queued responses, so tests fail loudly on unexpected extra calls.
function installFetchMock(responses) {
  const queue = [...responses];
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    if (queue.length === 0) {
      throw new Error(`mock fetch called more times than expected (call #${calls.length}, url=${url})`);
    }
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return {
    calls,
    restore() {
      global.fetch = original;
    },
  };
}

// Deletes a module (and its cached module-level state, like in-memory
// caches) from require's cache so the next require() gets a fresh instance.
function freshRequire(modulePath) {
  delete require.cache[require.resolve(modulePath)];
  return require(modulePath);
}

// Installs the mock, requires a fresh copy of `modulePath` (so its
// module-level state, e.g. an in-memory cache, starts empty), runs `fn`,
// and always restores the real fetch afterwards.
//
// The `await` before returning is load-bearing: without it, a `finally`
// block in an async function runs as soon as the try block's `return`
// *statement* executes — not once the returned promise settles — so a test
// that awaits fetch more than once would have the mock restored out from
// under it between calls, and the second call would silently hit the real
// network instead of the mock.
async function withFetchMock(modulePath, responses, fn) {
  const mock = installFetchMock(responses);
  try {
    const mod = freshRequire(modulePath);
    return await fn(mod, mock);
  } finally {
    mock.restore();
  }
}

module.exports = { fakeResponse, installFetchMock, freshRequire, withFetchMock };
