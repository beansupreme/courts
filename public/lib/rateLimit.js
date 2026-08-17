// Circuit breaker shared by every /api/* call across app.js, browse.js, and
// verify.js. A 4xx/5xx response from our own Netlify functions almost always
// means the upstream City of Victoria API is unhappy (or, for /api/verify,
// bad input) — either way, retrying immediately just risks getting this
// app's IP rate-limited or blocked. apiFetch() stops ALL further /api/*
// requests as soon as one bad response comes back, and remembers the pause
// in localStorage (not just in-memory state) so a page reload — or opening
// a different page of this same app — doesn't just retry right away.
//
// Loaded as a plain <script> (see index.html/browse.html/verify.html), where
// these become globals; also require()-able from Node/tests via the
// module.exports guard at the bottom (see lib/time.js for the same pattern).

const COOLDOWN_STORAGE_KEY = 'pickleballz.apiCooldownUntil';
const COOLDOWN_DURATION_MS = 5 * 60 * 1000;

// localStorage access can throw (private browsing, storage disabled) — same
// concern as the existing pickleMode reads in app.js/browse.js. A broken
// circuit breaker shouldn't take the whole app down, so every access here is
// wrapped and just falls back to "no cooldown recorded".
function readCooldownUntil(storage) {
  try {
    const raw = storage.getItem(COOLDOWN_STORAGE_KEY);
    const until = raw ? Number(raw) : NaN;
    return Number.isFinite(until) ? until : 0;
  } catch (err) {
    return 0;
  }
}

function writeCooldownUntil(storage, until) {
  try {
    storage.setItem(COOLDOWN_STORAGE_KEY, String(until));
  } catch (err) {
    // Storage unavailable — the cooldown won't survive a reload, but the
    // in-memory rejection from this call's apiFetch still applies.
  }
}

// Milliseconds remaining in an active cooldown, or 0 if none is active.
function getCooldownRemainingMs(storage, now) {
  return Math.max(0, readCooldownUntil(storage) - now);
}

// Starts (or restarts) a fresh cooldown window running from `now`.
function startCooldown(storage, now) {
  writeCooldownUntil(storage, now + COOLDOWN_DURATION_MS);
}

// e.g. 305000 -> "5m 05s", 8000 -> "8s".
function formatRemaining(ms) {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

// Thrown by apiFetch — either a cooldown was already active (no network call
// was made at all) or this call's response just started one. `remainingMs`
// lets callers schedule an automatic retry once the cooldown ends.
class CooldownError extends Error {
  constructor(message, remainingMs) {
    super(message);
    this.name = 'CooldownError';
    this.remainingMs = remainingMs;
  }
}

// fetch() wrapper for every /api/* call in the app. Before making a request,
// refuses outright if a cooldown is already active — no network call at all.
// After a request, any 4xx/5xx response starts a fresh 5-minute cooldown and
// rejects. Callers keep their existing res.ok/status handling for the
// single failed call; this just adds the app-wide pause on top of it.
//
// `deps` lets tests inject fetchFn/storage/now; in the browser it defaults
// to the real fetch and localStorage.
async function apiFetch(url, options, deps = {}) {
  const storage = deps.storage || (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const fetchFn = deps.fetchFn || (typeof fetch !== 'undefined' ? fetch : undefined);
  const now = deps.now != null ? deps.now : Date.now();

  const remaining = getCooldownRemainingMs(storage, now);
  if (remaining > 0) {
    throw new CooldownError(`Paused after a server error — try again in ${formatRemaining(remaining)}.`, remaining);
  }

  const res = await fetchFn(url, options);
  if (res.status >= 400) {
    startCooldown(storage, now);
    throw new CooldownError(
      `The server returned an error (${res.status}) — pausing all requests for 5 minutes to avoid getting rate-limited.`,
      COOLDOWN_DURATION_MS
    );
  }
  return res;
}

// If `err` is a CooldownError, schedules `retryFn` to run once the cooldown
// ends — so a page left open during the pause recovers on its own instead
// of staying stuck until the user reloads. No-op (returns false) for any
// other error, since those aren't recoverable just by waiting.
function retryAfterCooldown(err, retryFn) {
  if (!(err instanceof CooldownError)) return false;
  setTimeout(retryFn, err.remainingMs + 500);
  return true;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    COOLDOWN_STORAGE_KEY,
    COOLDOWN_DURATION_MS,
    getCooldownRemainingMs,
    startCooldown,
    formatRemaining,
    CooldownError,
    apiFetch,
    retryAfterCooldown,
  };
}
