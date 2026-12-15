// All settings come from environment variables (see .env.example). Every value has a sensible default.

const positive = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function loadConfig(env = process.env) {
  return {
    port: positive(env.PORT, 3000),
    mongoUri: env.MONGODB_URI || 'mongodb://127.0.0.1:27017',
    dbName: env.MONGODB_DB || 'agritwin',
    production: env.NODE_ENV === 'production',
    allowRegistration: env.ALLOW_REGISTRATION !== 'false',

    // sensors
    offlineMs: positive(env.OFFLINE_MINUTES, 15) * 60_000,   // silent for this long -> "offline" alert
    reportIntervalSec: positive(env.REPORT_INTERVAL_SECONDS, 300), // told to devices in every ingest reply
    minIngestGapMs: 2000,                                     // per device: at most one reading every 2 s

    // background work
    alertEveryMs: positive(env.ALERT_INTERVAL_SECONDS, 300) * 1000,
    retentionDays: positive(env.RETENTION_DAYS, 14),          // sensor history is deleted automatically after this

    // accounts and limits
    sessionDays: 30,
    maxFarms: 10,
    maxDevicesPerFarm: 50,
    loginMax: 10,                                             // sign-in attempts per IP per 15 minutes
    claimMax: 15,                                             // claim attempts per user per 15 minutes
    ingestIpMax: 600,                                         // ingest requests per IP per minute
  };
}
