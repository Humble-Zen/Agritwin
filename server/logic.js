// Business rules for AgriTwin: validation, device identity (serial / key / claim code), the alert engine.
// Functions that touch the database take a `ctx` of { db, config } (see db.js and config.js).

import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const turfAreaModule = require('@turf/area');
const turfArea = turfAreaModule.default || turfAreaModule;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
export const MAX_FIELD_M2 = 50 * 1000 * 1000; // 5,000 ha
export const MIN_FIELD_M2 = 100;
export const TEMP_HIGH_C = 40;
export const BATTERY_LOW_V = 3.3;
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Allowed range for every value a sensor may report.
export const READING_FIELDS = {
  moisture: [0, 100],
  humidity: [0, 100],
  temperature: [-40, 85],
  battery: [0, 6],
};

// ---------------------------------------------------------------------------
// Errors (code -> HTTP status)
// ---------------------------------------------------------------------------
const STATUS = {
  'invalid-argument': 400,
  unauthenticated: 401,
  'permission-denied': 403,
  'not-found': 404,
  'already-exists': 409,
  'failed-precondition': 409,
  'resource-exhausted': 429,
};

export class HttpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = STATUS[code] || 500;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const newId = () => crypto.randomBytes(10).toString('hex');
export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function cleanString(v, max, fallback = '') {
  if (typeof v !== 'string') return fallback;
  return v.trim().slice(0, max);
}

export function checkId(v, label) {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new HttpError('invalid-argument', `Invalid ${label}.`);
  return v;
}

/** Constant-time check of a presented secret against its stored SHA-256 hash. */
export function hashMatches(storedHash, presented) {
  const given = sha256(presented);
  return (
    typeof storedHash === 'string' &&
    storedHash.length === given.length &&
    crypto.timingSafeEqual(Buffer.from(storedHash, 'hex'), Buffer.from(given, 'hex'))
  );
}

// ---------------------------------------------------------------------------
// Device identity
//   serial      printed on the module (QR / sticker), e.g. AGT-7K3M-92QX. It is the device's id everywhere.
//   key         secret flashed into the firmware (dk_...). Sent in the x-device-key header, stored hashed.
//   claim code  printed on the module's label (e.g. K7M2-9QXA). The owner types it once to claim the module.
// Serials and claim codes use an alphabet without 0/O, 1/I/L and U, so they are easy to read and type.
// ---------------------------------------------------------------------------
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const randomChars = (n) => Array.from(crypto.randomBytes(n), (b) => ALPHABET[b & 31]).join('');

