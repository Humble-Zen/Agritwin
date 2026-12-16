// Mapbox GL 3D view: satellite imagery draped over real terrain (DEM), with the twin's
// prediction surface and zones extruded on top and sensors as 3D markers.
//
// API:  const v = new MapTwinView(container, twin, { token, onZoneClick, onSensorClick });
//       v.update(kind)  v.setLayers({...})  v.flyToField()  v.setRotate(bool)  v.destroy()

import { METRICS, colorAt, normalise } from './analytics.js';

const STYLE = 'mapbox://styles/mapbox/satellite-streets-v12';
const HEIGHT_M = 22; // extrusion height of a "full" value (metres, before exaggeration)
// The pin's "foot" is the centre of its ground ring, ~4px above the element's bottom edge.
// Shifting the marker down by that much makes the ring sit exactly on the sensor's coordinate.
const PIN_OFFSET = [0, 4];
const PIN_HTML = '<div class="pin-head"><span class="pin-val"></span></div><div class="pin-stem"></div><div class="pin-ring"></div>';
const isTouch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

export class MapTwinView {
  constructor(container, twin, opts = {}) {
    this.twin = twin;
    this.opts = opts;
    this.layers = { surface: true, zones: true, sensors: true, labels: true };
    this.markers = new Map();
    this.ready = false;
    this.rotating = false;
    this.exaggeration = 1.4;
    this.placing = false;
    this.preview = null;
    const touch = isTouch();

    mapboxgl.accessToken = opts.token;
    const [minLng, minLat, maxLng, maxLat] = turf.bbox(twin.boundary);

    this.map = new mapboxgl.Map({
      container,
      style: STYLE,
      center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
      zoom: 16,
      pitch: 62,
      bearing: -20,
      antialias: !touch, // MSAA is costly on phones; the satellite style looks fine without it
      maxPitch: 80,
    });
    // Phones pinch to zoom, so only the compass (tap to reset north / pitch) is shown there.
    this.map.addControl(new mapboxgl.NavigationControl({ visualizePitch: true, showZoom: !touch }), 'top-right');
    this.map.addControl(new mapboxgl.ScaleControl({ unit: 'metric' }), 'bottom-left');

    this.map.on('style.load', () => this.setup());
    this.map.on('error', (e) => console.warn('[mapbox]', e && e.error && e.error.message));
  }

  // ------------------------------------------------------------- setup
  setup() {
    const map = this.map;

    // Real terrain
    if (!map.getSource('mapbox-dem')) {
      map.addSource('mapbox-dem', {
        type: 'raster-dem',
        url: 'mapbox://mapbox.mapbox-terrain-dem-v1',
        tileSize: 512,
        maxzoom: 14,
      });
    }
    map.setTerrain({ source: 'mapbox-dem', exaggeration: this.exaggeration });

    // Atmosphere
    if (!map.getLayer('sky')) {
      map.addLayer({
        id: 'sky',
        type: 'sky',
        paint: {
          'sky-type': 'atmosphere',
          'sky-atmosphere-sun': [0.0, 70.0],
          'sky-atmosphere-sun-intensity': 12,
        },
      });
    }

    // Sources
    map.addSource('field', { type: 'geojson', data: this.twin.boundary });
    map.addSource('zones', { type: 'geojson', data: empty() });
    map.addSource('cells', { type: 'geojson', data: empty() });
    map.addSource('zone-labels', { type: 'geojson', data: empty() });

    // Field outline (drawn first so extrusions sit on top)
    map.addLayer({
      id: 'field-outline-glow',
      type: 'line',
      source: 'field',
      paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.25, 'line-blur': 4 },
    });
    map.addLayer({
      id: 'field-outline',
      type: 'line',
      source: 'field',
      paint: { 'line-color': '#ffffff', 'line-width': 2.5 },
    });

