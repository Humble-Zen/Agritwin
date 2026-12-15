# Architecture

## Components

```
 Browser (static SPA served by the Node server)
 ├─ views/    sign in, farms, setup wizard, farm twin dashboard, alerts
 ├─ twin/     FarmTwin controller, analytics (kriging/IDW), crops, in-browser simulator
 │   ├─ mapView.js     Mapbox 3D terrain engine (default)
 │   └─ threeView.js   Three.js engine
 └─ api.js    REST client + polling "watchers" (live updates), signs out on 401
        │  JSON over HTTPS, session cookie
        ▼
 Node + Express  (server/)                         Sensor modules ──▶ POST /api/ingest (serial + key)
 ├─ app.js     routes, security headers, origin check, rate limits
 ├─ auth.js    scrypt passwords, server-side sessions, cookies
 ├─ logic.js   validation, device identity, claim/release, alert engine
 ├─ db.js      MongoDB connection, indexes, readings as a time series collection
 ├─ config.js  environment variables
 └─ index.js   start-up; runs the alert engine every few minutes
        │
        ▼
 MongoDB (Atlas free tier or any MongoDB 5+)
```

## Collections

| Collection | Notes |
|---|---|
| `users` | email (unique, lower-case), name, scrypt `passwordHash` |
| `sessions` | `_id` = SHA-256 of the cookie token, `userId`, `expiresAt` (TTL index deletes expired ones) |
| `farms` | `ownerId`, name, crop, soil, irrigation, boundary (GeoJSON string), area, center, zone layout, thresholds, model |
| `devices` | `_id` = **serial number**. `type` (`physical`/`virtual`), `status` (`unclaimed`/`active`), `farmId`, `ownerId`, position, `keyHash`, `claimHash`, `latest` reading, `lastSeenAt`, `fw`, `rssi` |
| `readings` | time series (`timeField: ts`, `metaField: deviceId`): moisture, humidity, temperature, battery. Expires after `RETENTION_DAYS`. Falls back to a normal collection with a TTL index if the server has no time series support |
| `alerts` | `_id` = `{serial}_{type}` so re-evaluating never duplicates; `ownerId`, `farmId`, severity, resolved, acknowledged |
| `events` | irrigation log per farm |

Every farm-scoped query includes `ownerId`, and someone else's farm answers `404`, not `403`.

## Security model

- **Accounts**: email + password. Passwords use scrypt with a random salt per user. Unknown email and wrong password give the same answer in the same time.
- **Sessions**: random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in production). Only its hash is stored, so a database leak cannot be replayed; signing out or changing the password revokes sessions on the server.
- **CSRF**: `SameSite=Lax`, JSON-only bodies and a check that the `Origin` of any write matches the site.
- **Rate limits**: sign-in per IP, claim attempts per user, ingest per IP and per device.
- **Modules**: a secret key per module (stored as SHA-256, compared in constant time), claim codes checked before anything about a serial is revealed, ranges validated, unknown fields dropped.
- **Not included** (see README): password-reset email, two-factor sign-in, sharing a farm between accounts.

## Data flow

1. **Provisioning** – `npm run provision` creates unclaimed modules and prints serial, claim code and key once.
2. **Onboarding** – the wizard collects farm details, boundary (Mapbox Draw), zones and sensors, then calls `POST /api/farms` and `POST /api/farms/:id/devices` (claiming modules by serial + claim code; all-or-nothing, and the farm is rolled back if claiming fails).
3. **Telemetry** – claimed modules POST to `/api/ingest`: the latest reading is stored on the device and a history point goes into `readings`. Virtual sensors are written by the in-dashboard simulator through `/simulate`.
4. **Twin** – the dashboard polls `/live` every 4 s; `FarmTwin` runs kriging over sensors, clips a grid to the boundary, assigns cells to zones and computes per-zone averages, health and irrigation advice, then pushes the result to the active 3D engine.
5. **History** – the History tab asks the database to average all sensors into 48 time buckets (one aggregation query).
6. **Alerts** – every `ALERT_INTERVAL_SECONDS` (and once at start-up) the server evaluates every farm: low/high moisture, heat, low battery, offline physical modules.

## API

| Route | Purpose |
|---|---|
| `GET /api/health` | liveness (pings the database at most every 30 s) |
| `POST /api/ingest` | modules post readings (`x-device-key` header) |
| `POST /api/auth/register`, `login`, `logout`, `password`; `GET /api/auth/me` | accounts |
| `GET/POST /api/farms`, `GET/PATCH/DELETE /api/farms/:id` | farms (yours only) |
| `GET /api/farms/:id/live` | farm + sensors + latest readings + open alerts + irrigation log |
| `POST /api/farms/:id/devices`, `DELETE …/devices/:serial` | claim modules / add virtual sensors / release |
| `GET /api/farms/:id/history?hours=&metric=` | field average over time |
| `POST /api/farms/:id/simulate` | in-browser simulator writes virtual-sensor readings (virtual devices only) |
| `GET/POST /api/farms/:id/events` | irrigation log |
| `GET /api/alerts`, `PATCH/DELETE /api/farms/:id/alerts/:alertId` | alerts |

## Analytics
- Ordinary kriging with an exponential variogram (with nugget) on a local metric projection; IDW fallback for very few sensors.
- Grid cells inside the boundary are classified into zones; each zone reports average / min / max and a confidence based on distance to the nearest sensor.
- Field health = share of cells that are dry / optimal / wet against crop thresholds.
- Irrigation advice: depth (mm) = (target − current) / 100 × root depth (mm), litres = mm × area (m²), with target = low + 0.6 × (high − low).

## Extending
- New crop: add an entry in `public/js/twin/crops.js`.
- New metric: add it to `READING_FIELDS` in `server/logic.js`, to `METRICS` in `public/js/twin/analytics.js` and to the twin's predictions.
- Notifications on alerts: extend `evaluateAllAlerts` in `server/logic.js`.
- MQTT or LoRaWAN: keep `ingestReading` as the single place readings enter; add a small bridge that calls it.