export const newSerial = (prefix = 'AGT') => `${prefix}-${randomChars(4)}-${randomChars(4)}`;
export const newClaimCode = () => `${randomChars(4)}-${randomChars(4)}`;
export const newDeviceKey = () => 'dk_' + crypto.randomBytes(24).toString('base64url');
export const newVirtualId = () => `VIR-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

const lookalikes = (s) => s.replace(/O/g, '0').replace(/[IL]/g, '1');

/** "agt-7k3m 92qx" -> "AGT-7K3M-92QX" (tolerates case, spaces, missing dashes and O/0, I/L/1 mix-ups). Null if malformed. */
export function normalizeSerial(input) {
  const s = String(input || '').toUpperCase().replace(/[\s_]/g, '');
  const m = /^([A-Z]{2,6})-?([0-9A-Z]{4})-?([0-9A-Z]{4})$/.exec(s);
  return m ? `${m[1]}-${lookalikes(m[2])}-${lookalikes(m[3])}` : null;
}

/** "k7m2 9qxa" -> "K7M29QXA" (the form that is hashed). Null if malformed. */
export function normalizeClaimCode(input) {
  const s = lookalikes(String(input || '').toUpperCase().replace(/[^0-9A-Z]/g, ''));
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? s : null;
}

// ---------------------------------------------------------------------------
// Boundary / settings validation
// ---------------------------------------------------------------------------
/** Accepts a Feature or Polygon geometry (object or JSON string). Returns a clean Polygon Feature. */
export function parseBoundary(input) {
  let obj = input;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch {
      throw new HttpError('invalid-argument', 'Boundary is not valid JSON.');
    }
  }
  const geometry = obj && obj.type === 'Feature' ? obj.geometry : obj;
  if (!geometry || geometry.type !== 'Polygon' || !Array.isArray(geometry.coordinates)) {
    throw new HttpError('invalid-argument', 'Boundary must be a GeoJSON Polygon.');
  }
  const ring = geometry.coordinates[0];
  if (!Array.isArray(ring) || ring.length < 4 || ring.length > 500) {
    throw new HttpError('invalid-argument', 'Boundary needs between 3 and 499 points.');
  }
  const clean = ring.map((p) => {
    const lng = num(p && p[0]);
    const lat = num(p && p[1]);
    if (lng === null || lat === null || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
      throw new HttpError('invalid-argument', 'Boundary has an invalid coordinate.');
    }
    return [lng, lat];
  });
  const [f, l] = [clean[0], clean[clean.length - 1]];
  if (f[0] !== l[0] || f[1] !== l[1]) clean.push([f[0], f[1]]);
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [clean] } };
}

/** Moisture thresholds: clamp to 0-100; an inverted pair falls back to the defaults. */
export function cleanThresholds(t) {
  let low = clamp(num(t && t.moistureLow) ?? 22, 0, 100);
  let high = clamp(num(t && t.moistureHigh) ?? 40, 0, 100);
  if (low >= high) {
    low = 22;
    high = 40;
  }
  return { moistureLow: low, moistureHigh: high };
}

export function cleanLayout(l) {
  return {
    rows: clamp(Math.round(num(l && l.rows) || 2), 1, 6),
    cols: clamp(Math.round(num(l && l.cols) || 2), 1, 6),
  };
}

const validPosition = (lng, lat) => lng !== null && lat !== null && lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;

// ---------------------------------------------------------------------------
// Sensor readings
// ---------------------------------------------------------------------------
/** Validates a reading body; returns the stored payload (rounded, unknown fields dropped) or throws 400. */
export function buildReading(body, now = Date.now()) {
  const payload = { ts: now };
  for (const [name, [lo, hi]] of Object.entries(READING_FIELDS)) {
    if (body[name] === undefined || body[name] === null) continue;
    const v = Number(body[name]);
    if (!Number.isFinite(v) || v < lo || v > hi) {
      throw new HttpError('invalid-argument', `${name} must be a number between ${lo} and ${hi}`);
    }
    payload[name] = Math.round(v * 100) / 100;
  }
  if (payload.moisture === undefined && payload.humidity === undefined && payload.temperature === undefined) {
    throw new HttpError('invalid-argument', 'Send at least one of moisture, humidity, temperature');
  }
  return payload;
}

/** Optional diagnostics a module may send along with a reading. */
export function deviceMeta(body) {
  const meta = {};
  if (typeof body.fw === 'string' && body.fw.trim()) meta.fw = body.fw.trim().slice(0, 24);
  const rssi = Number(body.rssi);
  if (body.rssi !== undefined && body.rssi !== null && Number.isFinite(rssi) && rssi >= -130 && rssi <= 0) meta.rssi = Math.round(rssi);
  return meta;
}

// ---------------------------------------------------------------------------
// Farms
// ---------------------------------------------------------------------------
export async function createFarm({ db, config }, user, d = {}) {
  const name = cleanString(d.name, 80);
  if (name.length < 2) throw new HttpError('invalid-argument', 'Please give the farm a name.');

  const boundary = parseBoundary(d.boundary);
  const areaM2 = Math.round(turfArea(boundary));
  if (areaM2 < MIN_FIELD_M2) throw new HttpError('invalid-argument', 'The field is too small.');
  if (areaM2 > MAX_FIELD_M2) throw new HttpError('invalid-argument', 'The field is larger than 5,000 ha.');

  if ((await db.farms.countDocuments({ ownerId: user.id })) >= config.maxFarms) {
    throw new HttpError('resource-exhausted', `You can create up to ${config.maxFarms} farms.`);
  }

  const ring = boundary.geometry.coordinates[0];
  const lngs = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);

  const farm = {
    _id: newId(),
    ownerId: user.id,
    name,
    crop: cleanString(d.crop, 40, 'custom'),
    soil: cleanString(d.soil, 40, 'loam'),
    irrigation: cleanString(d.irrigation, 40, 'drip'),
    sowingDate: cleanString(d.sowingDate, 10),
    boundary: JSON.stringify(boundary),
    areaM2,
    center: { lng: (Math.min(...lngs) + Math.max(...lngs)) / 2, lat: (Math.min(...lats) + Math.max(...lats)) / 2 },
    zoneLayout: cleanLayout(d.zoneLayout),
    thresholds: cleanThresholds(d.thresholds),
    model: { method: 'kriging', range: null, nugget: 0.1 },
    createdAt: Date.now(),
  };
  await db.farms.insertOne(farm);
  return farm;
}

/** The $set document for an edit of farm settings (geometry and ownership can never change here). */
export function buildFarmUpdate(farm, d = {}) {
  const set = {};

  if (d.name !== undefined) {
    const name = cleanString(d.name, 80);
    if (name.length < 2) throw new HttpError('invalid-argument', 'Please enter a farm name.');
    set.name = name;
  }
  if (d.crop !== undefined) set.crop = cleanString(d.crop, 40, farm.crop);
  if (d.soil !== undefined) set.soil = cleanString(d.soil, 40, farm.soil);
  if (d.irrigation !== undefined) set.irrigation = cleanString(d.irrigation, 40, farm.irrigation);
  if (d.sowingDate !== undefined) set.sowingDate = cleanString(d.sowingDate, 10);

  if (d.thresholds !== undefined) {
    const low = num(d.thresholds && d.thresholds.moistureLow);
    const high = num(d.thresholds && d.thresholds.moistureHigh);
    if (low === null || high === null || low < 0 || high > 100 || low >= high) {
      throw new HttpError('invalid-argument', '“Dry below” must be lower than “Wet above”.');
    }
    set.thresholds = { moistureLow: low, moistureHigh: high };
  }

  if (d.zoneLayout !== undefined) set.zoneLayout = cleanLayout(d.zoneLayout);

  if (d.model !== undefined) {
    const m = d.model || {};
    const range = num(m.range);
    set.model = {
      method: m.method === 'idw' ? 'idw' : 'kriging',
      range: range === null ? null : clamp(range, 20, 1000),
      nugget: clamp(num(m.nugget) ?? 0.1, 0, 1),
    };
  }
  return set;
}

/** Farm as sent to the browser. */
export function publicFarm(farm, deviceCount) {
  const { _id, ownerId, ...rest } = farm;
  return { id: _id, ...rest, deviceCount };
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------
/** Device as sent to the browser: no secrets, and "latest" travels separately. */
export function publicDevice(d) {
  const { _id, keyHash, claimHash, ownerId, latest, ...rest } = d;
  return { id: _id, ...rest };
}

/**
 * Manufacturing step: create modules that nobody owns yet. Returns the secrets ONCE (the database keeps hashes).
 * Flash `serial` + `key` into the module and print `serial` + `claimCode` on its label.
 */
export async function provisionDevices({ db }, { count = 1, prefix = 'AGT' } = {}) {
  const out = [];
  while (out.length < count) {
    const serial = newSerial(prefix);
    const key = newDeviceKey();
    const claimCode = newClaimCode();
    try {
      await db.devices.insertOne({
        _id: serial,
        type: 'physical',
        status: 'unclaimed',
        keyHash: sha256(key),
        claimHash: sha256(normalizeClaimCode(claimCode)),
        farmId: null,
        ownerId: null,
        name: null,
        lng: null,
        lat: null,
        latest: null,
        lastSeenAt: null,
        createdAt: Date.now(),
      });
      out.push({ serial, key, claimCode });
    } catch (err) {
      if (!(err && err.code === 11000)) throw err; // serial collision: try another
    }
  }
  return out;
}

const UNCLAIMED = {
  status: 'unclaimed', farmId: null, ownerId: null, name: null, lng: null, lat: null, latest: null, claimedAt: null,
};

async function claimOne({ db }, user, farm, p, n) {
  const dev = await db.devices.findOne({ _id: p.serial });
  // the claim code is checked first, so nobody can probe which serials exist or who owns them
  if (!dev || dev.type !== 'physical' || !hashMatches(dev.claimHash, p.claimCode)) {
    throw new HttpError('invalid-argument', `Sensor ${n}: serial number or claim code is incorrect.`);
  }
  const claimed = await db.devices.findOneAndUpdate(
    { _id: p.serial, status: 'unclaimed' },
    { $set: { status: 'active', farmId: farm._id, ownerId: user.id, name: p.name, lng: p.lng, lat: p.lat, claimedAt: Date.now() } },
    { returnDocument: 'after' }
  );
  if (!claimed) throw new HttpError('already-exists', `${p.serial} has already been claimed.`);
  return claimed;
}

/**
 * Adds sensors to a farm:
 *   { type: 'virtual',  name, lng, lat }                           a simulated sensor
 *   { type: 'physical', serial, claimCode, name, lng, lat }        claims a provisioned module
 * All or nothing: if one module cannot be claimed, the ones claimed before it are released again.
 */
export async function registerDevices({ db, config }, user, farm, d = {}) {
  const list = Array.isArray(d.devices) ? d.devices : [];
  if (list.length < 1 || list.length > 30) throw new HttpError('invalid-argument', 'Provide between 1 and 30 devices.');

  const existing = await db.devices.countDocuments({ farmId: farm._id });
  if (existing + list.length > config.maxDevicesPerFarm) {
    throw new HttpError('resource-exhausted', `A farm can have up to ${config.maxDevicesPerFarm} sensors.`);
  }

  // 1) validate everything before touching the database
  const seen = new Set();
  const plan = list.map((item, i) => {
    const n = i + 1;
    const lng = num(item && item.lng);
    const lat = num(item && item.lat);
    if (!validPosition(lng, lat)) throw new HttpError('invalid-argument', `Sensor ${n} has an invalid location.`);
    const name = cleanString(item.name, 60) || `Sensor ${existing + n}`;

    if (item.type !== 'physical') return { type: 'virtual', name, lng, lat };

    const serial = normalizeSerial(item.serial);
    const claimCode = normalizeClaimCode(item.claimCode);
    if (!serial || !claimCode) {
      throw new HttpError('invalid-argument', `Sensor ${n}: enter the serial number and claim code from the module's label.`);
    }
    if (seen.has(serial)) throw new HttpError('invalid-argument', `${serial} is listed twice.`);
    seen.add(serial);
    return { type: 'physical', serial, claimCode, name, lng, lat };
  });

  // 2) claim modules (atomic per module), undoing everything if one fails
  const claimedIds = [];
  const out = [];
  try {
    for (const [i, p] of plan.entries()) {
      if (p.type !== 'physical') continue;
      const dev = await claimOne({ db }, user, farm, p, i + 1);
      claimedIds.push(dev._id);
      out[i] = publicDevice(dev);
    }
  } catch (err) {
    if (claimedIds.length) await db.devices.updateMany({ _id: { $in: claimedIds } }, { $set: UNCLAIMED });
    throw err;
  }

  // 3) virtual sensors
  const virtuals = [];
  plan.forEach((p, i) => {
    if (p.type !== 'virtual') return;
    const doc = {
      _id: newVirtualId(), type: 'virtual', status: 'active', farmId: farm._id, ownerId: user.id,
      name: p.name, lng: p.lng, lat: p.lat, keyHash: null, claimHash: null, latest: null,
      lastSeenAt: null, createdAt: Date.now(), claimedAt: Date.now(),
    };
    virtuals.push(doc);
    out[i] = publicDevice(doc);
  });
  if (virtuals.length) await db.devices.insertMany(virtuals);

  return { devices: out };
}

