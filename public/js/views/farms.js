import { api } from '../api.js';
import { state, subscribe, openAlerts } from '../store.js';
import { esc, fmtArea, spinner } from '../ui.js';
import { ic } from '../icons.js';
import { cropOf } from '../twin/crops.js';
import { plateSvg } from '../plate.js';

// Latest average soil moisture per farm, fetched lazily for the plates (cached between redraws).
const readouts = new Map(); // farmId -> { at, moisture }

async function loadReadout(farmId) {
  const hit = readouts.get(farmId);
  if (hit && Date.now() - hit.at < 20000) return hit.moisture;
  try {
    const live = await api.get(`/farms/${encodeURIComponent(farmId)}/live`);
    const vals = Object.values(live.latest || {}).map((r) => r.moisture).filter(Number.isFinite);
    const moisture = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    readouts.set(farmId, { at: Date.now(), moisture });
    return moisture;
  } catch {
    return hit ? hit.moisture : null;
  }
}

/** Kept for compatibility: a small SVG preview of the field polygon. */
export const boundarySvg = (farm) => plateSvg(farm, { rings: 2 });

export function render() {
  const view = document.getElementById('view');
  let alive = true;

  const fillPlates = () => {
    state.farms.forEach(async (f) => {
      const moisture = await loadReadout(f.id);
      const el = view.querySelector(`[data-plate="${CSS.escape(f.id)}"]`);
      if (!alive || !el) return;
      el.innerHTML = plateSvg(f, { moisture }) + (Number.isFinite(moisture) ? `<div class="read"><b>${moisture.toFixed(1)}%</b> soil moisture</div>` : '<div class="read">Waiting for sensor data</div>');
    });
  };

  const draw = () => {
    if (!state.farmsLoaded) {
      view.innerHTML = `<div class="page">${spinner('Loading your farms…')}</div>`;
      return;
    }

    const alerts = openAlerts();
    const sensors = state.farms.reduce((n, f) => n + (f.deviceCount || 0), 0);

    const cards = state.farms
      .map((f) => {
        const c = cropOf(f.crop);
        const n = alerts.filter((a) => a.farmId === f.id).length;
        const cached = readouts.get(f.id);
        const m = cached ? cached.moisture : null;
        return `
          <a class="card farm-card" href="#/farm/${esc(f.id)}">
            <div class="plate">
              <div data-plate="${esc(f.id)}">${plateSvg(f, { moisture: m })}${Number.isFinite(m) ? `<div class="read"><b>${m.toFixed(1)}%</b> soil moisture</div>` : ''}</div>
              ${n ? `<span class="badge crit plate-badge">${n} open alert${n > 1 ? 's' : ''}</span>` : '<span class="badge ok plate-badge">All clear</span>'}
            </div>
            <div class="farm-body">
              <h3>${esc(f.name)}</h3>
              <p class="farm-meta">${esc(c.label)} · ${fmtArea(f.areaM2)} · ${f.deviceCount || 0} sensor${f.deviceCount === 1 ? '' : 's'}</p>
            </div>
          </a>`;
      })
      .join('');

    const summary = state.farms.length
      ? `${state.farms.length} farm${state.farms.length > 1 ? 's' : ''}, ${sensors} sensor${sensors === 1 ? '' : 's'}, ${alerts.length ? `${alerts.length} open alert${alerts.length > 1 ? 's' : ''}` : 'no open alerts'}.`
      : 'Build your first digital twin in about three minutes.';

    view.innerHTML = `
      <div class="page">
        <div class="page-head">
          <div>
            <h1>Your farms</h1>
            <p class="muted">${summary}</p>
          </div>
          <a class="btn" href="#/new-farm">${ic('plus')} Add a farm</a>
        </div>

        ${state.farms.length === 0 ? `
          <div class="card empty">
            <div class="art">${ic('sprout', 40)}</div>
            <h2>No farms yet</h2>
            <p class="muted">Name your farm, draw its boundary on the satellite map and place your sensors. Your twin appears right away.</p>
            <a class="btn" href="#/new-farm">Create your first farm</a>
          </div>` : `
          <div class="farm-grid">
            ${cards}
            <a class="card farm-card add" href="#/new-farm">${ic('plus', 30)}<b>Add another farm</b></a>
          </div>`}
      </div>`;
    fillPlates();
  };

  draw();
  const unsub = subscribe(draw);
  return () => { alive = false; unsub(); };
}
