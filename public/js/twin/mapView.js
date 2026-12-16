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

  flyToField(animate = true) {
    const [minLng, minLat, maxLng, maxLat] = turf.bbox(this.twin.boundary);
    this.map.fitBounds(
      [[minLng, minLat], [maxLng, maxLat]],
      { padding: { top: 60, bottom: 60, left: 60, right: 60 }, pitch: this.pitch(62), bearing: -20, duration: animate ? 1800 : 0, maxZoom: 19 }
    );
  }

  focusZone(zoneId) {
    const z = this.twin.zones.find((x) => x.id === zoneId);
    if (!z) return;
    const [x0, y0, x1, y1] = z.bbox;
    this.map.fitBounds([[x0, y0], [x1, y1]], { padding: 80, pitch: this.pitch(65), duration: 1200, maxZoom: 19.5 });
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
      this._pitchBefore = map.getPitch();
      map.easeTo({ pitch: 0, duration: 600 });
    } else {
      this.clearPreview();
      if (this._pitchBefore != null) map.easeTo({ pitch: this._pitchBefore, duration: 600 });
      this._pitchBefore = null;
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