/** Removes a device from its farm. Physical modules go back to "unclaimed"; virtual ones are deleted. */
async function releaseDevices({ db }, devices) {
  if (!devices.length) return;
  const ids = devices.map((d) => d._id);
  const physical = devices.filter((d) => d.type === 'physical').map((d) => d._id);
  const virtual = devices.filter((d) => d.type !== 'physical').map((d) => d._id);

  await Promise.all([
    physical.length ? db.devices.updateMany({ _id: { $in: physical } }, { $set: { ...UNCLAIMED, releasedAt: Date.now() } }) : null,
    virtual.length ? db.devices.deleteMany({ _id: { $in: virtual } }) : null,
    db.readings.deleteMany({ deviceId: { $in: ids } }),
    db.alerts.deleteMany({ deviceId: { $in: ids } }),
  ]);
}

export async function removeDevice({ db }, farm, deviceId) {
  checkId(String(deviceId || ''), 'device id');
  const dev = await db.devices.findOne({ _id: deviceId, farmId: farm._id });
  if (!dev) throw new HttpError('not-found', 'Sensor not found.');
  await releaseDevices({ db }, [dev]);
}

/** Deletes a farm with its sensors' data, alerts and irrigation log. Physical modules are released, not destroyed. */
export async function deleteFarm({ db }, farm) {
  const devices = await db.devices.find({ farmId: farm._id }).toArray();
  await releaseDevices({ db }, devices);
  await Promise.all([db.alerts.deleteMany({ farmId: farm._id }), db.events.deleteMany({ farmId: farm._id })]);
  await db.farms.deleteOne({ _id: farm._id });
}

