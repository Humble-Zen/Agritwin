// Virtual-sensor simulator.
// Gives the twin lifelike data for devices of type "virtual" (demo / pre-hardware phase).
// Runs in the browser while a farm dashboard is open and posts its readings to the server, which stores
// them exactly like readings from physical devices, so the rest of the system cannot tell the difference.
//
// Model per tick (one tick = `speed` simulated minutes):
//   moisture    drifts down with evaporation (faster when hot), gently relaxes toward a spatial baseline
//   irrigation  adds water to every sensor inside the irrigated zone (see irrigateZone)
//   rain        adds water everywhere
//   temperature diurnal sine wave + spatial offset;  humidity is inversely related to temperature

import { api } from '../api.js';
import { clamp } from './analytics.js';

const TICK_MS = 4000;
const HISTORY_EVERY_MS = 60000; // write a history sample at most once a minute per device

export class Simulator {
  /**
   * @param twin   FarmTwin
   * @param farmId string
   */
  constructor(twin, farmId) {
    this.twin = twin;
    this.farmId = farmId;
    this.speed = 15; // simulated minutes per tick
    this.timer = null;
    this.state = new Map(); // deviceId -> { moisture, base, lastHistory }
    this.simTime = Date.now();
    this.listeners = new Set();
    this.pending = [];       // queued water additions { zoneId | null, mm, at }
  }

  get running() {
    return !!this.timer;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
    this.emit();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.emit();
  }

  setSpeed(minutesPerTick) {
    this.speed = minutesPerTick;
    this.emit();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    this.listeners.forEach((fn) => fn(this));
  }

  /**
   * Spatially smooth "soil" baseline (wavelengths of ~100-300 m, so a field shows real patches:
   * sandy/dry ridges, heavy/wet pockets). Range roughly 17..43 %.
   */
  baseline(lng, lat) {
    const mx = lng * 111320 * Math.cos((lat * Math.PI) / 180);
    const my = lat * 110574;
    return 30 + 9 * Math.sin(mx / 70 + 1.3) * Math.cos(my / 90) + 4 * Math.sin(mx / 40 - my / 55);
  }

  /** Add water (mm of irrigation) to all virtual sensors inside a zone (null = whole field = rain). */
  irrigateZone(zoneId, mm) {
    this.pending.push({ zoneId, mm });
  }

  rain(mm = 12) {
    this.pending.push({ zoneId: null, mm });
  }

  // ------------------------------------------------------------------ tick
  async tick() {
    const twin = this.twin;
    const virtuals = twin.sensors.filter((s) => s.type === 'virtual');
    if (!virtuals.length) return;

    this.simTime += this.speed * 60000;
    const d = new Date(this.simTime);
    const hour = d.getHours() + d.getMinutes() / 60;
    const diurnal = Math.sin(((hour - 9) / 24) * 2 * Math.PI); // peak at 15:00

    const crop = twin.farm.crop;
    const rootDepth = { rice: 300, onion: 300, tomato: 400 }[crop] || 500;
    const water = this.pending.splice(0);

    const now = Date.now();
    const batch = [];

    virtuals.forEach((s) => {
      let st = this.state.get(s.id);
      if (!st) {
        const base = this.baseline(s.lng, s.lat);
        const seeded = s.reading && Number.isFinite(s.reading.moisture) ? s.reading.moisture : base;
        st = { moisture: seeded, base, lastHistory: 0, battery: 3.9 - Math.random() * 0.3 };
        this.state.set(s.id, st);
      }

      const temp = clamp(
        27 + 7 * diurnal + 1.2 * Math.sin(s.lng * 2200) + (Math.random() - 0.5) * 0.6,
        8, 48
      );
      const hum = clamp(82 - 1.7 * (temp - 20) + 3 * Math.cos(s.lat * 1800) + (Math.random() - 0.5) * 2, 15, 100);

      // evaporation: ~0.45 % per simulated hour at 25 C, scaling with temperature
      const evapPerMin = 0.005 * (0.4 + Math.max(0, temp - 10) / 25);
      let m = st.moisture - evapPerMin * this.speed;
      m += (st.base - m) * 0.003 * this.speed;                 // slow pull toward the local baseline
      m += (Math.random() - 0.5) * 0.25 * Math.sqrt(this.speed / 15);

      // water events (mm of water over the root zone -> % volumetric)
      if (water.length) {
        const zi = zoneOf(twin, s);
        const zoneId = zi >= 0 ? twin.zones[zi].id : null;
        water.forEach((w) => {
          if (w.zoneId === null || w.zoneId === zoneId) m += (w.mm / rootDepth) * 100;
        });
      }

      st.moisture = clamp(m, 4, 62);
      st.battery = Math.max(3.1, st.battery - 0.00002 * this.speed);

      const payload = {
        moisture: round(st.moisture),
        humidity: round(hum),
        temperature: round(temp),
        battery: round(st.battery, 2),
      };

      // every tick updates the "latest" value; a history sample is stored at most once a minute
      const history = now - st.lastHistory >= HISTORY_EVERY_MS;
      if (history) st.lastHistory = now;
      batch.push({ deviceId: s.id, payload, history });
    });

    try {
      await api.post(`/farms/${this.farmId}/simulate`, { readings: batch });
    } catch (err) {
      if (err.status !== 404) console.error('[simulator] write failed', err); // 404 = the farm was just deleted
      this.stop();
    }
  }
}

function zoneOf(twin, sensor) {
  // cheap point-in-zone using bbox pre-filter then turf
  const turf = globalThis.turf;
  const pt = turf.point([sensor.lng, sensor.lat]);
  for (let i = 0; i < twin.zones.length; i++) {
    const [x0, y0, x1, y1] = twin.zones[i].bbox;
    if (sensor.lng < x0 || sensor.lng > x1 || sensor.lat < y0 || sensor.lat > y1) continue;
    if (turf.booleanPointInPolygon(pt, twin.zones[i].feature)) return i;
  }
  return -1;
}

const round = (v, p = 1) => Math.round(v * 10 ** p) / 10 ** p;
