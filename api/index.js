// Vercel entry point: the whole Express app runs as one serverless function (see docs/VERCEL.md).
//
// Differences from `npm start` (server/index.js), which are all handled here:
//  - a serverless function has no always-on process, so the alert engine cannot use setInterval.
//    Instead it runs at most once per ALERT_INTERVAL_SECONDS, triggered by real traffic
//    (sensor readings, an open dashboard). A small lock document in MongoDB keeps several
//    function instances from running it at the same time.
//  - the MongoDB connection is created once per warm instance and reused.
import { loadConfig } from '../server/config.js';
import { connectDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { evaluateAllAlerts } from '../server/logic.js';

let booting = null;

function boot() {
  if (!booting) {
    booting = (async () => {
      const config = loadConfig();
      const db = await connectDb(config);
      return { app: createApp({ db, config }), db, config };
    })().catch((err) => {
      booting = null; // try again on the next request
      throw err;
    });
  }
  return booting;
}

/** Runs the alert engine if nobody has run it within the configured interval. Never throws. */
async function maybeRunAlerts({ db, config }) {
  const now = Date.now();
  const meta = db.db.collection('meta');
  try {
    // Atomic "take the lock": succeeds only if the last run is old enough (or there was none).
    await meta.updateOne({ _id: 'alert-engine', at: { $lte: now - config.alertEveryMs } }, { $set: { at: now } }, { upsert: true });
  } catch (err) {
    if (err && err.code === 11000) return; // another instance ran it recently
    console.error('[alerts] lock failed:', err.message);
    return;
  }
  try {
    const { created, resolved } = await evaluateAllAlerts({ db, config });
    if (created || resolved) console.log(`[alerts] +${created} raised, ${resolved} resolved`);
  } catch (err) {
    console.error('[alerts]', err.message);
  }
}

const TRIGGERS = [/^\/api\/ingest/, /^\/api\/alerts/, /^\/api\/farms\/[^/]+\/live/];

export default async function handler(req, res) {
  let inst;
  try {
    inst = await boot();
  } catch (err) {
    console.error('[boot]', err.message);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'unavailable', message: 'Cannot reach the database. Check MONGODB_URI and the Atlas network access list.' } }));
    return;
  }
  const path = (req.url || '').split('?')[0];
  if (TRIGGERS.some((re) => re.test(path))) await maybeRunAlerts(inst);
  return inst.app(req, res);
}
