// Sign in / create account.
import { api, friendlyError } from '../api.js';
import { setState } from '../store.js';
import { navigate } from '../router.js';
import { $, esc, logo } from '../ui.js';
import { BRAND } from '../config.js';
import { heroContours } from '../plate.js';

export function render() {
  const view = document.getElementById('view');
  let mode = 'login'; // 'login' | 'register'
  let busy = false;
  let error = '';
  let draft = { name: '', email: '' };

  const draw = () => {
    const reg = mode === 'register';
    view.innerHTML = `
      <div class="auth-split">
        <section class="auth-hero">
          ${heroContours()}
          <a class="brand" href="#/login"><span class="brand-mark">${logo()}</span>${esc(BRAND.name)}</a>
          <div class="copy">
            <h2>Know which corner of the field is thirsty.</h2>
            <p class="lede">Soil sensors, a live 3D map and irrigation advice for every zone of your farm.</p>
          </div>
          <div class="auth-ramp"><span>Dry</span><i></i><span>Wet</span></div>
        </section>
        <section class="auth-panel">
          <div class="auth-card">
            <a class="brand auth-mobile-brand" href="#/login"><span class="brand-mark">${logo()}</span>${esc(BRAND.name)}</a>
            <div>
              <h1>${reg ? 'Create your account' : 'Welcome back'}</h1>
              <p class="sub">${reg ? 'Set up your first farm in a few minutes.' : 'Sign in to see your farms, sensors and alerts.'}</p>
            </div>

            <div class="seg" role="tablist">
              <button type="button" data-mode="login" class="${reg ? '' : 'active'}">Sign in</button>
              <button type="button" data-mode="register" class="${reg ? 'active' : ''}">Create account</button>
            </div>

            <form id="authForm" class="stack" novalidate>
              ${reg ? `<div class="field"><label for="a-name">Your name</label><input id="a-name" name="name" autocomplete="name" maxlength="60" value="${esc(draft.name)}"></div>` : ''}
              <div class="field"><label for="a-email">Email</label><input id="a-email" name="email" type="email" autocomplete="email" inputmode="email" value="${esc(draft.email)}"></div>
              <div class="field"><label for="a-pass">Password${reg ? ' <small>(at least 8 characters)</small>' : ''}</label><input id="a-pass" name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}"></div>
              ${error ? `<div class="form-error" role="alert">${esc(error)}</div>` : ''}
              <button class="btn block" type="submit" ${busy ? 'disabled' : ''}>${busy ? 'Please wait…' : reg ? 'Create account' : 'Sign in'}</button>
            </form>
          </div>
        </section>
      </div>`;

    view.querySelectorAll('[data-mode]').forEach((b) =>
      b.addEventListener('click', () => {
        keepDraft();
        mode = b.dataset.mode;
        error = '';
        draw();
      })
    );
    $('#authForm', view).addEventListener('submit', submit);
    (reg && !draft.name ? $('#a-name', view) : draft.email ? $('#a-pass', view) : $('#a-email', view)).focus();
  };

  const keepDraft = () => {
    const f = $('#authForm', view);
    if (!f) return;
    draft = { name: f.name ? f.name.value : draft.name, email: f.email.value };
  };

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const f = e.target;
    const body = { email: f.email.value.trim(), password: f.password.value };
    if (mode === 'register') body.name = f.name.value.trim();
    keepDraft();

    if (!body.email || !body.password) {
      error = 'Enter your email and password.';
      return draw();
    }

    busy = true;
    error = '';
    draw();
    try {
      const { user } = await api.post(mode === 'register' ? '/auth/register' : '/auth/login', body);
      setState({ user });
      navigate(mode === 'register' ? '/new-farm' : '/farms'); // a new account goes straight to the setup wizard
    } catch (err) {
      busy = false;
      error = friendlyError(err);
      draw();
    }
  }

  draw();
}
