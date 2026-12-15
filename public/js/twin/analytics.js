// Geospatial analytics for the digital twin.
// Pure functions: no DOM, no network. Uses the global `turf` (loaded from CDN in the browser,
// assigned to globalThis in tests).

import { cropOf } from './crops.js';

const T = () => globalThis.turf;

// ---------------------------------------------------------------------------
// Metrics + colour ramps
// ---------------------------------------------------------------------------
export const METRICS = {
  moisture:    { label: 'Soil moisture',   short: 'Moisture',    unit: '%',  min: 10, max: 60 },
  humidity:    { label: 'Air humidity',    short: 'Humidity',    unit: '%',  min: 20, max: 100 },
  temperature: { label: 'Air temperature', short: 'Temperature', unit: '°C', min: 10, max: 45 },
};

const STOPS = {
  moisture:    [[10, '#a1551c'], [22, '#e0a526'], [32, '#8fc93a'], [42, '#2fb36d'], [55, '#1c8fd6']],
  humidity:    [[20, '#f2e3c6'], [45, '#9ecae1'], [65, '#4292c6'], [85, '#2171b5'], [100, '#08306b']],
  temperature: [[10, '#3b6fd8'], [20, '#3bb7c9'], [28, '#7cc76b'], [35, '#f2c94c'], [45, '#d64545']],
};

export const metricStops = (metric) => STOPS[metric] || STOPS.moisture;

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgb2hex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