// ---------------------------------------------------------------------------
// Device ingest: what happens when a module posts a reading
// ---------------------------------------------------------------------------
/**
 * Returns { status, body }. Throws HttpError for rejected requests.
 * Unclaimed modules are accepted as "heartbeats" (so setup can confirm they are online) but nothing is stored.
 */
export async function ingestReading({ db, config }, body, key, now = Date.now()) {
  const serial = String((body && (body.serial ?? body.deviceId)) || '');
  if (!key || !ID_RE.test(serial)) throw new HttpError('invalid-argument', 'serial and x-device-key are required');

  const dev = await db.devices.findOne({ _id: serial }, { projection: { keyHash: 1, status: 1 } });
  if (!dev || !hashMatches(dev.keyHash, key)) throw new HttpError('unauthenticated', 'Invalid device credentials');

  const meta = deviceMeta(body);
  const intervalSec = config.reportIntervalSec;

  if (dev.status !== 'active') {
    await db.devices.updateOne({ _id: serial }, { $set: { lastSeenAt: now, ...meta } });
    return {
      status: 202,
      body: { ok: true, claimed: false, message: 'Module recognised but not claimed yet. Claim it in the app to start storing data.', intervalSec },
    };
  }

  const payload = buildReading(body, now);
  const { ts, ...fields } = payload;
  await Promise.all([
    db.devices.updateOne({ _id: serial, status: 'active' }, { $set: { latest: payload, lastSeenAt: now, ...meta } }),
    db.readings.insertOne({ ts: new Date(ts), deviceId: serial, ...fields }),
  ]);
  return { status: 200, body: { ok: true, claimed: true, ts, intervalSec } };
}

