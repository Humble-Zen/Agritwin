// Minimal hash router with sign-in guards and view cleanup.
import { state } from './store.js';

const routes = [];
let cleanup = null;
let token = 0;

/**
 * route('/farm/:farmId', handler, { auth: true })   auth: needs a signed-in user;  guest: only for signed-out users
 * handler(params, query) may return a cleanup function.
 */
export function route(path, handler, opts = {}) {
  const keys = [];
  const re = new RegExp(
    '^' +
      path.replace(/:[^/]+/g, (m) => {
        keys.push(m.slice(1));
        return '([^/]+)';
      }) +
      '/?$'
  );
  routes.push({ re, keys, handler, opts });
}

export function navigate(path) {
  if (location.hash === '#' + path) resolve();
  else location.hash = '#' + path;
}

export const currentPath = () => (location.hash.slice(1) || '/').split('?')[0];

function parseQuery() {
  const q = (location.hash.split('?')[1] || '');
  return Object.fromEntries(new URLSearchParams(q));
}

export async function resolve() {
  const my = ++token;
  const path = currentPath();

  for (const r of routes) {
    const m = path.match(r.re);
    if (!m) continue;

    if (r.opts.auth && !state.user) return navigate('/login');
    if (r.opts.guest && state.user) return navigate('/farms');

    if (cleanup) {
      try { cleanup(); } catch (e) { console.error(e); }
      cleanup = null;
    }

    const params = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));

    const result = await r.handler(params, parseQuery());
    if (my !== token) {
      // another navigation happened while this view was loading
      if (typeof result === 'function') result();
      return;
    }
    cleanup = typeof result === 'function' ? result : null;
    window.scrollTo(0, 0);
    return;
  }

  navigate(state.user ? '/farms' : '/login');
}

export function startRouter() {
  window.addEventListener('hashchange', resolve);
  resolve();
}