export function colorAt(metric, value) {
  const stops = metricStops(metric);
  if (!Number.isFinite(value)) return '#888888';
  if (value <= stops[0][0]) return stops[0][1];
  if (value >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 1; i < stops.length; i++) {
    if (value <= stops[i][0]) {
      const [v0, c0] = stops[i - 1];
      const [v1, c1] = stops[i];
      const t = (value - v0) / (v1 - v0);
      const a = hex2rgb(c0);
      const b = hex2rgb(c1);
      return rgb2hex(a.map((x, k) => x + (b[k] - x) * t));
    }
  }
  return stops[stops.length - 1][1];
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const normalise = (metric, v) => {
  const m = METRICS[metric] || METRICS.moisture;
  return clamp((v - m.min) / (m.max - m.min), 0, 1);
};

// ---------------------------------------------------------------------------
// Local metric projection (good to <0.1 % for field-sized areas)
// ---------------------------------------------------------------------------
export function localProjector(lng0, lat0) {
  const mLat = 110574;
  const mLng = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return {
    mLng,
    mLat,
    lng0,
    lat0,
    toXY: (lng, lat) => ({ x: (lng - lng0) * mLng, y: (lat - lat0) * mLat }),
    toLngLat: (x, y) => ({ lng: lng0 + x / mLng, lat: lat0 + y / mLat }),
  };
}

// ---------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------
const ZONE_COLORS = [
  '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7', '#DDA0DD', '#98D8C8', '#F7DC6F',
  '#BB8FCE', '#F8A5C2', '#63CDDA', '#F19066', '#786FA6', '#CF6A87', '#3DC1D3', '#E15F41',
];

function zoneName(row, col, rows, cols, index) {
  const letter = index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
  let position;

  if (rows <= 3 && cols <= 3) {
    const v = rows === 1 ? '' : row === rows - 1 ? 'North' : row === 0 ? 'South' : 'Central';
    const h = cols === 1 ? '' : col === cols - 1 ? 'East' : col === 0 ? 'West' : 'Central';

    if (v === 'Central' && h === 'Central') position = 'Central';
    else if (v === 'Central') position = h;
    else if (h === 'Central') position = v;
    else position = [v, h].filter(Boolean).join(' ') || 'Whole field';
  } else {
    position = `Row ${rows - row}, Col ${col + 1}`;
  }
  return `Zone ${letter} – ${position}`;
}

/** Suggest rows/cols for a boundary ("auto" layout). */
export function autoLayout(boundary) {
  const turf = T();
  const area = turf.area(boundary);
  if (area > 100000) return { rows: 3, cols: 3 };
  if (area > 25000) {
    const [minLng, minLat, maxLng, maxLat] = turf.bbox(boundary);
    const w = turf.distance([minLng, minLat], [maxLng, minLat], { units: 'meters' });
    const h = turf.distance([minLng, minLat], [minLng, maxLat], { units: 'meters' });
    return w >= h ? { rows: 2, cols: 3 } : { rows: 3, cols: 2 };
  }
  return { rows: 2, cols: 2 };
}

/**
 * Split a boundary into rows x cols grid cells clipped to the boundary.
 * Zone A is the north-west cell; lettering runs west->east then north->south.
 */
export function createZones(boundary, rows, cols) {
  const turf = T();
  const [minLng, minLat, maxLng, maxLat] = turf.bbox(boundary);
  const cw = (maxLng - minLng) / cols;
  const ch = (maxLat - minLat) / rows;
  const zones = [];
  let index = 0;

  for (let row = rows - 1; row >= 0; row--) {
    for (let col = 0; col < cols; col++) {
      const x0 = minLng + col * cw;
      const x1 = x0 + cw;
      const y0 = minLat + row * ch;
      const y1 = y0 + ch;
      const cell = turf.polygon([[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]);

      let clipped = null;
      try {
        clipped = rows === 1 && cols === 1 ? boundary : turf.intersect(cell, boundary);
      } catch (e) {
        clipped = null;
      }
      if (!clipped || !clipped.geometry) continue;

      const feature = { type: 'Feature', properties: {}, geometry: clipped.geometry };
      const label = turf.pointOnFeature(feature).geometry.coordinates;

      zones.push({
        id: `z${index + 1}`,
        index,
        name: zoneName(row, col, rows, cols, index),
        row,
        col,
        feature,
        center: label, // [lng, lat], guaranteed to lie inside the zone
        areaM2: turf.area(feature),
        color: ZONE_COLORS[index % ZONE_COLORS.length],
        bbox: turf.bbox(feature),
      });
      index++;
    }
  }
  return zones;
}

export function zoneIndexFor(zones, lng, lat) {
  const turf = T();
  const pt = turf.point([lng, lat]);
  for (let i = 0; i < zones.length; i++) {
    if (turf.booleanPointInPolygon(pt, zones[i].feature)) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Prediction grid
// ---------------------------------------------------------------------------
/** Regular grid of square-ish cells (in metres) whose centres fall inside the boundary. */
export function buildGrid(boundary, across = 34) {
  const turf = T();
  const bbox = turf.bbox(boundary);
  const [minLng, minLat, maxLng, maxLat] = bbox;
  const proj = localProjector((minLng + maxLng) / 2, (minLat + maxLat) / 2);
  const widthM = (maxLng - minLng) * proj.mLng;
  const heightM = (maxLat - minLat) * proj.mLat;
  const cellM = Math.max(widthM, heightM) / across;
  const nx = Math.max(1, Math.ceil(widthM / cellM));
  const ny = Math.max(1, Math.ceil(heightM / cellM));
  const dLng = (maxLng - minLng) / nx;
  const dLat = (maxLat - minLat) / ny;

  const cells = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x0 = minLng + i * dLng;
      const y0 = minLat + j * dLat;
      const lng = x0 + dLng / 2;
      const lat = y0 + dLat / 2;
      if (turf.booleanPointInPolygon(turf.point([lng, lat]), boundary)) {
        cells.push({ i, j, lng, lat, bbox: [x0, y0, x0 + dLng, y0 + dLat], z: -1 });
      }
    }
  }

  if (cells.length === 0) {
    const lng = (minLng + maxLng) / 2;
    const lat = (minLat + maxLat) / 2;
    cells.push({ i: 0, j: 0, lng, lat, bbox, z: -1 });
  }

  return { cells, nx, ny, cellM, bbox, proj, widthM, heightM };
}

/** Tag every grid cell with the index of the zone that contains it. */
export function assignCellsToZones(grid, zones) {
  const turf = T();
  grid.cells.forEach((cell) => {
    const pt = turf.point([cell.lng, cell.lat]);
    let found = -1;
    for (let i = 0; i < zones.length; i++) {
      if (turf.booleanPointInPolygon(pt, zones[i].feature)) {
        found = i;
        break;
      }
    }
    if (found === -1 && zones.length) {
      // On a shared edge or just outside after clipping: use the nearest zone centre.
      let best = Infinity;
      zones.forEach((z, i) => {
        const d = (z.center[0] - cell.lng) ** 2 + (z.center[1] - cell.lat) ** 2;
        if (d < best) {
          best = d;
          found = i;
        }
      });
    }
    cell.z = found;
  });
  return grid;
}

// ---------------------------------------------------------------------------
// Interpolation: ordinary kriging (exponential variogram) and IDW
// ---------------------------------------------------------------------------
function invert(A) {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);

  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];

    const piv = M[c][c];
    for (let k = 0; k < 2 * n; k++) M[c][k] /= piv;

    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (!f) continue;
      for (let k = 0; k < 2 * n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row) => row.slice(n));
}