    // Zone tint (flat, draped on terrain)
    map.addLayer({
      id: 'zones-fill',
      type: 'fill',
      source: 'zones',
      paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.16 },
    });
    map.addLayer({
      id: 'zones-line',
      type: 'line',
      source: 'zones',
      paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-dasharray': [2, 1.5] },
    });

    // Prediction surface: one extruded column per grid cell
    map.addLayer({
      id: 'cells-3d',
      type: 'fill-extrusion',
      source: 'cells',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': ['get', 'h'],
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.82,
        'fill-extrusion-vertical-gradient': true,
      },
    });

    map.addLayer({
      id: 'zone-labels',
      type: 'symbol',
      source: 'zone-labels',
      layout: {
        'text-field': ['get', 'label'],
        'text-font': ['DIN Pro Bold', 'Arial Unicode MS Bold'],
        'text-size': 13,
        'text-allow-overlap': true,
        'text-anchor': 'center',
        'text-line-height': 1.25,
      },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(10,30,20,0.9)', 'text-halo-width': 1.8 },
    });

    // Interactions
    map.on('click', 'zones-fill', (e) => {
      if (this.placing) return; // a tap while placing a sensor is for the sensor, not the zone
      const f = e.features && e.features[0];
      if (f && this.opts.onZoneClick) this.opts.onZoneClick(f.properties.id);
    });
    map.on('mouseenter', 'zones-fill', () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', 'zones-fill', () => (map.getCanvas().style.cursor = ''));

    this.ready = true;
    this.update('data');
    this.flyToField(false);
    // When the terrain (DEM) tiles arrive, Mapbox keeps the camera where it is and recomputes the
    // centre on the raised ground; with a 62° tilt that pushed the field to the bottom edge (or off
    // a short phone map). Frame it again once the map has settled, unless the user already moved it.
    let userMoved = false;
    const moved = (e) => { if (e.originalEvent) userMoved = true; };
    map.on('movestart', moved);
    map.once('idle', () => {
      map.off('movestart', moved);
      if (!userMoved && !this.placing) this.flyToField(false);
    });
    this.applyLayerVisibility();
  }

  // ------------------------------------------------------------- data -> layers
  update(kind) {
    if (!this.ready) return;
    const t = this.twin;
    const metric = t.metric;
    const pred = t.pred;
    const stats = t.zoneStatsNow;
    const unit = METRICS[metric].unit;

    // zones (static geometry + tint)
    this.map.getSource('zones').setData({
      type: 'FeatureCollection',
      features: t.zones.map((z, i) => ({
        type: 'Feature',
        geometry: z.feature.geometry,
        properties: { id: z.id, color: stats[i] && stats[i].count ? colorAt(metric, stats[i].avg) : z.color },
      })),
    });

    // labels with averages
    this.map.getSource('zone-labels').setData({
      type: 'FeatureCollection',
      features: t.zones.map((z, i) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: z.center },
        properties: {
          label: stats[i] && stats[i].count ? `${shortName(z.name)}\n${stats[i].avg.toFixed(1)}${unit}` : shortName(z.name),
        },
      })),
    });

    // surface columns
    const features = [];
    if (pred) {
      t.grid.cells.forEach((c, k) => {
        const v = pred.values[k];
        if (!Number.isFinite(v)) return;
        const [x0, y0, x1, y1] = c.bbox;
        // shrink slightly so the cells read as a tiled surface with hairline gaps
        const gx = (x1 - x0) * 0.03;
        const gy = (y1 - y0) * 0.03;
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [[
              [x0 + gx, y0 + gy], [x1 - gx, y0 + gy], [x1 - gx, y1 - gy], [x0 + gx, y1 - gy], [x0 + gx, y0 + gy],
            ]],
          },
          properties: { color: colorAt(metric, v), h: 1 + normalise(metric, v) * HEIGHT_M },
        });
      });
    }
    this.map.getSource('cells').setData({ type: 'FeatureCollection', features });

    this.syncMarkers();
  }

  // ------------------------------------------------------------- sensors
  syncMarkers() {
    const t = this.twin;
    const metric = t.metric;
    const unit = METRICS[metric].unit;
    const seen = new Set();

    t.sensors.forEach((s) => {
      seen.add(s.id);
      let m = this.markers.get(s.id);
      if (m) m.marker.setLngLat([s.lng, s.lat]); // keep in step if the device was moved
      if (!m) {
        const el = document.createElement('div');
        el.className = 'sensor-pin';
        el.innerHTML = PIN_HTML;
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.placing) return;
          if (this.opts.onSensorClick) this.opts.onSensorClick(s.id);
        });
        const marker = new mapboxgl.Marker({ element: el, anchor: 'bottom', offset: PIN_OFFSET }).setLngLat([s.lng, s.lat]).addTo(this.map);
        m = { marker, el };
        this.markers.set(s.id, m);
      }
      const v = s.reading ? s.reading[metric] : null;
      m.el.dataset.status = s.status;
      m.el.title = `${s.name} • ${s.status}`;
      m.el.querySelector('.pin-val').textContent = Number.isFinite(v) ? `${v.toFixed(0)}${unit === '%' ? '' : '°'}` : '–';
      m.el.style.setProperty('--pin', Number.isFinite(v) ? colorAt(metric, v) : '#888');
      m.el.style.display = this.layers.sensors ? '' : 'none';
    });

    for (const [id, m] of this.markers) {
      if (!seen.has(id)) {
        m.marker.remove();
        this.markers.delete(id);
      }
    }
  }

  // ------------------------------------------------------------- controls
  setLayers(patch) {
    Object.assign(this.layers, patch);
    this.applyLayerVisibility();
    this.syncMarkers();
  }

  applyLayerVisibility() {
    if (!this.ready) return;
    const vis = (on) => (on ? 'visible' : 'none');
    // the columns hide the ground while a sensor is being placed, so a tap lands where it looks like it does
    this.map.setLayoutProperty('cells-3d', 'visibility', vis(this.layers.surface && !this.placing));
    this.map.setLayoutProperty('zones-fill', 'visibility', vis(this.layers.zones));
    this.map.setLayoutProperty('zones-line', 'visibility', vis(this.layers.zones));
    this.map.setLayoutProperty('zone-labels', 'visibility', vis(this.layers.labels));
  }

  setExaggeration(v) {
    this.exaggeration = v;
    if (this.ready) this.map.setTerrain({ source: 'mapbox-dem', exaggeration: v });
  }

  /**
   * Centre and zoom that fit `coords` ([lng, lat] pairs) inside the map, seen from straight above,
   * leaving padX / padY pixels free on each side. Computed here rather than with map.fitBounds(),
   * which with 3D terrain zoomed out ~2.5 levels too far (a 270 m field filled a sliver of a phone screen).
   */
  fitCamera(coords, { padX = 40, padY = 60, bearing = this.map.getBearing(), maxZoom = 19 } = {}) {
    const lngs = coords.map((c) => c[0]);
    const lats = coords.map((c) => c[1]);
    const lng0 = (Math.min(...lngs) + Math.max(...lngs)) / 2;
    const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
    const cosLat = Math.cos((lat0 * Math.PI) / 180);
    const b = (bearing * Math.PI) / 180;
    // half-extents in metres along the screen's right and up axes (the map is rotated by `bearing`)
    let right = 1;
    let up = 1;
    for (const [lng, lat] of coords) {
      const e = (lng - lng0) * 111320 * cosLat;
      const n = (lat - lat0) * 110540;
      right = Math.max(right, Math.abs(e * Math.cos(b) - n * Math.sin(b)));
      up = Math.max(up, Math.abs(e * Math.sin(b) + n * Math.cos(b)));
    }
    const el = this.map.getContainer();
    const w = Math.max(60, el.clientWidth - 2 * padX);
    const h = Math.max(60, el.clientHeight - 2 * padY);
    const metresPerPx = Math.max((2 * right) / w, (2 * up) / h);
    const zoom = Math.log2((78271.517 * cosLat) / metresPerPx); // 512 px tiles: 78271.517 m/px at zoom 0
    return { center: [lng0, lat0], zoom: Math.min(maxZoom, zoom) };
  }

  /** Padding that scales down on small (phone) maps instead of eating most of the view. */
  pad(maxX, maxY) {
    const el = this.map.getContainer();
    return { padX: Math.round(Math.min(maxX, el.clientWidth * 0.08)), padY: Math.round(Math.min(maxY, el.clientHeight * 0.14)) };
  }

  flyToField(animate = true) {
    const bearing = this.placing ? this.map.getBearing() : -20;
    const cam = this.fitCamera(turf.coordAll(this.twin.boundary), { ...this.pad(60, 60), bearing });
    // a tilted camera foreshortens the far half but enlarges the near half: back off a little
    const view = { center: cam.center, zoom: this.placing ? cam.zoom : cam.zoom - 0.3, pitch: this.pitch(62), bearing };
    if (animate) this.map.flyTo({ ...view, duration: 1800 });
    else this.map.jumpTo(view);
  }

  focusZone(zoneId) {
    const z = this.twin.zones.find((x) => x.id === zoneId);
    if (!z) return;
    const [x0, y0, x1, y1] = z.bbox;
    const cam = this.fitCamera([[x0, y0], [x1, y1], [x0, y1], [x1, y0]], { ...this.pad(80, 80), maxZoom: 19.5 });
    this.map.easeTo({ center: cam.center, zoom: this.placing ? cam.zoom : cam.zoom - 0.3, pitch: this.pitch(65), duration: 1200 });
  }

  focusSensor(id) {
    const s = this.twin.sensors.find((x) => x.id === id);
    if (s) this.map.flyTo({ center: [s.lng, s.lat], zoom: 19, pitch: this.pitch(65), duration: 1200 });
  }

  /** Camera pitch to use: straight down while placing a sensor, otherwise the requested tilt. */
  pitch(p) {
    return this.placing ? 0 : p;
  }

  // ------------------------------------------------------------- sensor placement
  /**
   * Placement mode: top-down camera, extrusions hidden, zone/sensor clicks ignored.
   * With terrain and a tilted camera the tapped ground point is hard to judge, and the
   * 3D columns sit in front of the ground, so a tap "on" a column landed behind it.
   */
  setPlacing(on) {
    on = !!on;
    if (on === this.placing) return;
    this.placing = on;
    const map = this.map;
    map.getContainer().classList.toggle('is-placing', on);
    map.getCanvas().style.cursor = on ? 'crosshair' : '';
    if (on) {
      this._resumeRotate = this.rotating;
      this.setRotate(false);
      // Frame the whole field from straight above. Only flattening the pitch is not enough: in a
      // tilted view the screen centre lies beyond the field, so after flattening the field could
      // be entirely off-screen on a short phone map and every tap was "outside the field".
      this._camBefore = { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
      const el = map.getContainer();
      const cam = this.fitCamera(turf.coordAll(this.twin.boundary), {
        // room for the placement bar on top and the legend at the bottom
        padX: Math.round(Math.min(40, el.clientWidth * 0.08)),
        padY: Math.round(Math.min(90, el.clientHeight * 0.24)),
        bearing: map.getBearing(),
      });
      map.easeTo({ center: cam.center, zoom: cam.zoom, pitch: 0, bearing: map.getBearing(), duration: 700 });
    } else {
      this.clearPreview();
      if (this._camBefore) map.easeTo({ ...this._camBefore, duration: 700 });
      this._camBefore = null;
      if (this._resumeRotate) this.setRotate(true);
      this._resumeRotate = false;
    }
    this.applyLayerVisibility();
  }

  /** Shows (or moves) a draggable pin where the new sensor will go. onMove(lngLat) fires after a drag. */
  setPreview(lngLat, onMove) {
    if (onMove) this._onPreviewMove = onMove;
    if (this.preview) {
      this.preview.setLngLat(lngLat);
      return;
    }
    const el = document.createElement('div');
    el.className = 'sensor-pin preview';
    el.innerHTML = PIN_HTML;
    el.querySelector('.pin-val').textContent = '+';
    el.addEventListener('click', (e) => e.stopPropagation());
    this.preview = new mapboxgl.Marker({ element: el, anchor: 'bottom', offset: PIN_OFFSET, draggable: true })
      .setLngLat(lngLat)
      .addTo(this.map);
    this.preview.on('dragend', () => {
      if (this._onPreviewMove && this.preview) this._onPreviewMove(this.preview.getLngLat());
    });
  }

  clearPreview() {
    if (this.preview) this.preview.remove();
    this.preview = null;
    this._onPreviewMove = null;
  }

  setRotate(on) {
    this.rotating = on;
    if (!on) return;
    const spin = () => {
      if (!this.rotating) return;
      this.map.setBearing((this.map.getBearing() + 0.12) % 360);
      this._raf = requestAnimationFrame(spin);
    };
    cancelAnimationFrame(this._raf);
    spin();
  }

  resize() {
    this.map.resize();
  }

  destroy() {
    this.rotating = false;
    cancelAnimationFrame(this._raf);
    this.clearPreview();
    this.markers.forEach((m) => m.marker.remove());
    this.markers.clear();
    this.map.remove();
  }
}

const empty = () => ({ type: 'FeatureCollection', features: [] });
// "Zone A – North West" -> "A · North West"
const shortName = (n) => n.replace(/^Zone\s+/, '').replace(' – ', ' · ');
