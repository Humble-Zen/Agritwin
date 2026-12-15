// MongoDB connection, collections and indexes.
//
//   users, sessions            accounts (sessions expire automatically)
//   farms, devices             devices are keyed by their serial number
//   readings                   sensor history; a time series collection when the server supports it
//   alerts, events             alerts raised by the engine, irrigation log

import { MongoClient } from 'mongodb';

export async function connectDb(config) {
  const client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 10_000, maxPoolSize: process.env.VERCEL ? 3 : 10 });
  await client.connect();
  const db = client.db(config.dbName);

  const cols = {
    users: db.collection('users'),
    sessions: db.collection('sessions'),
    farms: db.collection('farms'),
    devices: db.collection('devices'),
    readings: db.collection('readings'),
    alerts: db.collection('alerts'),
    events: db.collection('events'),
  };

  const readingsMode = await ensureSchema(db, cols, config);

  return {
    client,
    db,
    ...cols,
    readingsMode,
    close: () => client.close(),
  };
}

async function ensureSchema(db, c, config) {
  await Promise.all([
    c.users.createIndex({ email: 1 }, { unique: true }),
    c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    c.sessions.createIndex({ userId: 1 }),
    c.farms.createIndex({ ownerId: 1 }),
    c.devices.createIndex({ farmId: 1 }),
    c.devices.createIndex({ ownerId: 1 }),
    c.alerts.createIndex({ farmId: 1, resolved: 1 }),
    c.alerts.createIndex({ ownerId: 1, createdAt: -1 }),
    c.alerts.createIndex({ deviceId: 1 }),
    c.events.createIndex({ farmId: 1, createdAt: -1 }),
  ]);

  return ensureReadings(db, config);
}

/**
 * Readings go into a time series collection (compact, fast range queries) that deletes old data by itself.
 * If the server refuses (older version, restricted plan), fall back to a normal collection with a TTL index,
 * which behaves the same for this app.
 */
async function ensureReadings(db, config) {
  const ttl = Math.round(config.retentionDays * 24 * 3600);
  const existing = (await db.listCollections({ name: 'readings' }).toArray())[0];

  if (existing) {
    const isTs = existing.type === 'timeseries';
    try {
      if (isTs) await db.command({ collMod: 'readings', expireAfterSeconds: ttl });
      else await db.collection('readings').createIndex({ ts: 1 }, { expireAfterSeconds: ttl, name: 'ts_ttl' });
    } catch (err) {
      // an index with other options already exists: replace it so a changed RETENTION_DAYS takes effect
      if (!isTs) {
        await db.collection('readings').dropIndex('ts_ttl').catch(() => {});
        await db.collection('readings').createIndex({ ts: 1 }, { expireAfterSeconds: ttl, name: 'ts_ttl' });
      } else {
        console.warn('[db] could not update readings retention:', err.message);
      }
    }
    return isTs ? 'timeseries' : 'standard';
  }

  try {
    await db.createCollection('readings', {
      timeseries: { timeField: 'ts', metaField: 'deviceId', granularity: 'minutes' },
      expireAfterSeconds: ttl,
    });
    return 'timeseries';
  } catch (err) {
    console.warn(`[db] time series collections unavailable (${err.message}); using a standard collection.`);
    const col = db.collection('readings');
    await db.createCollection('readings').catch(() => {});
    await col.createIndex({ deviceId: 1, ts: -1 });
    await col.createIndex({ ts: 1 }, { expireAfterSeconds: ttl, name: 'ts_ttl' });
    return 'standard';
  }
}