/** Inverse-distance weighting. points: [{x,y,v}], targets: [{x,y}] (metres). */
export function idwPredict(points, targets, opts = {}) {
  const power = opts.power ?? 2;
  const range = Math.max(10, opts.range || 100);
  const values = new Float32Array(targets.length);
  const uncertainty = new Float32Array(targets.length);

  targets.forEach((t, k) => {
    let num = 0;
    let den = 0;
    let dMin = Infinity;
    for (const p of points) {
      const d = Math.hypot(t.x - p.x, t.y - p.y);
      dMin = Math.min(dMin, d);
      if (d < 1e-6) {
        num = p.v;
        den = 1;
        break;
      }
      const w = 1 / Math.pow(d, power);
      num += w * p.v;
      den += w;
    }
    values[k] = den ? num / den : NaN;
    uncertainty[k] = clamp(1 - Math.exp(-dMin / range), 0, 1);
  });
  return { values, uncertainty };
}

/**
 * Ordinary kriging with an exponential variogram.
 * points: [{x,y,v}], targets: [{x,y}] in metres.
 * opts: { range (m), nugget (0..0.9, fraction of sill) }
 * Returns { values, uncertainty } where uncertainty = sqrt(kriging variance / sill), clamped to 0..1.
 */
export function krigingPredict(points, targets, opts = {}) {
  const n = points.length;
  if (n === 0) return null;

  const range = Math.max(10, opts.range || 100);

  if (n === 1) {
    return {
      values: new Float32Array(targets.length).fill(points[0].v),
      uncertainty: Float32Array.from(targets, (t) =>
        clamp(1 - Math.exp(-Math.hypot(t.x - points[0].x, t.y - points[0].y) / range), 0, 1)
      ),
    };
  }

  const mean = points.reduce((s, p) => s + p.v, 0) / n;
  const variance = points.reduce((s, p) => s + (p.v - mean) ** 2, 0) / n;
  const sill = Math.max(variance, 1);
  const nugget = clamp(opts.nugget ?? 0.1, 0, 0.9) * sill;
  const gamma = (h) => (h <= 0 ? 0 : nugget + (sill - nugget) * (1 - Math.exp((-3 * h) / range)));

  const A = Array.from({ length: n + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      A[i][j] = i === j ? 0 : gamma(Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y));
    }
    A[i][n] = 1;
    A[n][i] = 1;
  }

  const Ai = invert(A);
  if (!Ai) return idwPredict(points, targets, opts); // duplicate/collinear sensors

  const vMin = Math.min(...points.map((p) => p.v));
  const vMax = Math.max(...points.map((p) => p.v));
  const pad = 0.25 * (vMax - vMin || 1);

  const values = new Float32Array(targets.length);
  const uncertainty = new Float32Array(targets.length);
  const b = new Array(n + 1);

  targets.forEach((t, k) => {
    for (let i = 0; i < n; i++) b[i] = gamma(Math.hypot(t.x - points[i].x, t.y - points[i].y));
    b[n] = 1;

    let pred = 0;
    let varK = 0;
    for (let i = 0; i <= n; i++) {
      let w = 0;
      for (let j = 0; j <= n; j++) w += Ai[i][j] * b[j];
      if (i < n) {
        pred += w * points[i].v;
        varK += w * b[i];
      } else {
        varK += w; // Lagrange multiplier
      }
    }
    values[k] = clamp(pred, vMin - pad, vMax + pad);
    uncertainty[k] = clamp(Math.sqrt(Math.max(varK, 0) / sill), 0, 1);
  });

  return { values, uncertainty };
}

/** Default spatial range for the variogram: ~60 % of the longest field dimension. */
export function autoRange(grid) {
  return clamp(0.6 * Math.max(grid.widthM, grid.heightM), 30, 400);
}

/**
 * Predict a metric over the whole grid.
 * sensors: [{lng, lat, value}]
 * model:   { method: 'kriging' | 'idw', range: number|null, nugget: number }
 */
