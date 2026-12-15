// One command to get a working demo:
//   - a demo account  (demo@agritwin.test / demo1234)
//   - a farm with a field boundary, zones, and N sensor modules already provisioned AND claimed at map positions
//   - demo/devices.json with each module's serial + secret key, for demo/sensor_demo.py
//
//   npm run seed:demo                  8 sensors
//   npm run seed:demo -- --count 12 --email me@example.com --password mypassword1
//
// Running it again resets the demo account's farms and creates fresh modules.

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { connectDb } from '../server/db.js';
import { hashPassword } from '../server/auth.js';
import { createFarm, deleteFarm, provisionDevices, registerDevices, newId } from '../server/logic.js';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const count = Math.min(30, Math.max(2, parseInt(args.count || '8', 10)));
const email = String(args.email || 'demo@agritwin.test').toLowerCase();
const password = String(args.password || 'demo1234');
const out = args.out || 'demo/devices.json';

const config = loadConfig();
const db = await connectDb(config);
const ctx = { db, config };

try {
  // ---- account
  let user = await db.users.findOne({ email });
  if (!user) {
    user = { _id: newId(), email, name: 'Demo farmer', passwordHash: await hashPassword(password), createdAt: Date.now() };
    await db.users.insertOne(user);
  } else {
    await db.users.updateOne({ _id: user._id }, { $set: { passwordHash: await hashPassword(password) } });
  }
  const me = { id: user._id };

  // ---- reset: delete previous demo farms (modules are released) and previously provisioned demo modules
  for (const f of await db.farms.find({ ownerId: me.id }).toArray()) await deleteFarm(ctx, f);
  if (fs.existsSync(out)) {
    try {
      const old = JSON.parse(fs.readFileSync(out, 'utf8')).map((d) => d.serial);
      await db.devices.deleteMany({ _id: { $in: old }, status: 'unclaimed' });
    } catch { /* ignore a stale file */ }
  }

  // ---- farm: a ~270 m x 200 m field (near Pune)
  const [x0, y0, w, h] = [73.8567, 18.5204, 0.0026, 0.0018];
  const boundary = {
    type: 'Polygon',
    coordinates: [[[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h], [x0, y0]]],
  };
  const farm = await createFarm(ctx, me, {
    name: 'Demo field – Wheat',
    crop: 'wheat',
    soil: 'loam',
    irrigation: 'drip',
    boundary,
    zoneLayout: { rows: 2, cols: 2 },
    thresholds: { moistureLow: 22, moistureHigh: 40 },
  });

  // ---- modules: provisioned at "the factory", then claimed by the farmer at a spot in the field
  const modules = await provisionDevices({ db }, { count, prefix: 'AGT' });
  const cols = Math.ceil(count / 2);
  const items = modules.map((m, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    return {
      type: 'physical',
      serial: m.serial,
      claimCode: m.claimCode,
      name: `Probe ${i + 1}`,
      lng: x0 + w * (0.12 + (0.76 * c) / Math.max(1, cols - 1)),
      lat: y0 + h * (r === 0 ? 0.28 : 0.72),
    };
  });
  await registerDevices(ctx, me, farm, { devices: items });

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(modules, null, 2) + '\n', { mode: 0o600 });

  console.log(`\nDemo ready in database "${config.dbName}".`);
  console.log(`  Sign in:  ${email} / ${password}`);
  console.log(`  Farm:     ${farm.name} with ${count} claimed sensors`);
  console.log(`  Secrets:  ${out}\n`);
  console.log('Next:  npm start       (in one terminal)');
  console.log('       python demo/sensor_demo.py   (in another)\n');
} finally {
  await db.close();
}
