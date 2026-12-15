// AgriTwin bootstrap: who is signed in? -> routes -> live farm/alert polling -> router.
import { BRAND } from './config.js';
import { state, setState, subscribe, openAlerts } from './store.js';
import { route, startRouter, currentPath, navigate } from './router.js';
import { api, watch, setUnauthorizedHandler, friendlyError } from './api.js';
import { esc, toast, logo, modal } from './ui.js';
import { ic } from './icons.js';

const root = document.getElementById('app');

boot().catch((err) => {
  console.error(err);
  root.innerHTML = `<div class="center-msg"><h2>Could not start the app</h2><p>${esc(err.message || err)}</p></div>`;
});

async function boot() {
  const [auth, farms, onboarding, farm, alerts] = await Promise.all([
    import('./views/auth.js'),
    import('./views/farms.js'),
    import('./views/onboarding.js'),
    import('./views/farm.js'),
    import('./views/alerts.js'),
  ]);

  root.innerHTML = '<div id="chrome"></div><div id="view"></div>';

  // ---- routes (unknown paths fall back to /farms, or /login when signed out)
  route('/login', auth.render, { guest: true });
  route('/farms', farms.render, { auth: true });
  route('/new-farm', onboarding.render, { auth: true });
  route('/farm/:farmId', farm.render, { auth: true });
  route('/alerts', alerts.render, { auth: true });

  // ---- is there a session already?
  try {
    const { user } = await api.get('/auth/me');
    setState({ user });
  } catch (e) {
    if (e.code === 'network') toast('Cannot reach the server. Is it running?', 'error', 8000);
  }
  setUnauthorizedHandler(() => endSession('Your session ended. Please sign in again.'));

  // ---- chrome + live data follow the session
  $chrome().addEventListener('click', (e) => {
    if (e.target.closest('[data-account]')) openAccount();
  });
  subscribe(renderChrome);
  subscribe(syncSession);
  window.addEventListener('hashchange', renderChrome);
  renderChrome();
  syncSession();

  startRouter();
}

const $chrome = () => document.getElementById('chrome');

// ---------------------------------------------------------------------------
// Live data: farms and alerts are polled while somebody is signed in
// (the dashboard polls its own farm separately).
// ---------------------------------------------------------------------------
let stops = [];
let offlineToast = false;

function syncSession() {
  if (state.user && !stops.length) {
    const onErr = (what) => (e) => {
      console.error(`[${what}]`, e);
      if (e.code === 'network' && !offlineToast) {
        offlineToast = true;
        toast('Cannot reach the server. Is it running?', 'error', 6000);
      }
    };
    stops = [
      watch(
        () => api.get('/farms'),
        (list) => {
          offlineToast = false;
          setState({ farms: list, farmsLoaded: true });
        },
        { every: 10000, onError: onErr('farms') }
      ),
      watch(() => api.get('/alerts'), (list) => setState({ alerts: list }), { every: 10000, onError: onErr('alerts') }),
    ];
  } else if (!state.user && stops.length) {
    stops.forEach((stop) => stop());
    stops = [];
  }
}

/** Clears everything that belongs to the signed-in person and shows the sign-in screen. */
function endSession(message) {
  if (!state.user) return;
  setState({ user: null, farms: [], farmsLoaded: false, alerts: [] });
  navigate('/login');
  if (message) toast(message, 'info', 5000);
}

function signOut() {
  endSession();
  api.post('/auth/logout').catch(() => {}); // the cookie is cleared by the server's reply
}

async function openAccount() {
  const u = state.user;
  if (!u) return;
  const r = await modal({
    title: 'Your account',
    body: `
      <p><b>${esc(u.name)}</b><br><span class="muted">${esc(u.email)}</span></p>
      <h4 class="sec">Change password</h4>
      <div class="stack">
        <div class="field"><label for="pw-current">Current password</label><input id="pw-current" name="current" type="password" autocomplete="current-password"></div>
        <div class="field"><label for="pw-next">New password <small>(at least 8 characters)</small></label><input id="pw-next" name="next" type="password" autocomplete="new-password"></div>
      </div>`,
    actions: [
      { label: 'Close', value: 'close', kind: 'ghost' },
      { label: 'Change password', value: 'password' },
      { label: 'Sign out', value: 'signout', kind: 'danger' },
    ],
  });
  if (r.action === 'signout') return signOut();
  if (r.action !== 'password') return;
  try {
    await api.post('/auth/password', { current: r.data.current, next: r.data.next });
    toast('Password changed. Other devices have been signed out.', 'success', 5000);
  } catch (e) {
    toast(friendlyError(e), 'error', 6000);
  }
}

// ---------------------------------------------------------------------------
function renderChrome() {
  const el = $chrome();
  const app = document.getElementById('app');
  if (!el) return;

  // Signed out: the sign-in screen brings its own branding and the shell has no navigation.
  app.classList.toggle('shell', !!state.user);
  if (!state.user) {
    el.innerHTML = '';
    return;
  }

  const path = currentPath();
  const n = openAlerts().length;
  const link = (href, label, icon, extra = '') =>
    `<a href="#${href}" class="rail-link ${path.startsWith(href) || (href === '/farms' && (path.startsWith('/farm/') || path === '/new-farm')) ? 'active' : ''}" ${path.startsWith(href) ? 'aria-current="page"' : ''}>${ic(icon, 22)}<span>${label}</span>${extra}</a>`;
  const initial = (state.user.name || state.user.email || '?').trim().charAt(0).toUpperCase();

  el.innerHTML = `
    <nav class="rail" aria-label="Main">
      <a class="brand brand-mark" href="#/farms" aria-label="${esc(BRAND.name)} home">${logo(28)}</a>
      ${link('/farms', 'Farms', 'farm')}
      ${link('/alerts', 'Alerts', 'bell', n ? `<span class="nav-badge" aria-label="${n} open alerts">${n}</span>` : '')}
      <span class="grow"></span>
      <button class="rail-link user-chip" data-account title="${esc(state.user.name)}: account and sign out"><span class="avatar">${esc(initial)}</span><span>Account</span></button>
    </nav>`;
}