export function predictField(sensors, grid, model = {}) {
  const pts = sensors
    .filter((s) => Number.isFinite(s.value))
    .map((s) => ({ ...grid.proj.toXY(s.lng, s.lat), v: s.value }));
  if (pts.length === 0) return null;

  const targets = grid.cells.map((c) => grid.proj.toXY(c.lng, c.lat));
  const opts = { range: model.range || autoRange(grid), nugget: model.nugget ?? 0.1 };

  return model.method === 'idw' ? idwPredict(pts, targets, opts) : krigingPredict(pts, targets, opts);
}

// ---------------------------------------------------------------------------
// Zone statistics, field health, recommendations
// ---------------------------------------------------------------------------
export function zoneStats(zones, grid, pred) {
  return zones.map((zone, zi) => {
    let count = 0;
    let sum = 0;
    let unc = 0;
    let min = Infinity;
    let max = -Infinity;

    if (pred) {
      grid.cells.forEach((cell, k) => {
        if (cell.z !== zi) return;
        const v = pred.values[k];
        if (!Number.isFinite(v)) return;
        count++;
        sum += v;
        unc += pred.uncertainty[k];
        if (v < min) min = v;
        if (v > max) max = v;
      });
    }

    return count
      ? { zoneId: zone.id, count, avg: sum / count, min, max, confidence: clamp(1 - unc / count, 0, 1) }
      : { zoneId: zone.id, count: 0, avg: null, min: null, max: null, confidence: null };
  });
}

export function statusOf(value, th) {
  if (!Number.isFinite(value)) return 'unknown';
  if (value < th.moistureLow) return 'dry';
  if (value > th.moistureHigh) return 'wet';
  return 'optimal';
}

/** Share of the field (by grid cells) that is dry / optimal / wet, plus a 0-100 health score. */
export function fieldHealth(grid, pred, th) {
  if (!pred) return null;
  const c = { dry: 0, optimal: 0, wet: 0 };
  let n = 0;
  let sum = 0;
  pred.values.forEach((v) => {
    if (!Number.isFinite(v)) return;
    c[statusOf(v, th)]++;
    sum += v;
    n++;
  });
  if (!n) return null;
  const pct = (x) => Math.round((100 * x) / n);
  return {
    score: pct(c.optimal),
    dry: pct(c.dry),
    optimal: pct(c.optimal),
    wet: pct(c.wet),
    avg: sum / n,
  };
}

/**
 * Irrigation advice from soil moisture (root-zone water balance):
 *   depth (mm) = (target% - current%) / 100 * rootDepth(mm)
 *   volume (L) = depth(mm) * area(m2)          (1 mm over 1 m2 = 1 L)
 */
export function buildRecommendations({ zones, stats, thresholds, crop }) {
  const c = cropOf(crop);
  const low = thresholds.moistureLow;
  const high = thresholds.moistureHigh;
  const target = low + 0.6 * (high - low);
  const recs = [];

  zones.forEach((zone, i) => {
    const s = stats[i];
    if (!s || s.count === 0) {
      recs.push({
        zoneId: zone.id, type: 'sensor', severity: 'info',
        title: `No data for ${zone.name}`,
        detail: 'Place a sensor in this zone (or raise grid detail) so it can be monitored.',
      });
      return;
    }

    if (s.avg < low) {
      const depthMm = ((target - s.avg) / 100) * c.rootDepthMm;
      const liters = Math.round(depthMm * zone.areaM2);
      recs.push({
        zoneId: zone.id, type: 'irrigate',
        severity: s.avg < low - 5 ? 'critical' : 'warning',
        title: `Irrigate ${zone.name}`,
        detail: `Average moisture ${s.avg.toFixed(1)}% is below the ${low}% threshold. About ${depthMm.toFixed(1)} mm (~${(liters / 1000).toFixed(1)} kL) brings it to ${target.toFixed(0)}%.`,
        depthMm, liters,
      });
    } else if (s.avg > high) {
      recs.push({
        zoneId: zone.id, type: 'hold', severity: 'info',
        title: `Hold irrigation in ${zone.name}`,
        detail: `Average moisture ${s.avg.toFixed(1)}% is above ${high}%. Pause irrigation and check drainage.`,
      });
    }

    if (s.confidence !== null && s.confidence < 0.45) {
      recs.push({
        zoneId: zone.id, type: 'sensor', severity: 'info',
        title: `Low confidence in ${zone.name}`,
        detail: `Prediction confidence is ${(s.confidence * 100).toFixed(0)}%. A sensor closer to this zone would sharpen the twin.`,
      });
    }
  });

  const order = { critical: 0, warning: 1, info: 2 };
  return recs.sort((a, b) => order[a.severity] - order[b.severity]);
}
