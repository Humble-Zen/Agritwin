// Behavioural tests for the server (run: npm test).
// Needs a MongoDB: set TEST_MONGODB_URI (or MONGODB_URI) or start one on localhost:27017.
// A throwaway database is created and dropped, nothing else is touched.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { loadConfig } from '../server/config.js';
import { connectDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { hashPassword, verifyPassword } from '../server/auth.js';
import {
  provisionDevices, normalizeSerial, normalizeClaimCode, planAlerts, evaluateAllAlerts, sha256,
} from '../server/logic.js';

const uri = process.env.TEST_MONGODB_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';

// fail early with a helpful message if there is no database
{
  const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 2500 });
  try {
    await probe.connect();
    await probe.db('admin').command({ ping: 1 });
  } catch {
    console.error(`\nserver tests need a MongoDB, but none answered at ${uri}\n` +
      '  - start one locally (e.g. docker run -p 27017:27017 mongo:8), or\n' +
      '  - set TEST_MONGODB_URI to an Atlas / other connection string.\n');
    process.exit(1);
  } finally {
    await probe.close().catch(() => {});
  }
}

const dbName = `agritwin_test_${crypto.randomBytes(4).toString('hex')}`;
const baseConfig = { ...loadConfig({ MONGODB_URI: uri, MONGODB_DB: dbName }), minIngestGapMs: 0, loginMax: 1000, claimMax: 1000 };
const db = await connectDb(baseConfig);
const ctx = { db, config: baseConfig };

const servers = [];
function start(overrides = {}) {
  const config = { ...baseConfig, ...overrides };
  const server = createApp({ db, config }).listen(0);
  servers.push(server);
  return { config, base: `http://127.0.0.1:${server.address().port}` };
}
const main = start();