// ---------------------------------------------------------------------------
// Irrigation / field events
// ---------------------------------------------------------------------------
export async function addIrrigationEvent({ db }, farm, d = {}) {
  const mm = num(d.mm);
  if (mm === null || mm <= 0 || mm > 300) throw new HttpError('invalid-argument', 'Enter an amount between 1 and 300 mm.');
  const event = {
    _id: newId(),
    ownerId: farm.ownerId,
    farmId: farm._id,
    type: 'irrigation',
    zoneId: typeof d.zoneId === 'string' && d.zoneId.length <= 64 ? d.zoneId : null,
    zoneName: cleanString(d.zoneName, 80, 'Whole field') || 'Whole field',
    mm,
    createdAt: Date.now(),
  };
  await db.events.insertOne(event);
  const { _id, ownerId, ...rest } = event;
  return { id: _id, ...rest };
}

// ---------------------------------------------------------------------------
// Sensor history, averaged over the field into equal time buckets (done in the database)
// ---------------------------------------------------------------------------
export async function fieldHistory({ db }, farm, { hours, metric, buckets = 48 }) {
  if (!READING_FIELDS[metric]) throw new HttpError('invalid-argument', 'Unknown metric.');
  const h = clamp(Math.round(Number(hours) || 24), 1, 24 * 30);
  const ids = (await db.devices.find({ farmId: farm._id }, { projection: { _id: 1 } }).toArray()).map((d) => d._id);

  const since = Date.now() - h * 3600 * 1000;
  const step = (h * 3600 * 1000) / buckets;
  const sinceDate = new Date(since);

  const rows = ids.length
    ? await db.readings
        .aggregate([
          { $match: { deviceId: { $in: ids }, ts: { $gte: sinceDate }, [metric]: { $type: 'number' } } },
          {
            $group: {
              _id: { $min: [buckets - 1, { $floor: { $divide: [{ $subtract: ['$ts', sinceDate] }, step] } }] },
              sum: { $sum: `$${metric}` },
              n: { $sum: 1 },
            },
          },
        ])
        .toArray()
    : [];

  const sum = new Array(buckets).fill(0);
  const cnt = new Array(buckets).fill(0);
  let total = 0;
  for (const r of rows) {
    if (r._id < 0 || r._id >= buckets) continue;
    sum[r._id] = r.sum;
    cnt[r._id] = r.n;
    total += r.n;
  }
  return {
    metric,
    hours: h,
    total,
    sensors: ids.length,
    series: sum.map((s, i) => ({ t: since + (i + 0.5) * step, v: cnt[i] ? s / cnt[i] : null })),
  };
}

// ---------------------------------------------------------------------------
// Alert engine (runs every few minutes)
//   moisture_low / moisture_high / heat / battery_low / offline
// Alert ids are "{serial}_{type}", so re-evaluating never duplicates an alert.
// ---------------------------------------------------------------------------
/**
 * Pure planning step: given a farm, its sensors and its currently open alerts, which alerts must be
 * created and which ones can be resolved?
 */
