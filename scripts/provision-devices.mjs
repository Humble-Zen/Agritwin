// "Factory" step: create sensor modules that nobody owns yet.
//
//   npm run provision -- --count 8                     writes demo/devices.json (append) and prints the labels
//   npm run provision -- --count 50 --prefix AGT --out production/batch-01.json
//
// For every module you get:
//   serial      -> print on the label / QR code. It is the module's id everywhere.
//   claimCode   -> print on the label. The farmer types serial + code in the app once to claim it.
//   key         -> flash into the firmware and keep secret. Only its hash is stored in the database.
// The output file contains these secrets: keep it private (it is git-ignored for the demo path).

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { connectDb } from '../server/db.js';
import { provisionDevices } from '../server/logic.js';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), [])
);
const count = Math.min(500, Math.max(1, parseInt(args.count || '4', 10)));
const prefix = String(args.prefix || 'AGT').toUpperCase();
const out = args.out || 'demo/devices.json';

if (!/^[A-Z]{2,6}$/.test(prefix)) {
  console.error('--prefix must be 2-6 letters, e.g. AGT');
  process.exit(1);
}

const config = loadConfig();
const db = await connectDb(config);
try {
  const devices = await provisionDevices({ db }, { count, prefix });

  let all = [];
  if (fs.existsSync(out)) {
    try { all = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* start a fresh file */ }
  }
  all.push(...devices);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });

  console.log(`\nProvisioned ${devices.length} module(s) in "${config.dbName}":\n`);
  console.log('serial          claim code   key');
  for (const d of devices) console.log(`${d.serial}   ${d.claimCode}    ${d.key}`);
  console.log(`\nSaved to ${out} (contains secrets, keep it private).`);
} finally {
  await db.close();
}