/** An HTTP client with its own cookie jar (one per "browser"). */
function client(base = main.base) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      cookie = pair.slice(i + 1) === '' ? '' : pair;
    }
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { code: res.status, body: json, setCookie, headers: res.headers };
  };
  return {
    get: (u) => call('GET', u),
    post: (u, b = {}, h) => call('POST', u, b, h),
    patch: (u, b = {}) => call('PATCH', u, b),
    del: (u) => call('DELETE', u),
    call,
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; },
  };
}
const ingest = (body, key, base = main.base) =>
  fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'x-device-key': key } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ code: r.status, body: await r.json().catch(() => null) }));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}\n       ${e.message}`);
  }
};

const square = { type: 'Polygon', coordinates: [[[73.85, 18.52], [73.852, 18.52], [73.852, 18.5214], [73.85, 18.5214], [73.85, 18.52]]] };
const inside = (i = 0) => ({ lng: 73.8505 + i * 0.0002, lat: 18.5205 });
const register = (c, email, name = 'Asha') => c.post('/api/auth/register', { name, email, password: 'supersecret1' });

// ===========================================================================
console.log('pure logic');
// ===========================================================================
await test('serial and claim-code normalisation tolerate typos', () => {
  assert.equal(normalizeSerial('agt-7k3m-92qx'), 'AGT-7K3M-92QX');
  assert.equal(normalizeSerial(' AGT 7K3M 92QX '), 'AGT-7K3M-92QX');
  assert.equal(normalizeSerial('AGT7K3M92QX'), 'AGT-7K3M-92QX');
  assert.equal(normalizeSerial('AGT-7K3M-O2QX'), 'AGT-7K3M-02QX'); // letter O typed for zero
  assert.equal(normalizeSerial('nonsense'), null);
  assert.equal(normalizeClaimCode('k7m2 9qxa'), 'K7M29QXA');
  assert.equal(normalizeClaimCode('K7M2-9QXA'), 'K7M29QXA');
  assert.equal(normalizeClaimCode('LOOL-OLLO'), '10010110'); // L -> 1, O -> 0
  assert.equal(normalizeClaimCode('short'), null);
});

await test('passwords are hashed with a random salt and verified', async () => {
  const a = await hashPassword('correct horse');
  const b = await hashPassword('correct horse');
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$/);
  assert.equal(await verifyPassword('correct horse', a), true);
  assert.equal(await verifyPassword('wrong horse', a), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

const cfg = { offlineMs: 15 * 60_000 };
const farmDoc = { _id: 'f1', ownerId: 'u1', name: 'F', thresholds: { moistureLow: 22, moistureHigh: 40 } };
const dev = (id, type, latest, extra = {}) => ({ _id: id, type, name: id, status: 'active', farmId: 'f1', latest, claimedAt: 0, ...extra });
const NOW = 10_000_000;

await test('alert planner: thresholds, severities, heat and battery', () => {
  const plan = planAlerts(farmDoc, [
    dev('A', 'physical', { ts: NOW, moisture: 12, temperature: 44, battery: 3.0 }),
    dev('B', 'physical', { ts: NOW, moisture: 20 }),
    dev('C', 'physical', { ts: NOW, moisture: 50 }),
    dev('D', 'physical', { ts: NOW, moisture: 30, temperature: 25, battery: 3.9 }),
  ], [], NOW, cfg);
  const by = Object.fromEntries(plan.create.map((a) => [a._id, a]));
  assert.equal(by.A_moisture_low.severity, 'critical');
  assert.equal(by.B_moisture_low.severity, 'warning'); // within 5 of the threshold
  assert.equal(by.C_moisture_high.severity, 'info');
  assert.ok(by.A_heat && by.A_battery_low);
  assert.equal(Object.keys(by).filter((k) => k.startsWith('D_')).length, 0);
  assert.equal(by.A_heat.ownerId, 'u1');
});

await test('alert planner: offline only for physical modules, including ones that never reported', () => {
  const old = NOW - 30 * 60_000;
  const plan = planAlerts(farmDoc, [
    dev('P', 'physical', { ts: old, moisture: 30 }),
    dev('V', 'virtual', { ts: old, moisture: 30 }),
    dev('N', 'physical', null, { claimedAt: old }),
    dev('Fresh', 'physical', null, { claimedAt: NOW - 60_000 }),
  ], [], NOW, cfg);
  const ids = plan.create.map((a) => a._id).sort();
  assert.deepEqual(ids, ['N_offline', 'P_offline']);
  assert.match(plan.create.find((a) => a._id === 'N_offline').message, /since it was added/);
});

await test('alert planner: no duplicates while open, resolves when the condition ends', () => {
  const open = [{ _id: 'A_moisture_low', farmId: 'f1', resolved: false }];
  const still = planAlerts(farmDoc, [dev('A', 'physical', { ts: NOW, moisture: 12 })], open, NOW, cfg);
  assert.equal(still.create.length, 0);
  assert.deepEqual(still.resolve, []);
  const fixed = planAlerts(farmDoc, [dev('A', 'physical', { ts: NOW, moisture: 30 })], open, NOW, cfg);
  assert.deepEqual(fixed.resolve, ['A_moisture_low']);
});

// ===========================================================================
console.log('accounts');
// ===========================================================================
const anon = client();
const asha = client();
const ben = client();

await test('everything needs a sign-in', async () => {
  for (const u of ['/api/farms', '/api/alerts', '/api/auth/me', '/api/farms/abc/live']) assert.equal((await anon.get(u)).code, 401, u);
  assert.equal((await anon.post('/api/farms', {})).code, 401);
});

await test('registration validates input', async () => {
  assert.equal((await anon.post('/api/auth/register', { email: 'nope', password: 'supersecret1' })).code, 400);
  assert.equal((await anon.post('/api/auth/register', { email: 'a@b.co', password: 'short' })).code, 400);
});

await test('registering signs you in with an HttpOnly cookie and never returns the hash', async () => {
  const r = await register(asha, 'Asha@Example.com');
  assert.equal(r.code, 200);
  assert.deepEqual(Object.keys(r.body.user).sort(), ['email', 'id', 'name']);
  assert.equal(r.body.user.email, 'asha@example.com');
  assert.match(r.setCookie[0], /HttpOnly/);
  assert.match(r.setCookie[0], /SameSite=Lax/);
  assert.equal((await asha.get('/api/auth/me')).body.user.name, 'Asha');
  assert.ok(!JSON.stringify(r.body).includes('scrypt'));
});

await test('sessions are stored hashed, not as the cookie value', async () => {
  const token = asha.cookie.split('=')[1];
  assert.equal(await db.sessions.countDocuments({ _id: token }), 0);
  assert.equal(await db.sessions.countDocuments({ _id: sha256(token) }), 1);
});

await test('duplicate email (any case) is rejected', async () => {
  assert.equal((await register(client(), 'ASHA@example.com')).code, 409);
});

await test('wrong password and unknown email give the same answer', async () => {
  const c = client();
  const a = await c.post('/api/auth/login', { email: 'asha@example.com', password: 'wrongwrong1' });
  const b = await c.post('/api/auth/login', { email: 'nobody@example.com', password: 'wrongwrong1' });
  assert.equal(a.code, 401);
  assert.equal(b.code, 401);
  assert.equal(a.body.error.message, b.body.error.message);
  assert.equal((await c.get('/api/farms')).code, 401);
});

await test('login works, logout revokes the session', async () => {
  const c = client();
  assert.equal((await c.post('/api/auth/login', { email: 'asha@example.com', password: 'supersecret1' })).code, 200);
  assert.equal((await c.get('/api/farms')).code, 200);
  const old = c.cookie;
  await c.post('/api/auth/logout');
  assert.equal((await c.get('/api/farms')).code, 401);
  c.cookie = old; // replaying the old cookie must not work
  assert.equal((await c.get('/api/farms')).code, 401);
});

await test('changing the password signs out other sessions but not this one', async () => {
  const phone = client();
  await phone.post('/api/auth/login', { email: 'asha@example.com', password: 'supersecret1' });
  assert.equal((await asha.post('/api/auth/password', { current: 'wrong', next: 'anotherpass1' })).code, 400);
  assert.equal((await asha.post('/api/auth/password', { current: 'supersecret1', next: 'short' })).code, 400);
  assert.equal((await asha.post('/api/auth/password', { current: 'supersecret1', next: 'anotherpass1' })).code, 200);
  assert.equal((await asha.get('/api/auth/me')).code, 200);
  assert.equal((await phone.get('/api/auth/me')).code, 401);
  assert.equal((await client().post('/api/auth/login', { email: 'asha@example.com', password: 'supersecret1' })).code, 401);
  assert.equal((await client().post('/api/auth/login', { email: 'asha@example.com', password: 'anotherpass1' })).code, 200);
});

await test('cross-site writes are blocked, same-site ones pass', async () => {
  const evil = await asha.call('POST', '/api/farms', {}, { Origin: 'https://evil.example' });
  assert.equal(evil.code, 403);
  const same = await asha.call('POST', '/api/farms', {}, { Origin: main.base });
  assert.equal(same.code, 400); // reached the handler (the empty farm is simply invalid)
});

await test('registration can be closed', async () => {
  const closed = start({ allowRegistration: false });
  assert.equal((await register(client(closed.base), 'late@example.com')).code, 403);
});

await test('sign-in attempts are rate limited', async () => {
  const tight = start({ loginMax: 3 });
  const c = client(tight.base);
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await c.post('/api/auth/login', { email: 'asha@example.com', password: 'bad-password' })).code);
  assert.deepEqual(codes.slice(0, 3), [401, 401, 401]);
  assert.equal(codes[3], 429);
});

await register(ben, 'ben@example.com', 'Ben');

// ===========================================================================
console.log('farms');
// ===========================================================================
let farmId;
const bad = (b) => asha.post('/api/farms', { name: 'Farm', boundary: square, ...b });

await test('createFarm rejects bad input', async () => {
  assert.equal((await bad({ boundary: { type: 'Point', coordinates: [0, 0] } })).code, 400);
  assert.equal((await bad({ boundary: { type: 'Polygon', coordinates: [[[73, 18], [73.00001, 18], [73.00001, 18.00001], [73, 18]]] } })).code, 400);
  assert.equal((await bad({ boundary: { type: 'Polygon', coordinates: [[[500, 18], [501, 18], [501, 19], [500, 18]]] } })).code, 400);
  assert.equal((await bad({ name: ' ' })).code, 400);
});

await test('createFarm stores a clean farm', async () => {
  const r = await asha.post('/api/farms', {
    name: '  North field  ', crop: 'wheat', boundary: { type: 'Feature', geometry: square },
    thresholds: { moistureLow: 50, moistureHigh: 10 }, zoneLayout: { rows: 2, cols: 3 },
  });
  assert.equal(r.code, 200);
  farmId = r.body.farmId;
  const farm = (await asha.get(`/api/farms/${farmId}`)).body;
  assert.equal(farm.name, 'North field');
  assert.ok(farm.areaM2 > 25000 && farm.areaM2 < 35000);
  assert.deepEqual(farm.thresholds, { moistureLow: 22, moistureHigh: 40 });
  assert.deepEqual(farm.zoneLayout, { rows: 2, cols: 3 });
  assert.equal(farm.deviceCount, 0);
  assert.equal(farm.ownerId, undefined);
});

await test('people only see their own farms', async () => {
  assert.equal((await ben.get('/api/farms')).body.length, 0);
  assert.equal((await ben.get(`/api/farms/${farmId}`)).code, 404);
  assert.equal((await ben.get(`/api/farms/${farmId}/live`)).code, 404);
  assert.equal((await ben.patch(`/api/farms/${farmId}`, { name: 'Mine now' })).code, 404);
  assert.equal((await ben.del(`/api/farms/${farmId}`)).code, 404);
  assert.equal((await ben.post(`/api/farms/${farmId}/events`, { mm: 10 })).code, 404);
  assert.equal((await ben.post(`/api/farms/${farmId}/devices`, { devices: [{ type: 'virtual', ...inside() }] })).code, 404);
  assert.equal((await asha.get('/api/farms')).body.length, 1);
  assert.equal((await asha.get('/api/farms/bad%20id')).code, 400);
});

await test('settings are validated and geometry cannot be changed', async () => {
  assert.equal((await asha.patch(`/api/farms/${farmId}`, { thresholds: { moistureLow: 40, moistureHigh: 20 } })).code, 400);
  const before = (await asha.get(`/api/farms/${farmId}`)).body;
  const r = await asha.patch(`/api/farms/${farmId}`, {
    name: 'Renamed', crop: 'rice', thresholds: { moistureLow: 30, moistureHigh: 60 },
    model: { method: 'idw', range: 5000 }, boundary: 'hacked', areaM2: 1, ownerId: 'someone-else',
  });
  assert.equal(r.code, 200);
  assert.equal(r.body.name, 'Renamed');
  assert.deepEqual(r.body.thresholds, { moistureLow: 30, moistureHigh: 60 });
  assert.equal(r.body.model.range, 1000);
  assert.equal(r.body.boundary, before.boundary);
  assert.equal(r.body.areaM2, before.areaM2);
  assert.equal((await ben.get('/api/farms')).body.length, 0, 'ownership cannot be reassigned');
});

await test('the number of farms is capped per account', async () => {
  const tight = start({ maxFarms: 2 });
  const c = client(tight.base);
  await register(c, 'cap@example.com');
  const make = () => c.post('/api/farms', { name: 'Farm', boundary: square });
  assert.equal((await make()).code, 200);
  assert.equal((await make()).code, 200);
  assert.equal((await make()).code, 429);
});

// ===========================================================================
console.log('modules: provisioning and claiming');
// ===========================================================================
const mods = await provisionDevices(ctx, { count: 6 });

await test('provisioning creates unclaimed modules and stores only hashes', async () => {
  const [m] = mods;
  assert.match(m.serial, /^AGT-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.match(m.claimCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.match(m.key, /^dk_[A-Za-z0-9_-]{30,}$/);
  const doc = await db.devices.findOne({ _id: m.serial });
  assert.equal(doc.status, 'unclaimed');
  assert.equal(doc.keyHash, sha256(m.key));
  const raw = JSON.stringify(doc);
  assert.ok(!raw.includes(m.key) && !raw.includes(m.claimCode) && !raw.includes(normalizeClaimCode(m.claimCode)));
});

await test('claiming needs the right serial and claim code (same message for both mistakes)', async () => {
  const [m] = mods;
  const wrongCode = await asha.post(`/api/farms/${farmId}/devices`, { devices: [{ type: 'physical', serial: m.serial, claimCode: 'AAAA-AAAA', ...inside() }] });
  const wrongSerial = await asha.post(`/api/farms/${farmId}/devices`, { devices: [{ type: 'physical', serial: 'AGT-ZZZZ-ZZZZ', claimCode: m.claimCode, ...inside() }] });
  const missing = await asha.post(`/api/farms/${farmId}/devices`, { devices: [{ type: 'physical', ...inside() }] });
  assert.equal(wrongCode.code, 400);
  assert.equal(wrongSerial.code, 400);
  assert.equal(wrongCode.body.error.message, wrongSerial.body.error.message);
  assert.equal(missing.code, 400);
  assert.equal((await db.devices.findOne({ _id: m.serial })).status, 'unclaimed');
});

await test('a failed batch leaves nothing half-claimed', async () => {
  const r = await asha.post(`/api/farms/${farmId}/devices`, { devices: [
    { type: 'physical', serial: mods[0].serial, claimCode: mods[0].claimCode, ...inside(0) },
    { type: 'physical', serial: mods[1].serial, claimCode: 'AAAA-AAAA', ...inside(1) },
  ] });
  assert.equal(r.code, 400);
  assert.equal(await db.devices.countDocuments({ _id: { $in: [mods[0].serial, mods[1].serial] }, status: 'unclaimed' }), 2);
});

await test('claiming links the module to the farm; typing is forgiving; secrets never leave the server', async () => {
  const m = mods[0];
  const r = await asha.post(`/api/farms/${farmId}/devices`, { devices: [
    { type: 'physical', name: 'Gate probe', serial: m.serial.toLowerCase().replace(/-/g, ' '), claimCode: m.claimCode.toLowerCase().replace('-', ' '), ...inside(0) },
    { type: 'virtual', name: 'Sim', ...inside(1) },
  ] });
  assert.equal(r.code, 200);
  assert.equal(r.body.devices[0].id, m.serial);
  assert.equal(r.body.devices[0].status, 'active');
  assert.match(r.body.devices[1].id, /^VIR-[0-9A-F]{10}$/);
  const live = (await asha.get(`/api/farms/${farmId}/live`)).body;
  assert.equal(live.devices.length, 2);
  assert.equal(live.farm.deviceCount, 2);
  for (const d of live.devices) {
    for (const secret of ['keyHash', 'claimHash', 'ownerId', 'latest']) assert.equal(d[secret], undefined, secret);
  }
  assert.equal((await asha.get('/api/farms')).body.find((f) => f.id === farmId).deviceCount, 2);
});

await test('an already claimed module cannot be claimed again, by anyone', async () => {
  const m = mods[0];
  const own = await asha.post(`/api/farms/${farmId}/devices`, { devices: [{ type: 'physical', serial: m.serial, claimCode: m.claimCode, ...inside(3) }] });
  assert.equal(own.code, 409);
  const benFarm = (await ben.post('/api/farms', { name: 'Ben farm', boundary: square })).body.farmId;
  const other = await ben.post(`/api/farms/${benFarm}/devices`, { devices: [{ type: 'physical', serial: m.serial, claimCode: m.claimCode, ...inside() }] });
  assert.equal(other.code, 409);
  const guess = await ben.post(`/api/farms/${benFarm}/devices`, { devices: [{ type: 'physical', serial: m.serial, claimCode: 'AAAA-AAAA', ...inside() }] });
  assert.equal(guess.code, 400, 'without the code, ownership is not revealed');
});

await test('claim attempts are rate limited per user, virtual sensors are not', async () => {
  const tight = start({ claimMax: 3 });
  const c = client(tight.base);
  await register(c, 'guesser@example.com');
  const f = (await c.post('/api/farms', { name: 'Farm', boundary: square })).body.farmId;
  const guess = () => c.post(`/api/farms/${f}/devices`, { devices: [{ type: 'physical', serial: mods[2].serial, claimCode: 'AAAA-AAAA', ...inside() }] });
  assert.deepEqual([(await guess()).code, (await guess()).code, (await guess()).code], [400, 400, 400]);
  assert.equal((await guess()).code, 429);
  assert.equal((await c.post(`/api/farms/${f}/devices`, { devices: [{ type: 'virtual', ...inside() }] })).code, 200);
  assert.equal((await db.devices.findOne({ _id: mods[2].serial })).status, 'unclaimed');
});

await test('a farm cannot hold more sensors than the limit', async () => {
  const tight = start({ maxDevicesPerFarm: 2 });
  const c = client(tight.base);
  await register(c, 'limit@example.com');
  const f = (await c.post('/api/farms', { name: 'Farm', boundary: square })).body.farmId;
  const v = { type: 'virtual', ...inside() };
  assert.equal((await c.post(`/api/farms/${f}/devices`, { devices: [v, v] })).code, 200);
  assert.equal((await c.post(`/api/farms/${f}/devices`, { devices: [v] })).code, 429);
});

// ===========================================================================
console.log('modules: sending data');
// ===========================================================================
const [m1, m2] = mods; // m1 is claimed above, m2 stays unclaimed
let virtualId;

await test('ingest rejects bad requests', async () => {
  assert.equal((await fetch(`${main.base}/api/ingest`)).status, 405);
  assert.equal((await ingest({ serial: m1.serial, moisture: 30 })).code, 400);               // no key
  assert.equal((await ingest({ moisture: 30 }, m1.key)).code, 400);                           // no serial
  assert.equal((await ingest({ serial: m1.serial, moisture: 30 }, 'dk_wrong')).code, 401);
  assert.equal((await ingest({ serial: m1.serial, moisture: 30 }, m2.key)).code, 401);        // another module's key
  assert.equal((await ingest({ serial: 'AGT-NOPE-NOPE', moisture: 30 }, m1.key)).code, 401);
  virtualId = (await asha.get(`/api/farms/${farmId}/live`)).body.devices.find((d) => d.type === 'virtual').id;
  assert.equal((await ingest({ serial: virtualId, moisture: 30 }, 'anything')).code, 401);     // virtual sensors have no key
  assert.equal((await ingest({ serial: m1.serial, moisture: 150 }, m1.key)).code, 400);
  assert.equal((await ingest({ serial: m1.serial, battery: 3.9 }, m1.key)).code, 400);
});

await test('ingest answers CORS preflight', async () => {
  const res = await fetch(`${main.base}/api/ingest`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

await test('an unclaimed module is recognised (202) but nothing is stored', async () => {
  const r = await ingest({ serial: m2.serial, moisture: 30, fw: '1.0.3' }, m2.key);
  assert.equal(r.code, 202);
  assert.equal(r.body.claimed, false);
  assert.equal(await db.readings.countDocuments({ deviceId: m2.serial }), 0);
  const doc = await db.devices.findOne({ _id: m2.serial });
  assert.ok(doc.lastSeenAt > 0);
  assert.equal(doc.latest, null);
});

await test('a claimed module stores latest + history and is told its reporting interval', async () => {
  const r = await ingest({ serial: m1.serial, moisture: 31.234, humidity: 60, temperature: 28.4, battery: 3.9, fw: '1.0.4', rssi: -71, evil: '<x>' }, m1.key);
  assert.equal(r.code, 200);
  assert.equal(r.body.claimed, true);
  assert.equal(r.body.intervalSec, 300);
  const live = (await asha.get(`/api/farms/${farmId}/live`)).body;
  assert.equal(live.latest[m1.serial].moisture, 31.23);
  assert.equal(live.latest[m1.serial].evil, undefined);
  const d = live.devices.find((x) => x.id === m1.serial);
  assert.equal(d.fw, '1.0.4');
  assert.equal(d.rssi, -71);
  assert.equal(await db.readings.countDocuments({ deviceId: m1.serial }), 1);
});

await test('the old "deviceId" field is still accepted as the serial', async () => {
  assert.equal((await ingest({ deviceId: m1.serial, moisture: 30 }, m1.key)).code, 200);
});

await test('a module cannot flood the server (one reading per gap)', async () => {
  const slow = start({ minIngestGapMs: 60_000 });
  assert.equal((await ingest({ serial: m1.serial, moisture: 30 }, m1.key, slow.base)).code, 200); // stored: 3rd reading
  const again = await ingest({ serial: m1.serial, moisture: 30 }, m1.key, slow.base);
  assert.equal(again.code, 429);
});

await test('the in-browser simulator can write virtual sensors only', async () => {
  const r = await asha.post(`/api/farms/${farmId}/simulate`, { readings: [
    { deviceId: virtualId, payload: { moisture: 27.5, humidity: 60, temperature: 29, battery: 3.8 }, history: true },
    { deviceId: m1.serial, payload: { moisture: 1 }, history: true },   // physical: ignored
  ] });
  assert.equal(r.body.written, 1);
  const live = (await asha.get(`/api/farms/${farmId}/live`)).body;
  assert.equal(live.latest[virtualId].moisture, 27.5);
  assert.notEqual(live.latest[m1.serial].moisture, 1);
  assert.equal((await asha.post(`/api/farms/${farmId}/simulate`, { readings: [{ deviceId: virtualId, payload: { moisture: 500 } }] })).code, 400);
  assert.equal((await ben.post(`/api/farms/${farmId}/simulate`, { readings: [] })).code, 404);
});

await test('field history averages readings into buckets', async () => {
  const h = (await asha.get(`/api/farms/${farmId}/history?hours=24&metric=moisture`)).body;
  assert.equal(h.series.length, 48);
  assert.equal(h.total, 4); // 3 from the module (incl. the alias and rate-limit tests) + 1 from the simulator
  assert.equal(h.sensors, 2);
  const filled = h.series.filter((p) => p.v !== null);
  assert.ok(filled.length >= 1);
  assert.ok(filled.every((p) => p.v > 0 && p.v < 100));
  assert.equal((await asha.get(`/api/farms/${farmId}/history?metric=bogus`)).code, 400);
  assert.equal((await ben.get(`/api/farms/${farmId}/history`)).code, 404);
});

await test('history is kept for the configured time and deleted automatically', async () => {
  const info = (await db.db.listCollections({ name: 'readings' }).toArray())[0];
  const expected = Math.round(baseConfig.retentionDays * 86400);
  if (db.readingsMode === 'timeseries') {
    assert.equal(info.type, 'timeseries');
    assert.equal(info.options.expireAfterSeconds, expected);
  } else {
    const idx = (await db.readings.indexes()).find((i) => i.name === 'ts_ttl');
    assert.equal(idx.expireAfterSeconds, expected);
  }
});

// ===========================================================================
console.log('alerts');
// ===========================================================================
const setLatest = (id, latest) => db.devices.updateOne({ _id: id }, { $set: { latest } });
const alertIds = async (farm = farmId) => (await db.alerts.find({ farmId: farm }).toArray()).map((a) => `${a._id}:${a.resolved ? 'resolved' : 'open'}`).sort();

await test('the engine raises, keeps and resolves alerts', async () => {
  await setLatest(m1.serial, { ts: Date.now(), moisture: 12, temperature: 44, battery: 3.0 });
  await setLatest(virtualId, { ts: Date.now(), moisture: 30 });
  const first = await evaluateAllAlerts(ctx);
  assert.equal(first.created, 3);
  assert.deepEqual(await alertIds(), [`${m1.serial}_battery_low:open`, `${m1.serial}_heat:open`, `${m1.serial}_moisture_low:open`]);

  const again = await evaluateAllAlerts(ctx);
  assert.equal(again.created, 0, 'running again must not duplicate');

  await setLatest(m1.serial, { ts: Date.now(), moisture: 30, temperature: 28, battery: 3.9 });
  const fixed = await evaluateAllAlerts(ctx);
  assert.equal(fixed.resolved, 3);
  assert.equal((await asha.get(`/api/farms/${farmId}/live`)).body.alerts.length, 0, 'live shows open alerts only');
  assert.equal((await asha.get('/api/alerts')).body.length, 3, 'the list keeps resolved ones');
});

await test('a silent physical module raises "offline"; a silent simulated one does not', async () => {
  const old = Date.now() - 30 * 60_000;
  await setLatest(m1.serial, { ts: old, moisture: 30 });
  await setLatest(virtualId, { ts: old, moisture: 30 });
  await evaluateAllAlerts(ctx);
  const open = (await alertIds()).filter((s) => s.endsWith(':open'));
  assert.deepEqual(open, [`${m1.serial}_offline:open`]);
});

await test('alerts belong to their owner and can be acknowledged and deleted', async () => {
  const id = `${m1.serial}_offline`;
  assert.equal((await ben.get('/api/alerts')).body.length, 0);
  assert.equal((await ben.patch(`/api/farms/${farmId}/alerts/${id}`, { acknowledged: true })).code, 404);
  const r = await asha.patch(`/api/farms/${farmId}/alerts/${id}`, { acknowledged: true });
  assert.equal(r.body.acknowledged, true);
  assert.equal(r.body.id, id);
  assert.equal((await asha.del(`/api/farms/${farmId}/alerts/${id}`)).code, 200);
  assert.equal((await asha.del(`/api/farms/${farmId}/alerts/${id}`)).code, 404);
});

await test('irrigation events are validated and listed newest first', async () => {
  assert.equal((await asha.post(`/api/farms/${farmId}/events`, { mm: 0 })).code, 400);
  assert.equal((await asha.post(`/api/farms/${farmId}/events`, { mm: 999 })).code, 400);
  await asha.post(`/api/farms/${farmId}/events`, { mm: 10, zoneName: 'Zone A' });
  await new Promise((r) => setTimeout(r, 5));
  await asha.post(`/api/farms/${farmId}/events`, { mm: 25 });
  const ev = (await asha.get(`/api/farms/${farmId}/events`)).body;
  assert.equal(ev.length, 2);
  assert.equal(ev[0].mm, 25);
  assert.equal(ev[0].zoneName, 'Whole field');
  assert.equal(ev[0].ownerId, undefined);
});

// ===========================================================================
console.log('releasing and deleting');
// ===========================================================================
await test('removing a module releases it with its data, and the label code still works for the next owner', async () => {
  await evaluateAllAlerts(ctx); // an open alert exists for the module
  assert.equal((await asha.del(`/api/farms/${farmId}/devices/${m1.serial}`)).code, 200);
  const doc = await db.devices.findOne({ _id: m1.serial });
  assert.equal(doc.status, 'unclaimed');
  assert.equal(doc.farmId, null);
  assert.equal(doc.ownerId, null);
  assert.equal(await db.readings.countDocuments({ deviceId: m1.serial }), 0);
  assert.equal(await db.alerts.countDocuments({ deviceId: m1.serial }), 0);
  assert.equal((await asha.del(`/api/farms/${farmId}/devices/${m1.serial}`)).code, 404);

  const benFarm = (await ben.get('/api/farms')).body[0].id;
  const r = await ben.post(`/api/farms/${benFarm}/devices`, { devices: [{ type: 'physical', serial: m1.serial, claimCode: m1.claimCode, name: 'Second hand', ...inside() }] });
  assert.equal(r.code, 200);
  assert.equal((await ingest({ serial: m1.serial, moisture: 33 }, m1.key)).body.claimed, true); // same key, new owner
  assert.equal((await ben.get(`/api/farms/${benFarm}/live`)).body.latest[m1.serial].moisture, 33);
  assert.equal(Object.keys((await asha.get(`/api/farms/${farmId}/live`)).body.latest).includes(m1.serial), false);
});

await test('removing a virtual sensor deletes it', async () => {
  assert.equal((await asha.del(`/api/farms/${farmId}/devices/${virtualId}`)).code, 200);
  assert.equal(await db.devices.countDocuments({ _id: virtualId }), 0);
});

await test('deleting a farm cleans up everything and releases its modules', async () => {
  await asha.post(`/api/farms/${farmId}/devices`, { devices: [
    { type: 'physical', serial: m2.serial, claimCode: m2.claimCode, ...inside() },
    { type: 'virtual', ...inside(2) },
  ] });
  await ingest({ serial: m2.serial, moisture: 12 }, m2.key);
  await evaluateAllAlerts(ctx);
  assert.ok((await db.alerts.countDocuments({ farmId })) > 0);

  assert.equal((await asha.del(`/api/farms/${farmId}`)).code, 200);
  assert.equal(await db.farms.countDocuments({ _id: farmId }), 0);
  assert.equal(await db.devices.countDocuments({ farmId }), 0);
  assert.equal(await db.alerts.countDocuments({ farmId }), 0);
  assert.equal(await db.events.countDocuments({ farmId }), 0);
  assert.equal(await db.readings.countDocuments({ deviceId: m2.serial }), 0);
  assert.equal((await db.devices.findOne({ _id: m2.serial })).status, 'unclaimed');
  assert.equal((await asha.get(`/api/farms/${farmId}`)).code, 404);
});

// ===========================================================================
console.log('misc');
// ===========================================================================
await test('health, frontend and error handling', async () => {
  assert.deepEqual(await (await fetch(`${main.base}/api/health`)).json(), { ok: true });
  const page = await fetch(`${main.base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /AgriTwin/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const res = await fetch(`${main.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
  assert.equal((await asha.get('/api/nope')).code, 404);
});

// ===========================================================================
servers.forEach((s) => s.close());
await db.db.dropDatabase();
await db.close();
console.log(failed ? `\n${failed} failed, ${passed} passed` : `\nAll ${passed} tests passed`);
process.exit(failed ? 1 : 0);
