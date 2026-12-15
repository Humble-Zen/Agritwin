// UI helpers: escaping, toasts, modals, formatting.
import { ic } from './icons.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

// ---------------------------------------------------------------- toasts
export function toast(message, type = 'info', ms = 4000) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, ms);
}

// ---------------------------------------------------------------- modals
/**
 * modal({ title, body, actions, wide }) -> Promise<{ action, data }>
 * `body` is trusted HTML (escape user content with esc()). Inputs with a `name`
 * are collected into `data` (checkboxes -> boolean).
 */
export function modal({ title, body = '', actions = [{ label: 'Close', value: 'close', kind: 'ghost' }], wide = false, onOpen }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" data-close aria-label="Close">${ic('x', 18)}</button></div>
        <div class="modal-body">${body}</div>
        <div class="modal-actions">
          ${actions.map((a) => `<button class="btn ${a.kind || 'primary'}" data-action="${esc(a.value)}">${esc(a.label)}</button>`).join('')}
        </div>
      </div>`;

    const collect = () => {
      const data = {};
      $$('input[name],select[name],textarea[name]', wrap).forEach((el) => {
        data[el.name] = el.type === 'checkbox' ? el.checked : el.value;
      });
      return data;
    };

    const onKey = (e) => {
      if (e.key === 'Escape') done('close');
    };
    const done = (action) => {
      const data = collect();
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      resolve({ action, data });
    };

    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.closest('[data-close]')) return done('close');
      const btn = e.target.closest('[data-action]');
      if (btn) done(btn.dataset.action);
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    const first = $('input,select,textarea', wrap);
    if (first) first.focus();
    if (onOpen) onOpen(wrap);
  });
}

export async function confirmDialog(title, message, confirmLabel = 'Confirm', danger = false) {
  const r = await modal({
    title,
    body: `<p>${esc(message)}</p>`,
    actions: [
      { label: 'Cancel', value: 'cancel', kind: 'ghost' },
      { label: confirmLabel, value: 'ok', kind: danger ? 'danger' : 'primary' },
    ],
  });
  return r.action === 'ok';
}

// ---------------------------------------------------------------- formatting
export function fmtArea(m2) {
  if (!Number.isFinite(m2)) return '–';
  const ha = m2 / 10000;
  const acres = m2 / 4046.856;
  return ha >= 1 ? `${ha.toFixed(2)} ha (${acres.toFixed(1)} ac)` : `${m2.toFixed(0)} m² (${ha.toFixed(3)} ha)`;
}

export function timeAgo(ts) {
  if (!ts) return '–';
  const ms = typeof ts === 'number' ? ts : ts.toMillis ? ts.toMillis() : new Date(ts).getTime();
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function fmtDate(ts) {
  if (!ts) return '–';
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export const spinner = (msg = 'Loading…') => `<div class="center-msg"><div class="spinner"></div><p>${esc(msg)}</p></div>`;

export function downloadFile(name, text, type = 'text/csv') {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export const debounce = (fn, ms = 250) => {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
};

export const logo = (size = 24) =>
  `<svg viewBox="0 0 40 40" width="${size}" height="${size}" fill="none" aria-hidden="true"><path d="M5 24 13 8l17 4 6 15-16 6z" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/><path d="M13 23l5-8 10 3 2 7-11 3z" fill="#2fb36d"/><path d="M13 23l5-8 6 2-3 9z" fill="#e0a526"/><path d="M28 18l2 7-11 3 2-5z" fill="#1c8fd6"/></svg>`;
