// AgriTwin HTTP API + static frontend.
//
//   GET  /api/health                       liveness (also handy for a free uptime pinger)
//   POST /api/ingest                       modules post readings here (x-device-key header)
//   POST /api/auth/register | login | logout | password      GET /api/auth/me
//   GET/POST         /api/farms            (everything below needs sign-in and only sees your own data)
//   GET/PATCH/DELETE /api/farms/:farmId
//   GET              /api/farms/:farmId/live         farm + sensors + latest + open alerts + events (polled by the dashboard)
//   POST/DELETE      /api/farms/:farmId/devices[/:deviceId]   claim modules / add virtual sensors / release
//   GET              /api/farms/:farmId/history      field average over time (?hours=24&metric=moisture)
//   POST             /api/farms/:farmId/simulate     the in-browser simulator writes virtual-sensor readings
//   GET/POST         /api/farms/:farmId/events       irrigation log
//   GET              /api/alerts                     alerts across your farms
//   PATCH/DELETE     /api/farms/:farmId/alerts/:alertId

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  HttpError, ID_RE, checkId, buildReading, createFarm, buildFarmUpdate, publicFarm, publicDevice,
  registerDevices, removeDevice, deleteFarm, ingestReading, addIrrigationEvent, fieldHistory,
} from './logic.js';
import {
  COOKIE, parseCookies, sessionCookie, rateLimit, registerUser, loginUser, changePassword, publicUser,
  createSession, getSessionUser, destroySession, destroyOtherSessions,
} from './auth.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ db, config }) {
  const ctx = { db, config };
  const app = express();
  app.disable('x-powered-by');
  if (config.production) app.set('trust proxy', 1); // behind a host's proxy (Render, Fly, ...): use the real client IP

  // ------------------------------------------------------------------ basics
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });

  // Modules may post from anywhere, so the ingest endpoint allows CORS (it is protected by the device key).
  app.use('/api/ingest', (req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, x-device-key',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.json({ limit: '200kb' }));

  // Browsers always send Origin on cross-site writes: refuse the ones that did not come from this site.
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path === '/ingest') return next();
    const origin = req.get('origin');
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* malformed */ }
      if (host !== req.get('host')) return next(new HttpError('permission-denied', 'Cross-site request blocked.'));
    }
    next();
  });

  const wrap = (fn) => (req, res, next) =>
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (out !== undefined && !res.headersSent) res.json(out);
      })
      .catch(next);

  const byNewest = (a, b) => (b.createdAt || 0) - (a.createdAt || 0);
  const withId = ({ _id, ownerId, ...rest }) => ({ id: _id, ...rest });

  // ------------------------------------------------------------------ health
  let healthAt = 0;
  app.get('/api/health', wrap(async () => {
    if (Date.now() - healthAt > 30_000) {
      await db.db.command({ ping: 1 }); // at most one database ping per 30 s, however often this is polled
      healthAt = Date.now();
    }
    return { ok: true };
  }));

  // ------------------------------------------------------------------ device ingest
  // POST /api/ingest   header: x-device-key
  // body: { serial, moisture, humidity?, temperature?, battery?, fw?, rssi? }
  const lastIngest = new Map(); // serial -> time of the last accepted request
  setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [k, t] of lastIngest) if (t < cutoff) lastIngest.delete(k);
  }, 60_000).unref();

  app.all(
    '/api/ingest',
    rateLimit({ windowMs: 60_000, max: config.ingestIpMax }),
    wrap(async (req, res) => {
      if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Use POST' });

      const body = req.body || {};
      const serial = String(body.serial ?? body.deviceId ?? '');
      const now = Date.now();
      if (ID_RE.test(serial) && now - (lastIngest.get(serial) || 0) < config.minIngestGapMs) {
        res.set('Retry-After', '2');
        return res.status(429).json({ ok: false, error: 'Too many readings. Send at most one every 2 seconds.' });
      }

      try {
        const out = await ingestReading(ctx, body, req.get('x-device-key'), now);
        lastIngest.set(serial, now);
        return res.status(out.status).json(out.body);
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json({ ok: false, error: err.message });
        throw err;
      }
    })
  );

  // ------------------------------------------------------------------ accounts
  const loginLimit = rateLimit({
    windowMs: 15 * 60_000,
    max: config.loginMax,
    message: 'Too many attempts. Try again in a few minutes.',
  });
  const tokenOf = (req) => parseCookies(req.headers.cookie)[COOKIE];

  const startSession = async (res, user) => {
    res.set('Set-Cookie', sessionCookie(await createSession(ctx, user._id), config));
    return { user: publicUser(user) };
  };

  app.post('/api/auth/register', loginLimit, wrap(async (req, res) => startSession(res, await registerUser(ctx, req.body || {}))));

  app.post('/api/auth/login', loginLimit, wrap(async (req, res) => startSession(res, await loginUser(ctx, req.body || {}))));

  app.post('/api/auth/logout', wrap(async (req, res) => {
    if (tokenOf(req)) await destroySession(ctx, tokenOf(req));
    res.set('Set-Cookie', sessionCookie('', config));
    return { ok: true };
  }));

  app.get('/api/auth/me', wrap(async (req) => {
    const user = await getSessionUser(ctx, tokenOf(req));
    if (!user) throw new HttpError('unauthenticated', 'Please sign in.');
    return { user };
  }));

  // ------------------------------------------------------------------ everything below needs a signed-in user
  app.use('/api', (req, res, next) => {
    getSessionUser(ctx, tokenOf(req))
      .then((user) => {
        if (!user) throw new HttpError('unauthenticated', 'Please sign in.');
        req.user = user;
        next();
      })
      .catch(next);
  });

  app.post('/api/auth/password', wrap(async (req) => {
    const b = req.body || {};
    await changePassword(ctx, req.user.id, { current: b.current, next: b.next });
    await destroyOtherSessions(ctx, req.user.id, tokenOf(req)); // other browsers must sign in again
    return { ok: true };
  }));

  // ------------------------------------------------------------------ farms
  const farmOf = async (req) => {
    checkId(req.params.farmId, 'farm id');
    const farm = await db.farms.findOne({ _id: req.params.farmId, ownerId: req.user.id });
    if (!farm) throw new HttpError('not-found', 'Farm not found.'); // also the answer for someone else's farm
    return farm;
  };

  app.get('/api/farms', wrap(async (req) => {
    const [farms, counts] = await Promise.all([
      db.farms.find({ ownerId: req.user.id }).sort({ name: 1 }).toArray(),
      db.devices.aggregate([{ $match: { ownerId: req.user.id } }, { $group: { _id: '$farmId', n: { $sum: 1 } } }]).toArray(),
    ]);
    const n = new Map(counts.map((c) => [c._id, c.n]));
    return farms.map((f) => publicFarm(f, n.get(f._id) || 0));
  }));

  app.post('/api/farms', wrap(async (req) => {
    const farm = await createFarm(ctx, req.user, req.body);
    return { farmId: farm._id };
  }));

  app.get('/api/farms/:farmId', wrap(async (req) => {
    const farm = await farmOf(req);
    return publicFarm(farm, await db.devices.countDocuments({ farmId: farm._id }));
  }));

  app.patch('/api/farms/:farmId', wrap(async (req) => {
    const farm = await farmOf(req);
    const set = buildFarmUpdate(farm, req.body || {});
    const next = Object.keys(set).length
      ? await db.farms.findOneAndUpdate({ _id: farm._id }, { $set: set }, { returnDocument: 'after' })
      : farm;
    return publicFarm(next, await db.devices.countDocuments({ farmId: farm._id }));
  }));

  app.delete('/api/farms/:farmId', wrap(async (req) => {
    await deleteFarm(ctx, await farmOf(req));
    return { ok: true };
  }));

  // One request carries everything the dashboard needs; the browser polls it every few seconds.
  app.get('/api/farms/:farmId/live', wrap(async (req) => {
    const farm = await farmOf(req);
    const [devices, alerts, events] = await Promise.all([
      db.devices.find({ farmId: farm._id }).toArray(),
      db.alerts.find({ farmId: farm._id, resolved: false }).sort({ createdAt: -1 }).toArray(),
      db.events.find({ farmId: farm._id }).sort({ createdAt: -1 }).limit(12).toArray(),
    ]);
    const latest = {};
    for (const d of devices) if (d.latest) latest[d._id] = d.latest;
    return {
      farm: publicFarm(farm, devices.length),
      devices: devices.map(publicDevice),
      latest,
      alerts: alerts.map(withId),
      events: events.map(withId),
    };
  }));

  // ------------------------------------------------------------------ devices
  // Claiming a module means guessing nothing but a serial + claim code, so those attempts are rate limited per user.
  const claimLimiter = rateLimit({
    windowMs: 15 * 60_000,
    max: config.claimMax,
    key: (req) => req.user.id,
    message: 'Too many claim attempts. Check the label on the module and try again in a few minutes.',
  });
  const claimLimit = (req, res, next) =>
    Array.isArray(req.body && req.body.devices) && req.body.devices.some((d) => d && d.type === 'physical')
      ? claimLimiter(req, res, next)
      : next();

  app.post('/api/farms/:farmId/devices', claimLimit, wrap(async (req) => registerDevices(ctx, req.user, await farmOf(req), req.body)));

  app.delete('/api/farms/:farmId/devices/:deviceId', wrap(async (req) => {
    await removeDevice(ctx, await farmOf(req), req.params.deviceId);
    return { ok: true };
  }));

  // ------------------------------------------------------------------ telemetry
  app.get('/api/farms/:farmId/history', wrap(async (req) =>
    fieldHistory(ctx, await farmOf(req), { hours: req.query.hours, metric: String(req.query.metric || 'moisture') })
  ));

  // Virtual sensors are driven by the browser simulator. Only *virtual* devices may be written this way;
  // physical modules must use /api/ingest with their key.
  app.post('/api/farms/:farmId/simulate', wrap(async (req) => {
    const farm = await farmOf(req);
    const items = Array.isArray(req.body && req.body.readings) ? req.body.readings.slice(0, 50) : [];
    const ids = items.map((i) => String((i && i.deviceId) || '')).filter((id) => ID_RE.test(id));
    const virtual = new Map(
      (await db.devices.find({ _id: { $in: ids }, farmId: farm._id, type: 'virtual' }, { projection: { _id: 1 } }).toArray()).map((d) => [d._id, true])
    );

    const now = Date.now();
    const deviceOps = [];
    const history = [];
    for (const item of items) {
      if (!item || !virtual.has(item.deviceId)) continue;
      const payload = buildReading(item.payload || {}, now);
      deviceOps.push({ updateOne: { filter: { _id: item.deviceId }, update: { $set: { latest: payload, lastSeenAt: now } } } });
      if (item.history) {
        const { ts, ...fields } = payload;
        history.push({ ts: new Date(ts), deviceId: item.deviceId, ...fields });
      }
    }
    if (deviceOps.length) await db.devices.bulkWrite(deviceOps, { ordered: false });
    if (history.length) await db.readings.insertMany(history, { ordered: false });
    return { ok: true, written: deviceOps.length };
  }));

  // ------------------------------------------------------------------ irrigation log
  app.get('/api/farms/:farmId/events', wrap(async (req) => {
    const farm = await farmOf(req);
    return (await db.events.find({ farmId: farm._id }).sort({ createdAt: -1 }).limit(50).toArray()).map(withId);
  }));

  app.post('/api/farms/:farmId/events', wrap(async (req) => addIrrigationEvent(ctx, await farmOf(req), req.body)));

  // ------------------------------------------------------------------ alerts
  app.get('/api/alerts', wrap(async (req) =>
    (await db.alerts.find({ ownerId: req.user.id }).sort({ createdAt: -1 }).limit(200).toArray()).map(withId)
  ));

  const alertOf = async (req) => {
    const farm = await farmOf(req);
    checkId(req.params.alertId, 'alert id');
    const alert = await db.alerts.findOne({ _id: req.params.alertId, farmId: farm._id });
    if (!alert) throw new HttpError('not-found', 'Alert not found.');
    return alert;
  };

  // The only thing that can be changed on an alert is "acknowledged".
  app.patch('/api/farms/:farmId/alerts/:alertId', wrap(async (req) => {
    const alert = await alertOf(req);
    const next = await db.alerts.findOneAndUpdate(
      { _id: alert._id },
      { $set: { acknowledged: !!(req.body && req.body.acknowledged) } },
      { returnDocument: 'after' }
    );
    return withId(next);
  }));

  app.delete('/api/farms/:farmId/alerts/:alertId', wrap(async (req) => {
    await db.alerts.deleteOne({ _id: (await alertOf(req))._id });
    return { ok: true };
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'not-found', message: 'Unknown API route.' } }));

  // ------------------------------------------------------------------ frontend
  app.use(express.static(publicDir));

  // ------------------------------------------------------------------ errors
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
      const message = 'Invalid request body.';
      return res.status(400).json(
        req.path === '/api/ingest' ? { ok: false, error: message } : { error: { code: 'invalid-argument', message } }
      );
    }
    console.error(err);
    res.status(500).json({ error: { code: 'internal', message: 'Internal error.' } });
  });

  return app;
}