export function planAlerts(farm, devices, openAlerts, now, config) {
  const th = farm.thresholds || { moistureLow: 22, moistureHigh: 40 };
  const open = new Map(openAlerts.map((a) => [a._id, a]));
  const wanted = new Map();

  for (const dev of devices) {
    const r = dev.latest;
    const base = { ownerId: farm.ownerId, farmId: farm._id, farmName: farm.name, deviceId: dev._id, deviceName: dev.name };
    const add = (type, severity, message, value) =>
      wanted.set(`${dev._id}_${type}`, { ...base, type, severity, message, value: value ?? null });

    // Simulated sensors only report while a browser tab is open, so silence is normal for them.
    const silentFor = now - (r ? r.ts : dev.claimedAt || now);
    if (dev.type === 'physical' && silentFor > config.offlineMs) {
      const mins = Math.round(silentFor / 60000);
      add('offline', 'warning', r ? `${dev.name} has not reported for ${mins} min` : `${dev.name} has not reported since it was added`, mins);
    }
    if (!r || now - r.ts > config.offlineMs) continue;

    if (typeof r.moisture === 'number') {
      if (r.moisture < th.moistureLow) {
        add(
          'moisture_low',
          r.moisture < th.moistureLow - 5 ? 'critical' : 'warning',
          `Soil moisture is low at ${dev.name} (${r.moisture.toFixed(1)}% < ${th.moistureLow}%)`,
          r.moisture
        );
      } else if (r.moisture > th.moistureHigh) {
        add('moisture_high', 'info', `Soil is waterlogged-prone at ${dev.name} (${r.moisture.toFixed(1)}% > ${th.moistureHigh}%)`, r.moisture);
      }
    }
    if (typeof r.temperature === 'number' && r.temperature > TEMP_HIGH_C) {
      add('heat', 'warning', `High temperature at ${dev.name} (${r.temperature.toFixed(1)} °C)`, r.temperature);
    }
    if (typeof r.battery === 'number' && r.battery < BATTERY_LOW_V) {
      add('battery_low', 'warning', `Battery low on ${dev.name} (${r.battery.toFixed(2)} V)`, r.battery);
    }
  }

  const create = [];
  for (const [id, data] of wanted) {
    if (!open.has(id)) create.push({ _id: id, ...data, resolved: false, acknowledged: false, createdAt: now, resolvedAt: null });
  }
  const resolve = [...open.keys()].filter((id) => !wanted.has(id));
  return { create, resolve };
}

const RESOLVED_KEEP_MS = 30 * 24 * 3600 * 1000;

/** Evaluates every farm. Returns { created, resolved }. */
export async function evaluateAllAlerts({ db, config }, now = Date.now()) {
  const [farms, devices, open] = await Promise.all([
    db.farms.find().toArray(),
    db.devices.find({ status: 'active', farmId: { $ne: null } }).toArray(),
    db.alerts.find({ resolved: false }).toArray(),
  ]);

  const group = (rows, key) => {
    const m = new Map();
    for (const r of rows) (m.get(r[key]) || m.set(r[key], []).get(r[key])).push(r);
    return m;
  };
  const devicesByFarm = group(devices, 'farmId');
  const openByFarm = group(open, 'farmId');

  const ops = [];
  let created = 0;
  let resolved = 0;
  for (const farm of farms) {
    const plan = planAlerts(farm, devicesByFarm.get(farm._id) || [], openByFarm.get(farm._id) || [], now, config);
    for (const a of plan.create) ops.push({ replaceOne: { filter: { _id: a._id }, replacement: a, upsert: true } });
    for (const id of plan.resolve) ops.push({ updateOne: { filter: { _id: id }, update: { $set: { resolved: true, resolvedAt: now } } } });
    created += plan.create.length;
    resolved += plan.resolve.length;
  }
  // open alerts whose farm no longer exists
  const farmIds = new Set(farms.map((f) => f._id));
  const orphans = open.filter((a) => !farmIds.has(a.farmId)).map((a) => a._id);
  if (orphans.length) ops.push({ deleteMany: { filter: { _id: { $in: orphans } } } });

  if (ops.length) await db.alerts.bulkWrite(ops, { ordered: false });
  await db.alerts.deleteMany({ resolved: true, resolvedAt: { $lt: now - RESOLVED_KEEP_MS } });
  return { created, resolved };
}
