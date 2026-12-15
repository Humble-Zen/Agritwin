// FarmTwin: the single source of truth for one farm's digital twin.
// It owns geometry (zones, grid), the latest sensor state, model output and recommendations.
// Both 3D engines (Mapbox, Three.js) and every panel subscribe to it.

import {
  METRICS, createZones, buildGrid, assignCellsToZones, predictField, zoneStats,
  fieldHealth, buildRecommendations, autoLayout, statusOf,
} from './analytics.js';

const ONLINE_MS = 15 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;

export class FarmTwin {
  constructor(farm) {
    this.listeners = new Set();
    this.devices = [];
    this.latest = {};
    this.metric = 'moisture';
    this.setFarm(farm, false);
  }

  // ----------------------------------------------------------------- setup
  setFarm(farm, emit = true) {
    this.farm = farm;
    this.boundary =
      typeof farm.boundary === 'string' ? JSON.parse(farm.boundary) : farm.boundary;
    this.thresholds = farm.thresholds || { moistureLow: 22, moistureHigh: 40 };
    this.model = farm.model || { method: 'kriging', range: null, nugget: 0.1 };
    this.buildGeometry();
    this.recompute(emit);
  }

  buildGeometry() {
    const layout =
      this.farm.zoneLayout && this.farm.zoneLayout.rows
        ? this.farm.zoneLayout
        : autoLayout(this.boundary);
    this.layout = layout;
    this.zones = createZones(this.boundary, layout.rows, layout.cols);
    this.grid = assignCellsToZones(buildGrid(this.boundary, 34), this.zones);
  }

  setDevices(devices) {
    this.devices = devices;
    this.recompute();
  }

  setLatest(latest) {
    this.latest = latest || {};
    this.recompute();
  }

  setMetric(metric) {
    if (!METRICS[metric] || metric === this.metric) return;
    this.metric = metric;
    this.emit('metric');
  }

  // ----------------------------------------------------------------- compute
  /** Sensors with their latest reading and a connectivity status. */
  get sensors() {
    const now = Date.now();
    return this.devices
      .filter((d) => Number.isFinite(d.lng) && Number.isFinite(d.lat))
      .map((d) => {
        const r = this.latest[d.id] || null;
        const age = r && r.ts ? now - r.ts : Infinity;
        const status = age <= ONLINE_MS ? 'online' : age <= STALE_MS ? 'stale' : 'offline';
        return { ...d, reading: r, status, age };
      });
  }

  recompute(emit = true) {
    const sensors = this.sensors;
    this.preds = {};
    this.stats = {};

    Object.keys(METRICS).forEach((metric) => {
      const pts = sensors
        .filter((s) => s.reading && s.status !== 'offline' && Number.isFinite(s.reading[metric]))
        .map((s) => ({ lng: s.lng, lat: s.lat, value: s.reading[metric] }));

      const pred = pts.length ? predictField(pts, this.grid, this.model) : null;
      this.preds[metric] = pred;
      this.stats[metric] = zoneStats(this.zones, this.grid, pred);
    });

    this.health = fieldHealth(this.grid, this.preds.moisture, this.thresholds);
    this.recs = this.preds.moisture
      ? buildRecommendations({
          zones: this.zones,
          stats: this.stats.moisture,
          thresholds: this.thresholds,
          crop: this.farm.crop,
        })
      : [];

    if (emit) this.emit('data');
  }

  // ----------------------------------------------------------------- accessors
  get pred() {
    return this.preds[this.metric];
  }

  get zoneStatsNow() {
    return this.stats[this.metric];
  }

  zoneStatus(zoneIndex) {
    const s = this.stats.moisture[zoneIndex];
    return s && s.count ? statusOf(s.avg, this.thresholds) : 'unknown';
  }

  get hasData() {
    return !!this.pred;
  }

  /** Field-wide averages straight from sensors (not interpolated). */
  get sensorAverages() {
    const out = {};
    Object.keys(METRICS).forEach((m) => {
      const v = this.sensors
        .filter((s) => s.reading && s.status !== 'offline' && Number.isFinite(s.reading[m]))
        .map((s) => s.reading[m]);
      out[m] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    });
    return out;
  }

  // ----------------------------------------------------------------- events
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(kind, payload) {
    this.listeners.forEach((fn) => {
      try {
        fn(kind, payload, this);
      } catch (e) {
        console.error('[twin listener]', e);
      }
    });
  }
}
