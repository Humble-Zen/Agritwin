// Talks to the AgriTwin server (cookie session, JSON).
//
//   api.get('/farms')   api.post('/farms', body)   api.patch(...)   api.del(...)
//   watch(load, onData) polls `load()` and calls onData whenever the result changes (live updates)
//
// Every successful write triggers an immediate refresh of all active watchers, so the UI reacts at once.

const BASE = '/api';

// Called when the server says the session is gone (expired, signed out elsewhere, password changed).
let onUnauthorized = null;
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

async function request(method, path, body) {
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('Cannot reach the server. Is it running?');
    err.code = 'network';
    throw err;
  }

  let data = null;
  try {
    data = await res.json();
  } catch { /* empty body */ }

  if (!res.ok) {
    const e = (data && data.error) || {};
    const err = new Error(typeof e === 'string' ? e : e.message || `Request failed (${res.status})`);
    err.code = e.code || String(res.status);
    err.status = res.status;
    // a 401 from a sign-in attempt just means "wrong password"; anywhere else it means the session ended
    if (res.status === 401 && !path.startsWith('/auth/login') && onUnauthorized) onUnauthorized();
    throw err;
  }

  if (method !== 'GET') refreshNow();
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body = {}) => request('POST', path, body),
  patch: (path, body = {}) => request('PATCH', path, body),
  del: (path) => request('DELETE', path),
};

export function friendlyError(err) {
  if (err && err.code === 'network') return err.message;
  return (err && err.message) || 'Something went wrong.';
}

// ---------------------------------------------------------------------------
// Polling watchers
// ---------------------------------------------------------------------------
const watchers = new Set();

/**
 * watch(load, onData, { every, onError }) -> unsubscribe
 * Calls `load()` now and then every `every` ms; `onData` only fires when the result differs from the last one.
 */
export function watch(load, onData, { every = 4000, onError } = {}) {
  let stopped = false;
  let busy = false;
  let again = false;
  let last;

  const run = async () => {
    if (stopped) return;
    if (busy) {
      again = true; // a write happened mid-request: fetch once more when this one ends
      return;
    }
    busy = true;
    try {
      const data = await load();
      if (!stopped) {
        const sig = JSON.stringify(data);
        if (sig !== last) {
          last = sig;
          onData(data);
        }
      }
    } catch (err) {
      if (!stopped && onError) onError(err);
    } finally {
      busy = false;
      if (again && !stopped) {
        again = false;
        run();
      }
    }
  };

  const w = { run };
  watchers.add(w);
  // Background tabs stop polling (saves battery, bandwidth and serverless invocations) and catch up on return.
  const tick = () => { if (!document.hidden) run(); };
  const timer = setInterval(tick, every);
  const onVisible = () => { if (!document.hidden) run(); };
  document.addEventListener('visibilitychange', onVisible);
  run();

  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
    watchers.delete(w);
  };
}

/** Re-poll every active watcher right now (used after writes). */
export function refreshNow() {
  watchers.forEach((w) => w.run());
}
