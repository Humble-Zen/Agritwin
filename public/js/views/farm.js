// The digital-twin dashboard for one farm.
import { MAPBOX_TOKEN, isMapboxConfigured, INGEST_URL } from '../config.js';
import { api, friendlyError, watch } from '../api.js';
import { navigate } from '../router.js';
import { $, $$, esc, toast, modal, confirmDialog, fmtArea, fmtDate, timeAgo, spinner, downloadFile, debounce } from '../ui.js';
import { CROPS, SOILS, IRRIGATION, cropOf } from '../twin/crops.js';
import { METRICS, metricStops, autoLayout, colorAt } from '../twin/analytics.js';
import { FarmTwin } from '../twin/twin.js';
import { Simulator } from '../twin/simulator.js';
import { MapTwinView } from '../twin/mapView.js';
import { ic } from '../icons.js';

// ---------------------------------------------------------------------------
// Shared helpers (also used by the onboarding wizard)
// ---------------------------------------------------------------------------
export function moduleHelpHtml(serial) {
  const KEY = '<KEY FROM YOUR MODULE>';
  const curl = `curl -X POST ${INGEST_URL} \\
  -H "Content-Type: application/json" \\
  -H "x-device-key: ${KEY}" \\
  -d '{"serial":"${serial}","moisture":31.2,"humidity":62,"temperature":28.4,"battery":3.9}'`;

  const esp = `// ESP32 (Arduino) - send a reading every 5 minutes
#include <WiFi.h>
#include <HTTPClient.h>

const char* URL = "${INGEST_URL}";
const char* SERIAL_NO = "${serial}";
const char* KEY = "${KEY}";   // flashed at the factory, never shown in the app

void sendReading(float moisture, float humidity, float temp, float battery) {
  HTTPClient http; http.begin(URL);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", KEY);
  String body = String("{\\"serial\\":\\"") + SERIAL_NO + "\\",\\"moisture\\":" + moisture +
    ",\\"humidity\\":" + humidity + ",\\"temperature\\":" + temp + ",\\"battery\\":" + battery + "}";
  int code = http.POST(body); http.end();
}`;

  return `
    <h4 class="sec">Send a reading with curl</h4>
    <pre class="code">${esc(curl)}</pre>
    <div class="row"><button class="btn small ghost" data-copy="${esc(curl)}">Copy curl</button></div>
    <h4 class="sec">ESP32 / Arduino example</h4>
    <pre class="code" style="max-height:220px">${esc(esp)}</pre>
    <div class="row"><button class="btn small ghost" data-copy="${esc(esp)}">Copy code</button></div>`;
}

/** Wires every [data-copy] button inside a modal / container. */
export function copyBtnHandler(wrap) {
  $$('[data-copy]', wrap).forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        toast('Copied to clipboard', 'success', 1800);
      } catch {
        toast('Copy failed - select the text and copy manually.', 'error');
      }
    })
  );
}

const statusLabel = { dry: 'Dry', optimal: 'Optimal', wet: 'Wet', unknown: 'No data' };

