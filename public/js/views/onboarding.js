// Farm setup wizard: details -> boundary -> zones -> sensors -> review & create.
import { MAPBOX_TOKEN, isMapboxConfigured } from '../config.js';
import { api, friendlyError } from '../api.js';
import { navigate } from '../router.js';
import { $, $$, esc, toast, fmtArea } from '../ui.js';
import { CROPS, SOILS, IRRIGATION } from '../twin/crops.js';
import { autoLayout, createZones } from '../twin/analytics.js';
import { ic } from '../icons.js';

const STEPS = ['Farm', 'Boundary', 'Zones', 'Sensors', 'Review'];

export function render() {
  const view = document.getElementById('view');

  if (!isMapboxConfigured()) {
    view.innerHTML = `<div class="page"><div class="card"><h2>Mapbox token missing</h2><p class="muted">Set <code>MAPBOX_TOKEN</code> in <code>public/js/config.js</code> to draw your field on the map.</p></div></div>`;
    return;
  }

  // wizard state (kept in closure so a re-render of the side panel never loses it)
  const S = {
    step: 0,
    name: '',
    crop: 'wheat',
    soil: 'loam',
    irrigation: 'drip',
    sowingDate: '',
    boundary: null,          // GeoJSON Feature<Polygon>
    areaM2: 0,
    layoutChoice: 'auto',    // 'auto' | 'RxC'
    zones: [],
    devices: [],             // { name, lng, lat, type, serial?, claimCode? }
    placing: false,
    thresholds: { moistureLow: CROPS.wheat.low, moistureHigh: CROPS.wheat.high },
    thresholdsTouched: false,
    busy: false,
  };

  view.innerHTML = `
    <div class="wizard">
      <aside class="wiz-side" id="wizSide"></aside>
      <section class="wiz-map"><div class="map-fill" id="wizMap"></div><div class="map-hint" id="mapHint" hidden></div></section>
    </div>`;

  // ---------------------------------------------------------------- map
  mapboxgl.accessToken = MAPBOX_TOKEN;
  const map = new mapboxgl.Map({
    container: 'wizMap',
    style: 'mapbox://styles/mapbox/satellite-streets-v12',
    center: [73.8567, 18.5204],
    zoom: 14,
  });
  map.addControl(new mapboxgl.NavigationControl(), 'top-right');
  try {
    map.addControl(new MapboxGeocoder({ accessToken: MAPBOX_TOKEN, mapboxgl, marker: false, placeholder: 'Search your village or farm…' }), 'top-left');
  } catch (e) {
    console.warn('geocoder unavailable', e);
  }
  map.addControl(
    new mapboxgl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: false, showUserLocation: true }),
    'top-right'
  );

  // "static": the boundary is shown but cannot be selected or dragged. Used on every step except
  // "Draw your field"; otherwise a finger touching inside the field grabbed and moved the polygon.
  const StaticMode = {
    onSetup() {
      this.setActionableState();
      return {};
    },
    toDisplayFeatures(state, geojson, display) {
      display(geojson);
    },
  };
  const draw = new MapboxDraw({
    displayControlsDefault: false,
    defaultMode: 'simple_select',
    modes: Object.assign({ static: StaticMode }, MapboxDraw.modes),
  });
  map.addControl(draw);
  let drawReady = false;
  map.on('load', () => {
    drawReady = true;
    syncDrawMode();
  });
  function syncDrawMode() {
    if (!drawReady) return;
    const want = S.step === 1 ? 'simple_select' : 'static';
    if (draw.getMode() !== want && !(want === 'simple_select' && draw.getMode() === 'draw_polygon')) draw.changeMode(want);
  }

  const markers = [];
  let mapReady = false;
  const tapWord = matchMedia('(pointer: coarse)').matches ? 'Tap' : 'Click';
  map.on('load', () => {
    mapReady = true;
    map.addSource('zones', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones', paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.28 } });
    map.addLayer({ id: 'zones-line', type: 'line', source: 'zones', paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-dasharray': [2, 1.5] } });
    map.addLayer({
      id: 'zones-label', type: 'symbol', source: 'zones',
      layout: { 'text-field': ['get', 'name'], 'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'], 'text-size': 12 },
      paint: { 'text-color': '#fff', 'text-halo-color': '#0b2d22', 'text-halo-width': 1.6 },
    });
    paintZones();
  });

  const hint = (text) => {
    const el = $('#mapHint');
    el.hidden = !text;
    el.textContent = text || '';
  };

  map.on('draw.create', (e) => {
    // keep a single polygon
    const ids = draw.getAll().features.filter((f) => f.id !== e.features[0].id).map((f) => f.id);
    if (ids.length) draw.delete(ids);
    setBoundary(e.features[0]);
  });
  map.on('draw.update', (e) => setBoundary(e.features[0]));
  map.on('draw.delete', () => setBoundary(null));

  // MapboxDraw calls preventDefault() on every touchend on the map, so on phones the browser never
  // turns a tap into a "click" and map.on('click') never fires. Recognise taps from the touch events.
  let touchStart = null;
  let lastTouchTap = 0;
  map.on('touchstart', (e) => {
    const t = e.originalEvent;
    const onMarker = t.target && t.target.closest && t.target.closest('.mapboxgl-marker'); // dragging a pin
    touchStart = t.touches.length === 1 && !onMarker ? { x: e.point.x, y: e.point.y, time: Date.now() } : null;
  });
  map.on('touchmove', (e) => {
    if (touchStart && Math.hypot(e.point.x - touchStart.x, e.point.y - touchStart.y) > 10) touchStart = null; // a pan
  });
  map.on('touchend', (e) => {
    const s = touchStart;
    touchStart = null;
    if (!s || e.originalEvent.touches.length) return;
    if (Date.now() - s.time > 600 || Math.hypot(e.point.x - s.x, e.point.y - s.y) > 10) return;
    lastTouchTap = Date.now();
    placeSensorAt(e.lngLat);
  });
  map.on('click', (e) => {
    if (Date.now() - lastTouchTap < 800) return; // already handled as a tap
    placeSensorAt(e.lngLat);
  });

  function placeSensorAt(lngLat) {
    if (S.step !== 3 || !S.placing || !S.boundary) return;
    const e = { lngLat };
    if (!turf.booleanPointInPolygon(turf.point([e.lngLat.lng, e.lngLat.lat]), S.boundary)) {
      toast(`${tapWord} inside your field boundary.`, 'error');
      return;
    }
    if (S.devices.length >= 30) return toast('Maximum 30 sensors per farm.', 'error');
    S.devices.push({ name: `Sensor ${S.devices.length + 1}`, lng: e.lngLat.lng, lat: e.lngLat.lat, type: 'physical', serial: '', claimCode: '' });
    paintMarkers();
    paintSide();
  }

  function setBoundary(feature) {
    if (!feature) {
      S.boundary = null;
      S.areaM2 = 0;
      S.zones = [];
      S.devices = [];
    } else {
      S.boundary = { type: 'Feature', properties: {}, geometry: feature.geometry };
      S.areaM2 = turf.area(S.boundary);
      S.zones = [];
      S.devices = []; // boundary changed -> previous sensor positions may be outside
    }
    paintZones();
    paintMarkers();
    paintSide();
  }

  function computeZones() {
    if (!S.boundary) return;
    const l = S.layoutChoice === 'auto' ? autoLayout(S.boundary) : (([r, c]) => ({ rows: r, cols: c }))(S.layoutChoice.split('x').map(Number));
    S.layout = l;
    S.zones = createZones(S.boundary, l.rows, l.cols);
  }

  function paintZones() {
    if (!mapReady) return;
    const src = map.getSource('zones');
    if (!src) return;
    src.setData({
      type: 'FeatureCollection',
      features: S.step >= 2 ? S.zones.map((z) => ({ type: 'Feature', geometry: z.feature.geometry, properties: { name: z.name.replace(/^Zone\s+/, '').replace(' – ', ' · '), color: z.color } })) : [],
    });
  }

  function paintMarkers() {
    markers.splice(0).forEach((m) => m.remove());
    if (S.step < 3) return;
    S.devices.forEach((d, i) => {
      const el = document.createElement('div');
      el.className = 'sensor-pin';
      el.dataset.status = 'online';
      el.style.setProperty('--pin', d.type === 'virtual' ? '#e0a526' : '#2fb36d');
      el.innerHTML = `<div class="pin-head"><span class="pin-val">${i + 1}</span></div><div class="pin-stem"></div><div class="pin-ring"></div>`;
      el.title = 'Drag to move';
      // offset: the ring's centre (not the element's bottom edge) marks the exact spot
      const m = new mapboxgl.Marker({ element: el, anchor: 'bottom', offset: [0, 4], draggable: true }).setLngLat([d.lng, d.lat]).addTo(map);
      m.on('dragend', () => {
        const p = m.getLngLat();
        if (S.boundary && turf.booleanPointInPolygon(turf.point([p.lng, p.lat]), S.boundary)) {
          d.lng = p.lng;
          d.lat = p.lat;
        } else {
          toast('Keep the sensor inside the field boundary.', 'error');
          m.setLngLat([d.lng, d.lat]);
        }
      });
      markers.push(m);
    });
  }

  // Evenly spread demo sensors inside the polygon (jittered grid, cell-centre based).
  function autoPlace(n) {
    const [x0, y0, x1, y1] = turf.bbox(S.boundary);
    const cols = Math.ceil(Math.sqrt(n * ((x1 - x0) / (y1 - y0 || 1e-9))));
    const rows = Math.ceil(n / Math.max(1, cols)) + 1;
    const pts = [];
    for (let r = 0; r < rows * 2; r++) {
      for (let c = 0; c < cols * 2; c++) {
        const lng = x0 + ((c + 0.5 + (Math.random() - 0.5) * 0.4) / (cols * 2)) * (x1 - x0);
        const lat = y0 + ((r + 0.5 + (Math.random() - 0.5) * 0.4) / (rows * 2)) * (y1 - y0);
        if (turf.booleanPointInPolygon(turf.point([lng, lat]), S.boundary)) pts.push([lng, lat]);
      }
    }
    // farthest-point sampling gives an even spread
    const picked = [];
    if (pts.length) picked.push(pts.splice(Math.floor(pts.length / 2), 1)[0]);
    while (picked.length < n && pts.length) {
      let bi = 0;
      let bd = -1;
      pts.forEach((p, i) => {
        const d = Math.min(...picked.map((q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2));
        if (d > bd) { bd = d; bi = i; }
      });
      picked.push(pts.splice(bi, 1)[0]);
    }
    const keep = S.devices.filter((d) => d.type === 'physical');
    S.devices = [
      ...keep,
      ...picked.map((p, i) => ({ name: `Virtual sensor ${i + 1}`, lng: p[0], lat: p[1], type: 'virtual' })),
    ].slice(0, 30);
    paintMarkers();
    paintSide();
  }

  // ---------------------------------------------------------------- steps UI
  const stepper = () => `<div class="stepper">${STEPS.map((_, i) => `<div class="s ${i < S.step ? 'done' : i === S.step ? 'now' : ''}"></div>`).join('')}</div>
    <p class="muted" style="font-size:0.8rem;margin:-0.6rem 0 0.8rem">Step ${S.step + 1} of ${STEPS.length} · ${STEPS[S.step]}</p>`;

  function paintSide() {
    const el = $('#wizSide');
    if (!el) return;
    if (S.step >= 2 && S.boundary && !S.zones.length) { computeZones(); paintZones(); }
    const body = [stepFarm, stepBoundary, stepZones, stepSensors, stepReview][S.step]();
    el.innerHTML = stepper() + body;
    bindStep();
    syncHint();
  }

  function syncHint() {
    if (S.step === 1 && !S.boundary) hint('Search for your farm, then click “Draw boundary” and trace the field.');
    else if (S.step === 3 && S.placing) hint(`${tapWord} inside the field to place a sensor · drag a pin to move it`);
    else hint('');
  }

  const stepFarm = () => `
    <div class="stack">
      <div><h2>Tell us about your farm</h2><p class="muted">We use this to suggest crop-specific moisture thresholds.</p></div>
      <div class="field"><label for="f-name">Farm name</label><input id="f-name" maxlength="80" placeholder="e.g. North field – Wheat" value="${esc(S.name)}"></div>
      <div class="field"><label>What are you growing?</label>
        <div class="crop-grid">${Object.entries(CROPS).map(([k, c]) => `<div class="crop-opt ${S.crop === k ? 'sel' : ''}" data-crop="${k}"><span class="e">${c.icon}</span>${esc(c.label)}</div>`).join('')}</div>
      </div>
      <div class="grid-2">
        <div class="field"><label for="f-soil">Soil type</label><select id="f-soil">${Object.entries(SOILS).map(([k, v]) => `<option value="${k}" ${S.soil === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
        <div class="field"><label for="f-irr">Irrigation</label><select id="f-irr">${Object.entries(IRRIGATION).map(([k, v]) => `<option value="${k}" ${S.irrigation === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label for="f-sow">Sowing date <small>(optional – sets crop growth in 3D)</small></label><input id="f-sow" type="date" value="${esc(S.sowingDate)}"></div>
      <div class="wiz-actions"><a class="btn ghost" href="#/farms">Cancel</a><button class="btn block" data-next>Next: draw boundary</button></div>
    </div>`;

  const stepBoundary = () => `
    <div class="stack">
      <div><h2>Draw your field</h2><p class="muted">Search for your location on the map, then trace the boundary. ${tapWord === 'Tap' ? 'Tap the last corner again to finish.' : 'Double-click to finish.'} Drag the corners to fine-tune.</p></div>
      <div class="row wrap">
        <button class="btn" data-draw>${ic('pencil', 17)} ${S.boundary ? 'Redraw boundary' : 'Draw boundary'}</button>
        ${S.boundary ? '<button class="btn ghost" data-clear>Clear</button>' : ''}
      </div>
      ${S.boundary ? `<div class="card"><div class="kv"><span class="muted">Field area</span><b>${fmtArea(S.areaM2)}</b></div><div class="kv"><span class="muted">Corners</span><b>${S.boundary.geometry.coordinates[0].length - 1}</b></div></div>` : '<div class="card muted">No boundary yet.</div>'}
      ${areaWarning()}
      <div class="wiz-actions"><button class="btn ghost" data-back>${ic('back', 17)} Back</button><button class="btn block" data-next ${S.boundary && !areaWarning() ? '' : 'disabled'}>Next: zones</button></div>
    </div>`;

  function areaWarning() {
    if (!S.boundary) return '';
    if (S.areaM2 < 100) return '<div class="form-error">The field is smaller than 100 m². Please redraw.</div>';
    if (S.areaM2 > 50e6) return '<div class="form-error">The field is larger than 5,000 ha. Please draw a smaller area.</div>';
    if (S.boundary.geometry.coordinates[0].length > 499) return '<div class="form-error">Too many corners (max 499). Please simplify.</div>';
    return '';
  }

  const stepZones = () => `
    <div class="stack">
      <div><h2>Divide into zones</h2><p class="muted">Zones let you manage the field in sections: each one is named and gets its own average and irrigation advice.</p></div>
      <div class="field"><label for="f-layout">Zone layout (rows × columns)</label>
        <select id="f-layout">
          ${[['auto', 'Automatic (by field size)'], ['1x2', '1 × 2'], ['2x2', '2 × 2 (4 zones)'], ['2x3', '2 × 3 (6 zones)'], ['3x2', '3 × 2 (6 zones)'], ['3x3', '3 × 3 (9 zones)'], ['4x4', '4 × 4 (16 zones)']]
            .map(([v, l]) => `<option value="${v}" ${S.layoutChoice === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>
      <div>${S.zones.map((z) => `<div class="kv" style="padding:0.3rem 0"><span><span class="dot" style="background:${z.color}"></span> ${esc(z.name)}</span><span class="muted">${fmtArea(z.areaM2)}</span></div>`).join('')}</div>
      <div class="wiz-actions"><button class="btn ghost" data-back>${ic('back', 17)} Back</button><button class="btn block" data-next>Next: sensors</button></div>
    </div>`;

  const stepSensors = () => `
    <div class="stack">
      <div><h2>Add sensors</h2><p class="muted">Place your real devices on the map, or start with virtual sensors to explore the twin immediately. You can add or change sensors later.</p></div>
      <div class="card stack">
        <b>Virtual demo sensors</b>
        <div class="row"><select id="f-nv"><option>4</option><option selected>6</option><option>9</option><option>12</option></select><button class="btn wheat" data-auto>Place automatically</button></div>
        <small>Simulated readings so you can try everything before hardware arrives.</small>
      </div>
      <div class="card stack">
        <b>My sensor modules</b>
        <button class="btn ${S.placing ? '' : 'ghost'}" data-place>${S.placing ? ic('check', 17) + ' Done placing' : ic('pin', 17) + ` ${tapWord} map to place a sensor`}</button>
        <small>Place each module where it is installed, then enter the serial number and claim code printed on its label.</small>
      </div>
      <div>${S.devices.length ? S.devices.map((d, i) => `
        <div class="sensor-row">
          <input data-dname="${i}" value="${esc(d.name)}" maxlength="60" style="padding:0.3rem 0.5rem;border:1px solid var(--line);border-radius:8px">
          <span class="badge ${d.type === 'virtual' ? 'warn' : 'ok'}">${d.type === 'virtual' ? 'virtual' : 'module'}</span>
          <button class="icon-btn" data-rm="${i}" aria-label="Remove sensor">${ic('x', 16)}</button>
        </div>
        ${d.type === 'physical' ? `<div class="grid-2" style="margin:0.1rem 0 0.7rem">
          <input data-dserial="${i}" value="${esc(d.serial)}" placeholder="Serial  AGT-7K3M-92QX" aria-label="Serial number of ${esc(d.name)}" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="24" style="padding:0.3rem 0.5rem;border:1px solid var(--line);border-radius:8px">
          <input data-dcode="${i}" value="${esc(d.claimCode)}" placeholder="Claim code  K7M2-9QXA" aria-label="Claim code of ${esc(d.name)}" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="16" style="padding:0.3rem 0.5rem;border:1px solid var(--line);border-radius:8px">
        </div>` : ''}`).join('') : '<p class="muted">No sensors yet. You need at least one to see data.</p>'}</div>
      <div class="wiz-actions"><button class="btn ghost" data-back>${ic('back', 17)} Back</button><button class="btn block" data-next ${S.devices.length ? '' : 'disabled'}>Next: review</button></div>
    </div>`;

  const stepReview = () => {
    const c = CROPS[S.crop];
    const phys = S.devices.filter((d) => d.type === 'physical').length;
    return `
    <div class="stack">
      <div><h2>Review &amp; create</h2><p class="muted">Check the moisture thresholds for ${esc(c.label)} – the twin uses them for alerts and advice.</p></div>
      <div class="grid-2">
        <div class="field"><label for="t-low">Dry below (%)</label><input id="t-low" type="number" min="1" max="99" value="${S.thresholds.moistureLow}"></div>
        <div class="field"><label for="t-high">Too wet above (%)</label><input id="t-high" type="number" min="2" max="100" value="${S.thresholds.moistureHigh}"></div>
      </div>
      <div class="card stack">
        <div class="kv"><span class="muted">Farm</span><b>${esc(S.name)}</b></div>
        <div class="kv"><span class="muted">Crop</span><b>${c.icon} ${esc(c.label)}</b></div>
        <div class="kv"><span class="muted">Area</span><b>${fmtArea(S.areaM2)}</b></div>
        <div class="kv"><span class="muted">Zones</span><b>${S.zones.length}</b></div>
        <div class="kv"><span class="muted">Sensors</span><b>${S.devices.length} (${phys} physical)</b></div>
      </div>
      <div id="reviewErr"></div>
      <div class="wiz-actions"><button class="btn ghost" data-back ${S.busy ? 'disabled' : ''}>← Back</button><button class="btn block" data-create ${S.busy ? 'disabled' : ''}>${S.busy ? 'Creating…' : 'Create my digital twin'}</button></div>
    </div>`;
  };

  // ---------------------------------------------------------------- bindings
  function bindStep() {
    const side = $('#wizSide');

    $$('[data-crop]', side).forEach((el) =>
      el.addEventListener('click', () => {
        S.crop = el.dataset.crop;
        S.thresholds = { moistureLow: CROPS[S.crop].low, moistureHigh: CROPS[S.crop].high };
        S.name = $('#f-name') ? $('#f-name').value : S.name;
        paintSide();
      })
    );

    const next = $('[data-next]', side);
    if (next) next.addEventListener('click', goNext);
    const back = $('[data-back]', side);
    if (back) back.addEventListener('click', () => go(S.step - 1));

    const d = $('[data-draw]', side);
    if (d) d.addEventListener('click', () => {
      if (S.boundary) { draw.deleteAll(); setBoundary(null); }
      draw.changeMode('draw_polygon');
      hint(tapWord === 'Tap' ? 'Tap the corners of your field. Tap the last corner again to finish.' : 'Click the corners of your field. Double-click to finish.');
    });
    const c = $('[data-clear]', side);
    if (c) c.addEventListener('click', () => { draw.deleteAll(); setBoundary(null); });

    const layout = $('#f-layout', side);
    if (layout) layout.addEventListener('change', () => { S.layoutChoice = layout.value; computeZones(); paintZones(); paintSide(); });

    const auto = $('[data-auto]', side);
    if (auto) auto.addEventListener('click', () => autoPlace(parseInt($('#f-nv').value, 10)));

    const place = $('[data-place]', side);
    if (place) place.addEventListener('click', () => {
      S.placing = !S.placing;
      map.getCanvas().style.cursor = S.placing ? 'crosshair' : '';
      // on phones the map sits below this panel
      if (S.placing) $('#wizMap').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      paintSide();
    });

    $$('[data-rm]', side).forEach((b) => b.addEventListener('click', () => { S.devices.splice(+b.dataset.rm, 1); paintMarkers(); paintSide(); }));
    $$('[data-dname]', side).forEach((i) => i.addEventListener('input', () => { S.devices[+i.dataset.dname].name = i.value; }));
    $$('[data-dserial]', side).forEach((i) => i.addEventListener('input', () => { S.devices[+i.dataset.dserial].serial = i.value; }));
    $$('[data-dcode]', side).forEach((i) => i.addEventListener('input', () => { S.devices[+i.dataset.dcode].claimCode = i.value; }));

    const create = $('[data-create]', side);
    if (create) create.addEventListener('click', createFarm);
  }

  function goNext() {
    if (S.step === 0) {
      S.name = $('#f-name').value.trim();
      S.soil = $('#f-soil').value;
      S.irrigation = $('#f-irr').value;
      S.sowingDate = $('#f-sow').value;
      if (S.name.length < 2) { toast('Please name your farm.', 'error'); return $('#f-name').focus(); }
    }
    if (S.step === 1 && (!S.boundary || areaWarning())) return;
    if (S.step === 3 && !S.devices.length) return;
    if (S.step === 3) {
      const i = S.devices.findIndex((d) => d.type === 'physical' && (!d.serial.trim() || !d.claimCode.trim()));
      if (i >= 0) return toast(`${S.devices[i].name}: enter the serial number and claim code from the module's label.`, 'error', 5000);
    }
    if (S.step === 4) return;
    go(S.step + 1);
  }

  function go(n) {
    S.step = Math.max(0, Math.min(STEPS.length - 1, n));
    S.placing = false;
    map.getCanvas().style.cursor = '';
    syncDrawMode();
    if (S.step === 2 && (!S.zones.length || S.zones.length === 0)) computeZones();
    if (S.step >= 2 && S.boundary && !S.zones.length) computeZones();
    paintZones();
    paintMarkers();
    if (S.boundary && S.step >= 1) {
      const [x0, y0, x1, y1] = turf.bbox(S.boundary);
      map.fitBounds([[x0, y0], [x1, y1]], { padding: 90, duration: 800, maxZoom: 19 });
    }
    paintSide();
  }

  async function createFarm() {
    const low = parseFloat($('#t-low').value);
    const high = parseFloat($('#t-high').value);
    const err = $('#reviewErr');
    if (!(low >= 1 && high <= 100 && low < high)) {
      err.innerHTML = '<div class="form-error">“Dry below” must be lower than “Too wet above”.</div>';
      return;
    }
    S.thresholds = { moistureLow: low, moistureHigh: high };
    S.busy = true;
    paintSide();

    try {
      const { farmId } = await api.post('/farms', {
        name: S.name,
        crop: S.crop,
        soil: S.soil,
        irrigation: S.irrigation,
        sowingDate: S.sowingDate,
        boundary: S.boundary,
        zoneLayout: S.layout,
        thresholds: S.thresholds,
      });

      try {
        await api.post(`/farms/${farmId}/devices`, { devices: S.devices });
      } catch (err) {
        // do not leave an empty farm behind: undo it so the problem can be fixed and the wizard retried
        await api.del(`/farms/${farmId}`).catch(() => {});
        throw err;
      }

      toast('Your digital twin is ready!', 'success');
      navigate(`/farm/${farmId}`);
    } catch (e) {
      console.error(e);
      S.busy = false;
      paintSide();
      const box = $('#reviewErr');
      if (box) box.innerHTML = `<div class="form-error">${esc(friendlyError(e))}</div>`;
    }
  }

  paintSide();

  return () => {
    markers.forEach((m) => m.remove());
    map.remove();
  };
}
