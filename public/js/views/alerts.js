import { api, friendlyError } from '../api.js';
import { state, subscribe } from '../store.js';
import { esc, toast, timeAgo } from '../ui.js';
import { ic } from '../icons.js';

const ICON = { moisture_low: 'drop', moisture_high: 'wave', heat: 'thermo', battery_low: 'battery', offline: 'signalOff' };
const TITLE = { moisture_low: 'Soil is dry', moisture_high: 'Soil very wet', heat: 'High temperature', battery_low: 'Low battery', offline: 'Sensor offline' };

export function render() {
  const view = document.getElementById('view');
  let filter = 'open';

  const draw = () => {
    const all = state.alerts;
    const list = filter === 'open' ? all.filter((a) => !a.resolved) : all;
    const farmName = (id) => state.farms.find((f) => f.id === id)?.name;

    view.innerHTML = `
      <div class="page" style="max-width:880px">
        <div class="page-head">
          <div><h1>Alerts</h1><p class="muted">Dry soil, heat, low batteries and silent sensors are checked automatically.</p></div>
          <div class="seg" id="filter">
            <button data-f="open" class="${filter === 'open' ? 'active' : ''}">Open</button>
            <button data-f="all" class="${filter === 'all' ? 'active' : ''}">All</button>
          </div>
        </div>
        ${list.length ? `<div class="alert-list">${list.map((a) => `
          <div class="alert-item sev-${esc(a.severity)} ${a.resolved ? 'resolved' : ''}">
            <div class="alert-ico ${esc(a.severity)}">${ic(ICON[a.type] || 'alert', 20)}</div>
            <div class="alert-body">
              <div class="row between wrap">
                <h3>${esc(TITLE[a.type] || a.type)}</h3>
                <span class="muted" style="font-size:0.84rem">${timeAgo(a.createdAt)}</span>
              </div>
              <p>${esc(a.message)}</p>
              <div class="row wrap alert-foot">
                <a class="badge info" href="#/farm/${esc(a.farmId)}">${esc(farmName(a.farmId) || a.farmName || 'Farm')}</a>
                <span class="badge ${esc(a.severity)}">${esc(a.severity)}</span>
                ${a.resolved ? '<span class="badge ok">resolved</span>' : a.acknowledged ? '<span class="badge">seen</span>' : ''}
                <span class="spacer"></span>
                ${!a.resolved && !a.acknowledged ? `<button class="btn small ghost" data-ack="${esc(a.id)}" data-farm="${esc(a.farmId)}">${ic('check', 16)} Mark seen</button>` : ''}
                ${a.resolved ? `<button class="icon-btn" title="Delete alert" aria-label="Delete alert" data-del="${esc(a.id)}" data-farm="${esc(a.farmId)}">${ic('trash', 18)}</button>` : ''}
              </div>
            </div>
          </div>`).join('')}</div>` : `
          <div class="card empty">
            <div class="art">${ic('check', 40)}</div>
            <h3>${filter === 'open' ? 'No open alerts' : 'No alerts yet'}</h3>
            <p class="muted">When a field gets too dry, too hot or a sensor goes quiet, it shows up here.</p>
          </div>`}
      </div>`;
  };

  draw();

  const onClick = async (e) => {
    const f = e.target.closest('[data-f]');
    if (f) { filter = f.dataset.f; return draw(); }
    const ack = e.target.closest('[data-ack]');
    const del = e.target.closest('[data-del]');
    try {
      if (ack) await api.patch(`/farms/${ack.dataset.farm}/alerts/${ack.dataset.ack}`, { acknowledged: true });
      if (del) await api.del(`/farms/${del.dataset.farm}/alerts/${del.dataset.del}`);
    } catch (err) {
      toast(friendlyError(err), 'error');
    }
  };

  view.addEventListener('click', onClick);
  const unsub = subscribe(draw);
  return () => {
    view.removeEventListener('click', onClick);
    unsub();
  };
}
