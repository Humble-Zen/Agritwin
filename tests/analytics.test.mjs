// Unit tests for public/js/twin/analytics.js (run: npm test)
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.turf = require('@turf/turf');

const A = await import('../public/js/twin/analytics.js');

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}\n       ${e.message}`);
    process.exitCode = 1;
  }
};

// A ~200 m x 150 m field near Pune
const boundary = turf.polygon([[
  [73.8500, 18.5200], [73.8520, 18.5200], [73.8520, 18.5214], [73.8500, 18.5214], [73.8500, 18.5200],
]]);

console.log('analytics.js');

test('colorAt interpolates and clamps', () => {
  assert.equal(A.colorAt('moisture', 0), '#a1551c');
  assert.equal(A.colorAt('moisture', 100), '#1c8fd6');
  assert.match(A.colorAt('moisture', 27), /^#[0-9a-f]{6}$/);
});

test('autoLayout scales with area', () => {
  const l = A.autoLayout(boundary);
  assert.ok(l.rows >= 2 && l.cols >= 2);
});

test('createZones covers the whole boundary without overlap', () => {
  const zones = A.createZones(boundary, 2, 3);
  assert.equal(zones.length, 6);
  const total = zones.reduce((s, z) => s + z.areaM2, 0);
  const field = turf.area(boundary);
  assert.ok(Math.abs(total - field) / field < 0.01, `area mismatch ${total} vs ${field}`);
  assert.match(zones[0].name, /^Zone A – North West$/);
  assert.match(zones[5].name, /^Zone F – South East$/);
  zones.forEach((z) => assert.ok(turf.booleanPointInPolygon(turf.point(z.center), z.feature)));
});

test('zone names for 3x3 include Central', () => {
  const names = A.createZones(boundary, 3, 3).map((z) => z.name);
  assert.ok(names.some((n) => n.endsWith('– Central')));
  assert.equal(new Set(names).size, 9);
});

test('buildGrid + assignCellsToZones tag every cell', () => {
  const zones = A.createZones(boundary, 2, 2);
  const grid = A.assignCellsToZones(A.buildGrid(boundary, 30), zones);
  assert.ok(grid.cells.length > 300);
  grid.cells.forEach((c) => assert.ok(c.z >= 0 && c.z < 4));
});

test('kriging reproduces sensor values exactly at sensor locations', () => {
  const pts = [
    { x: 0, y: 0, v: 20 }, { x: 100, y: 0, v: 40 }, { x: 0, y: 100, v: 30 }, { x: 100, y: 100, v: 25 },
  ];
  const r = A.krigingPredict(pts, pts.map((p) => ({ x: p.x, y: p.y })), { range: 120, nugget: 0.1 });
  pts.forEach((p, i) => assert.ok(Math.abs(r.values[i] - p.v) < 0.01, `value ${r.values[i]} vs ${p.v}`));
  r.uncertainty.forEach((u) => assert.ok(u < 0.05, `uncertainty at sensor should be ~0, got ${u}`));
});

test('kriging stays within data range (+ padding) and uncertainty grows with distance', () => {
  const pts = [{ x: 0, y: 0, v: 20 }, { x: 100, y: 0, v: 40 }, { x: 50, y: 80, v: 30 }];
  const near = { x: 5, y: 5 };
  const far = { x: 900, y: 900 };
  const r = A.krigingPredict(pts, [near, far], { range: 100, nugget: 0.1 });
  assert.ok(r.values[0] >= 15 && r.values[0] <= 45);
  assert.ok(r.uncertainty[1] > r.uncertainty[0]);
});

test('kriging works with 1 and 2 sensors and falls back for duplicates', () => {
  const one = A.krigingPredict([{ x: 0, y: 0, v: 33 }], [{ x: 10, y: 10 }], { range: 100 });
  assert.equal(Math.round(one.values[0]), 33);
  const two = A.krigingPredict([{ x: 0, y: 0, v: 20 }, { x: 100, y: 0, v: 40 }], [{ x: 50, y: 0 }], { range: 100 });
  assert.ok(Number.isFinite(two.values[0]));
  const dup = A.krigingPredict([{ x: 0, y: 0, v: 20 }, { x: 0, y: 0, v: 40 }, { x: 50, y: 50, v: 30 }], [{ x: 10, y: 10 }], { range: 100 });
  assert.ok(Number.isFinite(dup.values[0]));
});

test('predictField end-to-end + zoneStats + fieldHealth', () => {
  const zones = A.createZones(boundary, 2, 2);
  const grid = A.assignCellsToZones(A.buildGrid(boundary, 30), zones);
  // dry west side, wet east side
  const sensors = [
    { lng: 73.8503, lat: 18.5203, value: 15 }, { lng: 73.8503, lat: 18.5211, value: 16 },
    { lng: 73.8517, lat: 18.5203, value: 45 }, { lng: 73.8517, lat: 18.5211, value: 44 },
  ];
  const pred = A.predictField(sensors, grid, { method: 'kriging', range: null, nugget: 0.1 });
  assert.equal(pred.values.length, grid.cells.length);

  const stats = A.zoneStats(zones, grid, pred);
  const west = stats.filter((_, i) => zones[i].col === 0);
  const east = stats.filter((_, i) => zones[i].col === 1);
  west.forEach((w) => east.forEach((e) => assert.ok(w.avg < e.avg, 'west should be drier than east')));

  const th = { moistureLow: 22, moistureHigh: 40 };
  const h = A.fieldHealth(grid, pred, th);
  // Kriging relaxes toward the field mean between sensors, so extremes are localised near them.
  assert.ok(h.dry > 0 && h.wet > 0 && h.optimal > 50, JSON.stringify(h));
  assert.ok(h.dry + h.optimal + h.wet >= 98 && h.dry + h.optimal + h.wet <= 102);

  const idw = A.predictField(sensors, grid, { method: 'idw' });
  assert.equal(idw.values.length, grid.cells.length);
});

test('buildRecommendations computes irrigation volume from root-zone balance', () => {
  const zones = A.createZones(boundary, 1, 2);
  const th = { moistureLow: 22, moistureHigh: 40 };
  const stats = [
    { zoneId: 'z1', count: 50, avg: 15, min: 12, max: 18, confidence: 0.9 },
    { zoneId: 'z2', count: 50, avg: 30, min: 28, max: 33, confidence: 0.9 },
  ];
  const recs = A.buildRecommendations({ zones, stats, thresholds: th, crop: 'wheat' });
  const irr = recs.find((r) => r.type === 'irrigate');
  assert.ok(irr, 'should recommend irrigation for the dry zone');
  assert.equal(irr.zoneId, 'z1');
  // target = 22 + 0.6*18 = 32.8 ; deficit 17.8 % of 600 mm = 106.8 mm
  assert.ok(Math.abs(irr.depthMm - 106.8) < 0.1, `depth ${irr.depthMm}`);
  assert.equal(irr.liters, Math.round(irr.depthMm * zones[0].areaM2));
  assert.equal(irr.severity, 'critical');
  assert.equal(recs.filter((r) => r.type === 'irrigate').length, 1);
});

console.log(process.exitCode ? '\nSome tests failed' : `\nAll ${passed} tests passed`);
