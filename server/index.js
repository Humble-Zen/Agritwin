// Start the server:  npm start   ->  http://localhost:3000
import 'dotenv/config';
import { loadConfig } from './config.js';
import { connectDb } from './db.js';
import { createApp } from './app.js';
import { evaluateAllAlerts } from './logic.js';

const config = loadConfig();

let db;
try {
  db = await connectDb(config);
} catch (err) {
  console.error(`\nCould not connect to MongoDB at ${config.mongoUri.replace(/\/\/[^@]*@/, '//***@')}\n  ${err.message}\n`);
  console.error('Set MONGODB_URI in .env (free Atlas cluster or a local MongoDB). See README.md.');
  process.exit(1);
}

const app = createApp({ db, config });

// ---- background job: the alert engine (history is cleaned up by MongoDB itself via a TTL)
const runAlerts = async () => {
  try {
    const { created, resolved } = await evaluateAllAlerts({ db, config });
    if (created || resolved) console.log(`[alerts] +${created} raised, ${resolved} resolved`);
  } catch (err) {
    console.error('[alerts]', err.message);
  }
};
runAlerts(); // also right after start-up: a free host that was asleep catches up immediately
const timer = setInterval(runAlerts, config.alertEveryMs);

const server = app.listen(config.port, () => {
  console.log(`AgriTwin running at http://localhost:${config.port}`);
  console.log(`Database: ${config.dbName} (readings stored as ${db.readingsMode}, kept ${config.retentionDays} days)`);
  console.log(`Device ingest endpoint: POST /api/ingest`);
});

const shutdown = async () => {
  clearInterval(timer);
  server.close();
  await db.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