// ---------------------------------------------------------------------------
export async function render({ farmId }) {
  const view = document.getElementById('view');
  view.innerHTML = spinner('Opening your digital twin…');

  // ---- load farm
  let farm;
  try {
    farm = await api.get(`/farms/${encodeURIComponent(farmId)}`);
  } catch (e) {
    view.innerHTML = `<div class="page"><div class="card empty"><div class="art">${ic('farm', 40)}</div><h2>Farm not found</h2><p class="muted">It may have been deleted.</p><a class="btn" href="#/farms">Back to your farms</a></div></div>`;
    return;
  }

  const crop = cropOf(farm.crop);
  const twin = new FarmTwin(farm);

  let viewer = null;
  let engine = localStorage.getItem('agritwin.engine') || (isMapboxConfigured() ? 'mapbox' : 'three');
  if (engine === 'mapbox' && !isMapboxConfigured()) engine = 'three';
  let mountToken = 0;
  let tab = 'overview';
  let sim = null;
  let placing = false;
  let pendingPt = null; // [lng, lat] of the new sensor while it is being placed
  const tapWord = matchMedia('(pointer: coarse)').matches ? 'Tap' : 'Click';
  let openAlerts = [];
  let events = [];
  let history = { range: 24, series: [], loadedAt: 0 };
  let chart = null;
  let toolState = { surface: true, zones: true, sensors: true, labels: true, rotate: false, preset: 'data', hour: 14, exag: 1.4 };
  const unsubs = [];
  let alive = true;

  // =======================================================================
  // Skeleton
  // =======================================================================
  view.innerHTML = `
    <div class="twin-page">
      <div class="twin-head">
        <a class="icon-btn" href="#/farms" title="All farms" aria-label="Back to all farms">${ic('back', 20)}</a>
        <h1>${esc(farm.name)}</h1>
        <span class="meta">${esc(crop.label)} · ${fmtArea(farm.areaM2)}</span>
        <span id="livePill" class="live-pill off">Connecting…</span>
        <span class="spacer"></span>
        <div class="head-controls">
          <div class="seg" id="metricSeg">
            ${Object.entries(METRICS).map(([k, m]) => `<button data-metric="${k}">${esc(m.short)}</button>`).join('')}
          </div>
          <div class="seg" id="engineSeg">
            <button data-engine="mapbox" title="Satellite imagery on real terrain">Satellite</button>
            <button data-engine="three" title="Custom 3D scene with crops and day/night">3D scene</button>
          </div>
        </div>
      </div>
      <div class="twin-body">
        <section class="stage" id="stage">
          <div class="stage-canvas" id="stageCanvas"></div>
          <div class="stage-tools" id="stageTools"></div>
          <div class="place-bar" id="placeBar" role="status" hidden></div>
          <div class="legend" id="legend"></div>
        </section>
        <aside class="panel">
          <div class="tabs" id="tabs"></div>
          <div class="tab-body" id="tabBody"></div>
        </aside>
      </div>
    </div>`;

  const canvasWrap = $('#stageCanvas');
  const tabBody = $('#tabBody');

  // =======================================================================
  // 3D engines
  // =======================================================================
  async function mountEngine(name) {
    const my = ++mountToken;
    destroyViewer();
    engine = name;
    localStorage.setItem('agritwin.engine', name);
    setPlacing(false);
    $$('#engineSeg button').forEach((b) => b.classList.toggle('active', b.dataset.engine === name));

    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;inset:0';
    canvasWrap.innerHTML = '';
    canvasWrap.appendChild(host);

    try {
      if (name === 'mapbox') {
        if (!isMapboxConfigured()) throw new Error('Set MAPBOX_TOKEN in config.js to use the terrain view.');
        viewer = new MapTwinView(host, twin, {
          token: MAPBOX_TOKEN,
          onZoneClick: (id) => { viewer.focusZone(id); setTab('zones'); },
          onSensorClick: (id) => { viewer.focusSensor(id); setTab('sensors'); },
        });
        viewer.map.on('click', onMapClickPlace);
        viewer.exaggeration = toolState.exag;
        viewer.layers = { surface: toolState.surface, zones: toolState.zones, sensors: toolState.sensors, labels: toolState.labels };
        viewer.setRotate(toolState.rotate);
      } else {
        const mod = await import('../twin/threeView.js');
        if (my !== mountToken || !alive) return;
        viewer = new mod.ThreeTwinView(host, twin, {
          token: isMapboxConfigured() ? MAPBOX_TOKEN : null,
          onZoneClick: (id) => { viewer.focusZone(id); setTab('zones'); },
          onSensorClick: (id) => { viewer.focusSensor(id); setTab('sensors'); },
        });
        viewer.resize();
        viewer.setPreset(toolState.preset);
        viewer.setTimeOfDay(toolState.hour);
        viewer.setLabels(toolState.labels);
        viewer.setRotate(toolState.rotate);
      }
    } catch (err) {
      console.error(err);
      host.innerHTML = `<div class="stage-msg"><div><h3 style="color:#fff">3D view unavailable</h3><p>${esc(err.message || err)}</p></div></div>`;
      viewer = null;
    }
    renderTools();
  }

  function destroyViewer() {
    if (!viewer) return;
    try { viewer.destroy(); } catch (e) { console.warn(e); }
    viewer = null;
  }

  // ---- floating tools on the stage
  function renderTools() {
    const t = toolState;
    const b = (attrs, icon, label, on) => `<button class="tool-btn ${on ? 'on' : ''}" ${attrs}>${ic(icon, 17)}${label}</button>`;
    let html;

    if (engine === 'mapbox') {
      html = `
        <div class="tool-card">
          ${b('data-layer="surface"', 'layers', 'Surface', t.surface)}${b('data-layer="zones"', 'grid', 'Zones', t.zones)}
          ${b('data-layer="sensors"', 'pin', 'Sensors', t.sensors)}${b('data-layer="labels"', 'tag', 'Labels', t.labels)}
        </div>
        <div class="tool-card">
          ${b('data-act="rotate"', 'orbit', 'Orbit', t.rotate)}${b('data-act="reset"', 'target', 'Reset view', false)}
          <label for="exag">Terrain height <span id="exagVal">${t.exag.toFixed(1)}×</span></label>
          <input type="range" id="exag" min="0" max="3" step="0.1" value="${t.exag}">
        </div>`;
    } else {
      html = `
        <div class="tool-card">
          ${b('data-preset="data"', 'chart', 'Moisture data', t.preset === 'data')}${b('data-preset="crops"', 'sprout', 'Crops', t.preset === 'crops')}
        </div>
        <div class="tool-card">
          ${b('data-layer="labels"', 'tag', 'Labels', t.labels)}${b('data-act="rotate"', 'orbit', 'Orbit', t.rotate)}
          ${b('data-act="reset"', 'target', 'Reset view', false)}${b('data-act="snapshot"', 'camera', 'Save picture', false)}
          ${b('data-act="rain"', 'rain', 'Make it rain', false)}
          <label for="hour">Sun <span id="hrVal">${fmtHour(t.hour)}</span></label>
          <input type="range" id="hour" min="5" max="19" step="0.25" value="${t.hour}">
        </div>`;
    }
    $('#stageTools').innerHTML = html;
  }

  $('#stageTools').addEventListener('click', (e) => {
    const el = e.target.closest('button');
    if (!el || !viewer) return;
    const t = toolState;

    if (el.dataset.layer) {
      const k = el.dataset.layer;
      t[k] = !t[k];
      if (engine === 'mapbox') viewer.setLayers({ [k]: t[k] });
      else if (k === 'labels') viewer.setLabels(t.labels);
    } else if (el.dataset.preset) {
      t.preset = el.dataset.preset;
      viewer.setPreset(t.preset);
    } else if (el.dataset.act === 'rotate') {
      t.rotate = !t.rotate;
      viewer.setRotate(t.rotate);
    } else if (el.dataset.act === 'reset') {
      engine === 'mapbox' ? viewer.flyToField() : viewer.resetCamera();
    } else if (el.dataset.act === 'snapshot') {
      const a = document.createElement('a');
      a.href = viewer.snapshot();
      a.download = `${farm.name.replace(/[^\w-]+/g, '_')}-twin.png`;
      a.click();
    } else if (el.dataset.act === 'rain') {
      doRain();
    }
    renderTools();
  });
  $('#stageTools').addEventListener('input', (e) => {
    if (!viewer) return;
    if (e.target.id === 'exag') {
      toolState.exag = parseFloat(e.target.value);
      $('#exagVal').textContent = toolState.exag.toFixed(1) + '×';
      viewer.setExaggeration(toolState.exag);
    } else if (e.target.id === 'hour') {
      toolState.hour = parseFloat(e.target.value);
      $('#hrVal').textContent = fmtHour(toolState.hour);
      viewer.setTimeOfDay(toolState.hour);
    }
  });

  $('#engineSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.engine !== engine) mountEngine(b.dataset.engine);
  });
  $('#metricSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) twin.setMetric(b.dataset.metric);
  });

  // =======================================================================
  // Legend, live pill
  // =======================================================================
  function renderLegend() {
    const m = METRICS[twin.metric];
    const stops = metricStops(twin.metric)
      .map(([v, c]) => `${c} ${(((v - m.min) / (m.max - m.min)) * 100).toFixed(0)}%`)
      .join(', ');
    const avg = twin.sensorAverages[twin.metric];
    const has = Number.isFinite(avg);
    const pos = has ? Math.max(0, Math.min(100, ((avg - m.min) / (m.max - m.min)) * 100)) : 0;
    const dec = twin.metric === 'humidity' ? 0 : 1;
    $('#legend').innerHTML = `
      <div class="head"><b>${esc(m.label)}</b>${has ? `<span>Field average <span class="avg" style="color:#fff">${avg.toFixed(dec)}${esc(m.unit)}</span></span>` : `<span>${esc(m.unit)}</span>`}</div>
      <div class="track"><div class="bar" style="background:linear-gradient(90deg, ${stops})"></div>${has ? `<i class="mark" style="left:${pos.toFixed(1)}%"></i>` : ''}</div>
      <div class="ticks"><span>${m.min}</span><span>${Math.round((m.min + m.max) / 2)}</span><span>${m.max}</span></div>`;
    $$('#metricSeg button').forEach((b) => b.classList.toggle('active', b.dataset.metric === twin.metric));
  }

  function renderPill() {
    const pill = $('#livePill');
    const sensors = twin.sensors;
    const online = sensors.filter((s) => s.status === 'online').length;
    if (sim && sim.running) {
      pill.className = 'live-pill sim';
      pill.textContent = `Simulated · ${online}/${sensors.length} sensors`;
    } else if (online) {
      pill.className = 'live-pill';
      pill.textContent = `Live · ${online}/${sensors.length} sensors`;
    } else {
      pill.className = 'live-pill off';
      pill.textContent = sensors.length ? 'No recent data' : 'No sensors';
    }
  }

  // =======================================================================
  // Panel tabs
  // =======================================================================
  const TABS = [
    ['overview', 'Overview'],
    ['zones', 'Zones'],
    ['advice', 'Advice'],
    ['sensors', 'Sensors'],
    ['history', 'History'],
    ['settings', 'Settings'],
  ];

  function setTab(id) {
    tab = id;
    $('#tabs').innerHTML = TABS.map(([k, l]) => `<button data-tab="${k}" class="${k === tab ? 'active' : ''}">${l}${k === 'advice' && twin.recs.filter((r) => r.type === 'irrigate').length ? ' •' : ''}</button>`).join('');
    destroyChart();
    tabBody.innerHTML = tabHtml();
    afterTab();
  }

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) setTab(b.dataset.tab);
  });

  function tabHtml() {
    return { overview: tOverview, zones: tZones, advice: tAdvice, sensors: tSensors, history: tHistory, settings: tSettings }[tab]();
  }

  /** Re-render only the live region of the current tab (keeps inputs/selects intact). */
  function refreshLive() {
    const live = $('#live', tabBody);
    if (live && LIVE[tab]) live.innerHTML = LIVE[tab]();
    // tab marker for pending irrigation
    const adv = $('[data-tab="advice"]', $('#tabs'));
    if (adv) adv.textContent = 'Advice' + (twin.recs.some((r) => r.type === 'irrigate') ? ' •' : '');
  }

  const dash = (v, d = 1, unit = '') => (Number.isFinite(v) ? `${v.toFixed(d)}${unit}` : '–');

  // ---------------------------------------------------------------- Overview
  function tOverview() {
    const hasVirtual = twin.devices.some((d) => d.type === 'virtual');
    const simCard = hasVirtual
      ? `<div class="card stack" id="simCard">${simCardHtml()}</div>`
      : '';
    return `${simCard}<div id="live" class="stack" style="margin-top:${simCard ? '0.9rem' : '0'}">${LIVE.overview()}</div>`;
  }

  function simCardHtml() {
    const running = sim && sim.running;
    return `
      <div class="row between"><b>Virtual sensors</b><span class="badge ${running ? 'warn' : ''}">${running ? 'Simulating' : 'Paused'}</span></div>
      <p class="muted" style="font-size:0.88rem">Lifelike readings for your virtual sensors, generated while this page is open. Real devices are never simulated.</p>
      <div class="row wrap">
        <button class="btn small" data-act="sim-toggle">${running ? ic('pause', 16) + ' Pause' : ic('play', 16) + ' Start'}</button>
        <select data-act="sim-speed" aria-label="Simulation speed" style="height:34px;padding:0 0.5rem;border:1px solid var(--edge);border-radius:9px;background:#fff">
          <option value="1" ${sim?.speed === 1 ? 'selected' : ''}>Real time</option>
          <option value="15" ${sim?.speed === 15 ? 'selected' : ''}>Fast ×15</option>
          <option value="60" ${sim?.speed === 60 ? 'selected' : ''}>Time-lapse ×60</option>
        </select>
        <button class="btn small ghost" data-act="rain">${ic('rain', 16)} Make it rain</button>
      </div>`;
  }

  // ---------------------------------------------------------------- Live regions
  const LIVE = {
    overview() {
      const h = twin.health;
      const avg = twin.sensorAverages;
      const irrig = twin.recs.filter((r) => r.type === 'irrigate').slice(0, 3);
      const top = openAlerts.slice(0, 3);

      return `
        <div class="card health">
          <div class="ring" style="--p:${h ? h.score : 0}"><div>${h ? h.score : '–'}<small>health</small></div></div>
          <div style="flex:1">
            <b>Field moisture health</b>
            <p class="muted" style="font-size:0.88rem">${h ? `${h.optimal}% of the field is in the optimal range for ${esc(crop.label)}.` : 'Waiting for sensor data…'}</p>
            ${h ? `<div class="stackbar"><i class="dry" style="width:${h.dry}%"></i><i class="opt" style="width:${h.optimal}%"></i><i class="wet" style="width:${h.wet}%"></i></div>
            <div class="legend-row"><span>Dry ${h.dry}%</span><span>Optimal ${h.optimal}%</span><span>Wet ${h.wet}%</span></div>` : ''}
          </div>
        </div>
        <div class="mini-kpis">
          <div class="card"><div class="v">${dash(avg.moisture, 1, '%')}</div><small>Soil moisture</small></div>
          <div class="card"><div class="v">${dash(avg.temperature, 1, '°')}</div><small>Temperature</small></div>
          <div class="card"><div class="v">${dash(avg.humidity, 0, '%')}</div><small>Humidity</small></div>
        </div>

        <h4 class="sec">Needs attention</h4>
        ${irrig.length || top.length ? '' : `<div class="card ok-note">${ic('check', 20)}<span>Nothing needs attention right now.</span></div>`}
        ${irrig.map(recHtml).join('')}
        ${top.map((a) => `<div class="rec ${esc(a.severity)}"><h4>${esc(a.message)}</h4><p>${timeAgo(a.createdAt)}</p></div>`).join('')}
        ${twin.recs.length > irrig.length ? `<button class="btn small ghost" data-act="tab" data-tab="advice">See all advice</button>` : ''}`;
    },

    zones() {
      const stats = twin.zoneStatsNow;
      const m = METRICS[twin.metric];
      return twin.zones.map((z, i) => {
        const s = stats[i];
        const st = twin.zoneStatus(i);
        return `
        <div class="zone-row" data-act="focus-zone" data-zone="${z.id}">
          <div class="chip" style="background:${s && s.count ? colorAt(twin.metric, s.avg) : '#aab8b1'}"></div>
          <div>
            <b>${esc(z.name)}</b>
            <div class="meta">${fmtArea(z.areaM2)} · ${s && s.count ? `range ${s.min.toFixed(1)}–${s.max.toFixed(1)}${m.unit} · ${(s.confidence * 100).toFixed(0)}% confidence` : 'no data'}</div>
            <div class="acts"><span class="badge ${st}">${statusLabel[st]}${twin.metric === 'moisture' ? '' : ' (moisture)'}</span>
            <button class="btn small ghost" data-act="irrigate-zone" data-zone="${z.id}">${ic('drop', 15)} Irrigate</button></div>
          </div>
          <div class="val">${s && s.count ? s.avg.toFixed(1) + m.unit : '–'}</div>
        </div>`;
      }).join('');
    },

    advice() {
      const recs = twin.recs;
      return `
        <h4 class="sec">Recommendations</h4>
        ${recs.length ? recs.map(recHtml).join('') : `<div class="card ok-note">${twin.hasData ? ic('check', 20) + '<span>All zones are within their target range.</span>' : '<span class="muted">Advice appears once sensors report data.</span>'}</div>`}
        <h4 class="sec">Irrigation log</h4>
        <button class="btn small block" data-act="irrigate-any">${ic('drop', 16)} Log irrigation</button><div style="height:0.6rem"></div>
        ${events.length ? events.map((e) => `
          <div class="log-row">
            <span>${ic('drop', 16)} ${esc(e.zoneName || 'Whole field')} · <b>${Number(e.mm).toFixed(0)} mm</b></span><span class="muted">${timeAgo(e.createdAt)}</span>
          </div>`).join('') : '<p class="muted">No irrigation logged yet.</p>'}`;
    },

    sensors() {
      const m = METRICS[twin.metric];
      const list = twin.sensors;
      if (!list.length) return '<div class="card muted">No sensors yet.</div>';
      return list.map((s) => {
        const v = s.reading ? s.reading[twin.metric] : NaN;
        const col = Number.isFinite(v) ? colorAt(twin.metric, v) : '#aab8b1';
        return `
        <div class="sensor-card" style="--c:${col}" data-act="focus-sensor" data-id="${s.id}">
          <span class="dot ${s.status}" title="${s.status}"></span>
          <div>
            <b>${esc(s.name)}</b> <span class="badge ${s.type === 'virtual' ? 'warn' : 'ok'}">${s.type}</span>
            <div class="meta">${s.type === 'physical' ? `<code>${esc(s.id)}</code> · ` : ''}${s.reading ? timeAgo(s.reading.ts) : 'never reported'}${s.reading && Number.isFinite(s.reading.battery) ? ` · ${s.reading.battery.toFixed(2)} V` : ''}</div>
          </div>
          <div>
            <div class="val">${dash(v, 1, m.unit)}</div>
            <div style="text-align:right">${s.type === 'physical' ? `<button class="icon-btn" title="Module details" aria-label="Module details" data-act="sensor-info" data-id="${s.id}">${ic('info', 17)}</button>` : ''}<button class="icon-btn" title="Remove sensor" aria-label="Remove sensor" data-act="sensor-delete" data-id="${s.id}">${ic('trash', 17)}</button></div>
          </div>
        </div>`;
      }).join('');
    },
  };

  function recHtml(r) {
    return `
      <div class="rec ${esc(r.severity)}">
        <h4>${esc(r.title)}</h4>
        <p>${esc(r.detail)}</p>
        ${r.type === 'irrigate' ? `<div class="acts"><button class="btn small" data-act="irrigate-rec" data-zone="${esc(r.zoneId)}" data-mm="${r.depthMm.toFixed(0)}">${ic('drop', 15)} Log ${r.depthMm.toFixed(0)} mm</button></div>` : ''}
      </div>`;
  }

  // ---------------------------------------------------------------- Zones / Advice / Sensors shells
  const tZones = () => `
    <div class="row between" style="margin-bottom:0.7rem"><small>Select a zone to fly to it on the map.</small><button class="btn small ghost" data-act="export-zones">${ic('download', 15)} CSV</button></div>
    <div id="live">${LIVE.zones()}</div>`;
  const tAdvice = () => `<div id="live">${LIVE.advice()}</div>`;
  const placeBtnLabel = () => (placing ? 'Cancel placing' : ic('plus', 16) + ' Add sensor on map');
  const tSensors = () => `
    <div class="row wrap" style="margin-bottom:0.8rem"><button class="btn small ${placing ? 'wheat' : ''}" data-act="place-sensor">${placeBtnLabel()}</button><button class="btn small ghost" data-act="add-virtual">${ic('plus', 16)} Virtual sensor</button></div>
    <div id="live">${LIVE.sensors()}</div>`;

  // ---------------------------------------------------------------- History
  const tHistory = () => `
    <div class="row between" style="margin-bottom:0.6rem">
      <div class="seg" id="rangeSeg">${[[6, '6 h'], [24, '24 h'], [72, '3 d']].map(([h, l]) => `<button data-range="${h}" class="${history.range === h ? 'active' : ''}">${l}</button>`).join('')}</div>
      <button class="btn small ghost" data-act="export-history">${ic('download', 15)} CSV</button>
    </div>
    <div class="chart-box"><canvas id="histChart"></canvas></div>
    <p id="histNote" class="muted" style="font-size:0.82rem;margin-top:0.6rem"></p>`;

  async function loadHistory() {
    const hours = history.range;
    const note = $('#histNote');
    if (note) note.textContent = 'Loading history…';

    try {
      // the server averages all sensors into 48 time buckets
      const h = await api.get(`/farms/${farmId}/history?hours=${hours}&metric=${encodeURIComponent(twin.metric)}`);
      const total = h.total;
      history.series = h.series;
      history.metric = h.metric;
      history.total = total;
      if (!alive || tab !== 'history') return;
      drawChart();
      if ($('#histNote')) $('#histNote').textContent = total ? `${total} readings from ${h.sensors} sensors, averaged over the field.` : 'No history yet. It fills in as sensors report.';
    } catch (err) {
      console.error(err);
      if ($('#histNote')) $('#histNote').textContent = 'Could not load history: ' + friendlyError(err);
    }
  }

  function drawChart() {
    destroyChart();
    const canvas = $('#histChart');
    if (!canvas || typeof Chart === 'undefined') return;
    const m = METRICS[history.metric || twin.metric];
    const labels = history.series.map((p) => new Date(p.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + (history.range > 24 ? ' ' + new Date(p.t).toLocaleDateString([], { day: 'numeric', month: 'short' }) : ''));
    const datasets = [{
      label: `Field avg ${m.short}`, data: history.series.map((p) => p.v), borderColor: '#0b6e4f', backgroundColor: '#2fb36d26',
      fill: true, tension: 0.3, pointRadius: history.series.length < 40 ? 3 : 0, pointBackgroundColor: '#0b6e4f', spanGaps: true, borderWidth: 2.5,
    }];
    if ((history.metric || twin.metric) === 'moisture') {
      const th = twin.thresholds;
      const line = (v, color, label) => ({ label, data: history.series.map(() => v), borderColor: color, borderDash: [6, 4], pointRadius: 0, borderWidth: 1.5, fill: false });
      datasets.push(line(th.moistureLow, '#a1551c', 'Dry below'), line(th.moistureHigh, '#1c8fd6', 'Wet above'));
    }
    chart = new Chart(canvas, {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { boxWidth: 10, font: { size: 11, family: 'Public Sans' } } } },
        scales: { x: { ticks: { maxTicksLimit: 6, font: { size: 10 } } }, y: { title: { display: true, text: m.unit }, ticks: { font: { size: 10 } } } },
      },
    });
  }

  function destroyChart() {
    if (chart) { chart.destroy(); chart = null; }
  }

  // ---------------------------------------------------------------- Settings
  function tSettings() {
    const f = twin.farm;
    const L = twin.layout;
    const layoutVal = `${L.rows}x${L.cols}`;
    const layouts = ['1x2', '2x2', '2x3', '3x2', '3x3', '4x4'];
    if (!layouts.includes(layoutVal)) layouts.push(layoutVal);
    return `
      <form id="settingsForm" class="stack">
        <div class="field"><label>Farm name</label><input name="name" value="${esc(f.name)}" maxlength="80" required></div>
        <div class="field"><label>Crop</label><select name="crop">${Object.entries(CROPS).map(([k, c]) => `<option value="${k}" ${f.crop === k ? 'selected' : ''}>${c.icon} ${esc(c.label)}</option>`).join('')}</select>
          <label class="check"><input type="checkbox" name="resetTh"> <span>Reset thresholds to this crop's defaults</span></label></div>
        <div class="grid-2">
          <div class="field"><label>Soil</label><select name="soil">${Object.entries(SOILS).map(([k, v]) => `<option value="${k}" ${f.soil === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
          <div class="field"><label>Irrigation</label><select name="irrigation">${Object.entries(IRRIGATION).map(([k, v]) => `<option value="${k}" ${f.irrigation === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label>Sowing date</label><input type="date" name="sowingDate" value="${esc(f.sowingDate || '')}"></div>
        <div class="grid-2">
          <div class="field"><label>Dry below (%)</label><input type="number" name="low" min="1" max="99" step="0.5" value="${twin.thresholds.moistureLow}"></div>
          <div class="field"><label>Wet above (%)</label><input type="number" name="high" min="2" max="100" step="0.5" value="${twin.thresholds.moistureHigh}"></div>
        </div>
        <div class="field"><label>Zone layout (rows × columns)</label><select name="layout">${layouts.map((l) => `<option value="${l}" ${l === layoutVal ? 'selected' : ''}>${l.replace('x', ' × ')}</option>`).join('')}<option value="auto">Automatic</option></select></div>
        <div class="grid-2">
          <div class="field"><label>Interpolation</label><select name="method"><option value="kriging" ${twin.model.method !== 'idw' ? 'selected' : ''}>Kriging (recommended)</option><option value="idw" ${twin.model.method === 'idw' ? 'selected' : ''}>Inverse distance</option></select></div>
          <div class="field"><label>Influence range (m)</label><input type="number" name="range" min="20" max="1000" placeholder="auto" value="${twin.model.range || ''}"></div>
        </div>
        <div id="settingsMsg"></div>
        <button class="btn block" type="submit">Save changes</button>
      </form>
      <h4 class="sec">Danger zone</h4>
      <button class="btn danger block" data-act="delete-farm">Delete this farm</button>
      <p class="muted" style="font-size:0.8rem;margin-top:0.4rem">Removes the farm, its sensors, alerts and history. This cannot be undone.</p>`;
  }

  // =======================================================================
  // After-render hooks
  // =======================================================================
  function afterTab() {
    if (tab === 'history') loadHistory();
  }

  // =======================================================================
  // Actions (event delegation on the panel)
  // =======================================================================
  tabBody.addEventListener('click', async (e) => {
    const rangeBtn = e.target.closest('[data-range]');
    if (rangeBtn) {
      history.range = parseInt(rangeBtn.dataset.range, 10);
      $$('#rangeSeg button').forEach((b) => b.classList.toggle('active', b === rangeBtn));
      return loadHistory();
    }

    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    e.stopPropagation();

    try {
      switch (act) {
        case 'tab': return setTab(el.dataset.tab);
        case 'focus-zone':
          if (e.target.closest('[data-act="irrigate-zone"]')) return irrigateDialog(e.target.closest('[data-act="irrigate-zone"]').dataset.zone);
          return viewer && viewer.focusZone(el.dataset.zone);
        case 'focus-sensor':
          if (e.target.closest('[data-act="sensor-info"],[data-act="sensor-delete"]')) return;
          return viewer && viewer.focusSensor(el.dataset.id);
        case 'irrigate-zone': return irrigateDialog(el.dataset.zone);
        case 'irrigate-any': return irrigateDialog(null);
        case 'irrigate-rec': return logIrrigation(el.dataset.zone, Number(el.dataset.mm));
        case 'sim-toggle': return sim.running ? sim.stop() : sim.start();
        case 'rain': return doRain();
        case 'export-zones': return exportZones();
        case 'export-history': return exportHistory();
        case 'place-sensor': return togglePlacing();
        case 'add-virtual': return addVirtualSensor();
        case 'sensor-info': return sensorInfo(el.dataset.id);
        case 'sensor-delete': return sensorDelete(el.dataset.id);
        case 'delete-farm': return deleteFarm();
      }
    } catch (err) {
      console.error(err);
      toast(friendlyError(err), 'error');
    }
  });

  tabBody.addEventListener('change', (e) => {
    if (e.target.dataset.act === 'sim-speed' && sim) sim.setSpeed(parseInt(e.target.value, 10));
  });

  tabBody.addEventListener('submit', async (e) => {
    if (e.target.id !== 'settingsForm') return;
    e.preventDefault();
    saveSettings(new FormData(e.target));
  });

  // ---- irrigation
  async function irrigateDialog(zoneId, defaultMm) {
    const rec = twin.recs.find((r) => r.type === 'irrigate' && (zoneId === null || r.zoneId === zoneId));
    const mm = defaultMm || (rec ? Math.round(rec.depthMm) : 20);
    const r = await modal({
      title: 'Log irrigation',
      body: `
        <div class="stack">
          <div class="field"><label>Where?</label><select name="zone"><option value="">Whole field</option>${twin.zones.map((z) => `<option value="${z.id}" ${z.id === zoneId ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}</select></div>
          <div class="field"><label>Water applied (mm)</label><input name="mm" type="number" min="1" max="300" step="1" value="${mm}"><span class="hint">1 mm over 1 m² = 1 litre.</span></div>
        </div>`,
      actions: [{ label: 'Cancel', value: 'cancel', kind: 'ghost' }, { label: 'Log irrigation', value: 'ok' }],
    });
    if (r.action !== 'ok') return;
    const amount = parseFloat(r.data.mm);
    if (!(amount > 0 && amount <= 300)) return toast('Enter an amount between 1 and 300 mm.', 'error');
    await logIrrigation(r.data.zone || null, amount);
  }

  async function logIrrigation(zoneId, mm) {
    const zone = twin.zones.find((z) => z.id === zoneId);
    await api.post(`/farms/${farmId}/events`, {
      zoneId: zoneId || null,
      zoneName: zone ? zone.name : 'Whole field',
      mm,
    });
    if (sim && sim.running) sim.irrigateZone(zoneId || null, mm);
    if (viewer && viewer.irrigate) viewer.irrigate(zoneId || null);
    toast(`Logged ${mm.toFixed(0)} mm for ${zone ? zone.name : 'the whole field'}.`, 'success');
  }

  function doRain() {
    if (sim && sim.running) sim.rain(12);
    else toast('Start the simulator to see rain affect virtual sensors.', 'info');
    if (viewer && viewer.rain) viewer.rain();
  }

  // ---- sensors
  async function togglePlacing() {
    if (placing) return setPlacing(false);
    if (engine !== 'mapbox') {
      if (!isMapboxConfigured()) return toast('Placing sensors needs the satellite view. Set MAPBOX_TOKEN in config.js.', 'error');
      await mountEngine('mapbox');
    }
    if (!viewer || !viewer.setPlacing) return;
    setPlacing(true);
    // on narrow screens the map can be scrolled out of view when the panel is used
    $('#stage').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function setPlacing(on) {
    placing = on;
    pendingPt = null;
    if (viewer && viewer.setPlacing) viewer.setPlacing(on);
    $('#stage').classList.toggle('placing', on);
    renderPlaceBar();
    const btn = $('[data-act="place-sensor"]', tabBody);
    if (btn) {
      btn.classList.toggle('wheat', on);
      btn.innerHTML = placeBtnLabel();
    }
  }

  function renderPlaceBar() {
    const bar = $('#placeBar');
    bar.hidden = !placing;
    if (!placing) return (bar.innerHTML = '');
    bar.innerHTML = `
      <span>${ic('pin', 17)} ${pendingPt ? 'Drag the pin to fine-tune, then confirm.' : `${tapWord} inside the field to drop the sensor.`}</span>
      <div class="acts">
        <button class="btn small ghost" data-place="cancel">Cancel</button>
        <button class="btn small" data-place="confirm" ${pendingPt ? '' : 'disabled'}>${ic('check', 16)} Place here</button>
      </div>`;
  }

  $('#placeBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-place]');
    if (!b) return;
    if (b.dataset.place === 'cancel') setPlacing(false);
    else confirmPlace();
  });

  const inField = (ll) => turf.booleanPointInPolygon(turf.point(ll), twin.boundary);

  function onMapClickPlace(e) {
    if (!placing || !viewer) return;
    const ll = [e.lngLat.lng, e.lngLat.lat];
    if (!inField(ll)) return toast('That spot is outside the field boundary.', 'error', 2500);
    const first = !pendingPt;
    pendingPt = ll;
    viewer.setPreview(ll, (p) => {
      const q = [p.lng, p.lat];
      if (inField(q)) pendingPt = q;
      else {
        toast('Keep the sensor inside the field boundary.', 'error', 2500);
        viewer.setPreview(pendingPt); // snap back to the last valid spot
      }
    });
    if (first) renderPlaceBar();
  }

  async function confirmPlace() {
    if (!placing || !pendingPt) return;
    const [lng, lat] = pendingPt;
    setPlacing(false);

    let v = { name: `Sensor ${twin.devices.length + 1}`, type: 'physical', serial: '', claimCode: '' };
    let error = '';
    for (;;) {
      const r = await sensorDialog(v, error);
      setTab('sensors');
      if (r.action !== 'ok') return;
      v = r.data;
      try {
        await addSensor({ name: v.name, type: v.type, serial: v.serial, claimCode: v.claimCode, lng, lat });
        return;
      } catch (err) {
        error = friendlyError(err); // wrong serial/claim code etc.: show it and let the person correct the typo
      }
    }
  }

  /** The "new sensor" dialog. Physical modules are claimed with the serial number and claim code on their label. */
  function sensorDialog(v, error = '') {
    return modal({
      title: 'New sensor',
      body: `<div class="stack">
        <div class="field"><label>Name</label><input name="name" value="${esc(v.name)}" maxlength="60"></div>
        <div class="field"><label>Type</label><select name="type">
          <option value="physical" ${v.type === 'physical' ? 'selected' : ''}>Sensor module (claim with its serial number)</option>
          <option value="virtual" ${v.type === 'virtual' ? 'selected' : ''}>Virtual (simulated)</option></select></div>
        <div class="stack" id="claimFields">
          <div class="field"><label>Serial number</label><input name="serial" value="${esc(v.serial)}" placeholder="AGT-7K3M-92QX" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="24"></div>
          <div class="field"><label>Claim code</label><input name="claimCode" value="${esc(v.claimCode)}" placeholder="K7M2-9QXA" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="16"></div>
          <small class="muted">Both are printed on the module's label.</small>
        </div>
        ${error ? `<div class="form-error" role="alert">${esc(error)}</div>` : ''}
      </div>`,
      actions: [{ label: 'Cancel', value: 'cancel', kind: 'ghost' }, { label: 'Add sensor', value: 'ok' }],
      onOpen(wrap) {
        const type = $('[name=type]', wrap);
        const box = $('#claimFields', wrap);
        const sync = () => { box.style.display = type.value === 'physical' ? '' : 'none'; };
        type.addEventListener('change', sync);
        sync();
      },
    });
  }

  async function addSensor(device) {
    const { devices } = await api.post(`/farms/${farmId}/devices`, { devices: [device] });
    toast(`${devices[0].name} added.`, 'success');
  }

  async function addVirtualSensor() {
    // random point inside the field
    const [x0, y0, x1, y1] = turf.bbox(twin.boundary);
    let p = null;
    for (let i = 0; i < 200 && !p; i++) {
      const q = [x0 + Math.random() * (x1 - x0), y0 + Math.random() * (y1 - y0)];
      if (turf.booleanPointInPolygon(turf.point(q), twin.boundary)) p = q;
    }
    if (!p) return;
    await addSensor({ name: `Virtual sensor ${twin.devices.length + 1}`, type: 'virtual', lng: p[0], lat: p[1] });
  }

  async function sensorInfo(id) {
    const d = twin.devices.find((x) => x.id === id);
    if (!d) return;
    await modal({
      title: d.name,
      wide: true,
      body: `
        <div class="card stack" style="margin-bottom:0.8rem">
          <div class="kv"><span class="muted">Serial number</span><b><code>${esc(d.id)}</code></b></div>
          <div class="kv"><span class="muted">Last heard from</span><b>${d.lastSeenAt ? timeAgo(d.lastSeenAt) : 'never'}</b></div>
          <div class="kv"><span class="muted">Firmware</span><b>${esc(d.fw || '–')}</b></div>
          <div class="kv"><span class="muted">Signal</span><b>${Number.isFinite(d.rssi) ? `${d.rssi} dBm` : '–'}</b></div>
          <div class="kv"><span class="muted">Added to this farm</span><b>${d.claimedAt ? fmtDate(d.claimedAt) : '–'}</b></div>
        </div>
        <p class="muted">The module sends its readings to <code>${esc(INGEST_URL)}</code> using its serial number and its secret key. The key is stored on the module and is never shown here.</p>
        ${moduleHelpHtml(d.id)}`,
      actions: [{ label: 'Close', value: 'close', kind: 'ghost' }],
      onOpen: copyBtnHandler,
    });
  }

  async function sensorDelete(id) {
    const d = twin.devices.find((x) => x.id === id);
    const physical = d.type === 'physical';
    const ok = await confirmDialog(
      physical ? 'Release this module?' : 'Remove sensor?',
      physical
        ? `“${d.name}” (${d.id}) leaves this farm and its readings here are deleted. The module itself is not affected: you can claim it again later with its claim code.`
        : `“${d.name}” and its readings will be deleted.`,
      physical ? 'Release' : 'Remove',
      true
    );
    if (!ok) return;
    await api.del(`/farms/${farmId}/devices/${id}`);
    toast(physical ? 'Module released.' : 'Sensor removed.', 'success');
  }

  // ---- exports
  function exportZones() {
    const rows = [['zone', 'area_ha', ...Object.keys(METRICS).flatMap((k) => [`${k}_avg`, `${k}_min`, `${k}_max`]), 'confidence_moisture']];
    twin.zones.forEach((z, i) => {
      const cells = Object.keys(METRICS).flatMap((k) => {
        const s = twin.stats[k][i];
        return s && s.count ? [s.avg.toFixed(2), s.min.toFixed(2), s.max.toFixed(2)] : ['', '', ''];
      });
      const sm = twin.stats.moisture[i];
      rows.push([z.name, (z.areaM2 / 10000).toFixed(3), ...cells, sm && sm.count ? sm.confidence.toFixed(2) : '']);
    });
    downloadFile(`${slug(farm.name)}-zones.csv`, rows.map((r) => r.map(csv).join(',')).join('\n'));
  }

  function exportHistory() {
    if (!history.series.some((p) => p.v !== null)) return toast('No history to export yet.', 'info');
    const rows = [['time', `${history.metric || twin.metric}_field_avg`], ...history.series.filter((p) => p.v !== null).map((p) => [new Date(p.t).toISOString(), p.v.toFixed(2)])];
    downloadFile(`${slug(farm.name)}-${history.metric || twin.metric}-history.csv`, rows.map((r) => r.map(csv).join(',')).join('\n'));
  }

  // ---- settings
  async function saveSettings(fd) {
    const msg = $('#settingsMsg');
    const say = (t, ok) => (msg.innerHTML = t ? `<div class="${ok ? 'form-ok' : 'form-error'}">${esc(t)}</div>` : '');
    const cropKey = fd.get('crop');
    let low = parseFloat(fd.get('low'));
    let high = parseFloat(fd.get('high'));
    if (fd.get('resetTh')) { low = CROPS[cropKey].low; high = CROPS[cropKey].high; }
    if (!(low >= 1 && high <= 100 && low < high)) return say('“Dry below” must be lower than “Wet above”.');

    const name = String(fd.get('name') || '').trim();
    if (name.length < 2) return say('Please enter a farm name.');

    let layout;
    const lv = fd.get('layout');
    if (lv === 'auto') layout = autoLayout(twin.boundary);
    else { const [r, c] = lv.split('x').map(Number); layout = { rows: r, cols: c }; }

    const rangeRaw = parseFloat(fd.get('range'));
    const patch = {
      name,
      crop: cropKey,
      soil: fd.get('soil'),
      irrigation: fd.get('irrigation'),
      sowingDate: fd.get('sowingDate') || '',
      thresholds: { moistureLow: low, moistureHigh: high },
      zoneLayout: layout,
      model: { method: fd.get('method'), range: Number.isFinite(rangeRaw) ? rangeRaw : null, nugget: twin.model.nugget ?? 0.1 },
    };
    try {
      await api.patch(`/farms/${farmId}`, patch);
      say('Saved.', true);
      toast('Settings saved.', 'success');
    } catch (err) {
      say(friendlyError(err));
    }
  }

  async function deleteFarm() {
    if (!(await confirmDialog('Delete this farm?', `“${farm.name}” and all of its data will be permanently deleted.`, 'Delete farm', true))) return;
    await api.del(`/farms/${farmId}`);
    toast('Farm deleted.', 'success');
    navigate('/farms');
  }

  // =======================================================================
  // Live data wiring
  // =======================================================================
  const rerender = debounce(() => {
    if (!alive) return;
    if (viewer) viewer.update('data');
    renderLegend();
    renderPill();
    refreshLive();
  }, 120);

  twin.on((kind) => {
    if (kind === 'metric') {
      if (viewer) viewer.update('metric');
      renderLegend();
      refreshLive();
      if (tab === 'history') loadHistory();
    } else {
      rerender();
    }
  });

  let farmSig = JSON.stringify([farm.thresholds, farm.zoneLayout, farm.model, farm.crop, farm.name, farm.sowingDate, farm.soil, farm.irrigation]);
  let layoutSig = JSON.stringify(farm.zoneLayout);

  // One poll carries everything: farm settings, sensors, latest readings, open alerts, irrigation log.
  // Each part is applied only when it changed, so the (expensive) interpolation is not re-run needlessly.
  const sigs = {};
  const changed = (k, v) => {
    const s = JSON.stringify(v);
    if (sigs[k] === s) return false;
    sigs[k] = s;
    return true;
  };

  unsubs.push(
    watch(
      () => api.get(`/farms/${farmId}/live`),
      (live) => {
        if (!alive) return;

        // farm settings
        const f = live.farm;
        const sig = JSON.stringify([f.thresholds, f.zoneLayout, f.model, f.crop, f.name, f.sowingDate, f.soil, f.irrigation]);
        if (sig !== farmSig) {
          farmSig = sig;
          const newLayout = JSON.stringify(f.zoneLayout);
          const layoutChanged = newLayout !== layoutSig;
          layoutSig = newLayout;
          twin.setFarm(f);
          $('.twin-head h1').textContent = f.name;
          if (layoutChanged) mountEngine(engine); // zones changed -> rebuild the 3D scene
        }

        // sensors (start / stop the virtual-sensor simulator as needed)
        if (changed('devices', live.devices)) {
          const list = live.devices;
          twin.setDevices(list);
          if (!sim && list.some((d) => d.type === 'virtual')) {
            sim = new Simulator(twin, farmId);
            sim.onChange(() => {
              const card = $('#simCard');
              if (card) card.innerHTML = simCardHtml();
              renderPill();
            });
            if (localStorage.getItem(`agritwin.sim.${farmId}`) !== 'off') sim.start();
            if (tab === 'overview') setTab('overview'); // show the simulator card
          }
          if (sim && !list.some((d) => d.type === 'virtual')) { sim.stop(); sim = null; }
        }

        if (changed('latest', live.latest)) twin.setLatest(live.latest || {});

        if (changed('alerts', live.alerts)) {
          openAlerts = live.alerts;
          refreshLive();
        }
        if (changed('events', live.events)) {
          events = live.events;
          refreshLive();
        }
      },
      {
        every: 5000,
        onError: (e) => {
          if (!alive) return;
          if (e.status === 404) return navigate('/farms'); // farm was deleted
          console.error('live', e);
        },
      }
    )
  );

  // remember the user's simulator choice
  const simPref = setInterval(() => {
    if (sim) localStorage.setItem(`agritwin.sim.${farmId}`, sim.running ? 'on' : 'off');
  }, 2000);

  // =======================================================================
  // Boot
  // =======================================================================
  renderLegend();
  renderPill();
  setTab('overview');
  await mountEngine(engine);

  // The stage changes size with the window, phone rotation and the mobile browser's address bar,
  // not only on window resize, so watch the element itself.
  const ro = new ResizeObserver(() => {
    if (viewer && viewer.resize) viewer.resize();
  });
  ro.observe(canvasWrap);

  const onKey = (e) => {
    if (e.key === 'Escape' && placing) setPlacing(false);
  };
  document.addEventListener('keydown', onKey);

  // cleanup (called by the router on navigation)
  return () => {
    alive = false;
    clearInterval(simPref);
    ro.disconnect();
    document.removeEventListener('keydown', onKey);
    unsubs.forEach((u) => u());
    if (sim) {
      localStorage.setItem(`agritwin.sim.${farmId}`, sim.running ? 'on' : 'off');
      sim.stop();
    }
    destroyChart();
    destroyViewer();
  };
}

// ---------------------------------------------------------------------------
const fmtHour = (h) => {
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
};
const slug = (s) => String(s).replace(/[^\w-]+/g, '_');
const csv = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
