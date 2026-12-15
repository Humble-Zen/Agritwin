# AgriTwin – Farm Digital Twin

Draw your field on a satellite map, split it into zones, connect soil-sensor modules and watch a live **3D twin**
of the farm with soil-moisture predictions, alerts and irrigation advice.

```
Sensor modules ──▶ /api/ingest ──▶ MongoDB ──▶ live 3D twin, alerts, history
 (serial + key)    (validated)     (time series)   (accounts: each farmer sees only their own farms)
```

| Layer | Technology |
|---|---|
| Frontend | Vanilla ES modules, **no build step**, hash router |
| 3D | Mapbox GL JS (satellite + 3D terrain) or Three.js |
| Analytics | Ordinary kriging + IDW, zone averages, field health, irrigation advice |
| Backend | Node 20+ and Express |
| Database | MongoDB (free Atlas cluster is enough); sensor history as a time series collection |
| Accounts | Email + password (scrypt), server-side sessions |

## Quick start (local)

You need **Node.js 20+** and a **MongoDB**: either a free [Atlas](https://www.mongodb.com/cloud/atlas) cluster
(see `docs/DEPLOY.md`, step 1) or a local one (`docker run -p 27017:27017 mongo:8`).

```bash
npm install
cp .env.example .env        # then set MONGODB_URI
npm start                   # http://localhost:3000
```

Open the site, **create an account**, and the setup wizard walks you through your first farm.
The wizard needs a free Mapbox token in `public/js/config.js` (`MAPBOX_TOKEN`) to draw the field.

## Try the demo with simulated hardware

```bash
npm run seed:demo           # demo account + a farm + 8 provisioned and claimed modules  (demo@agritwin.test / demo1234)
npm start                   # terminal 1
python demo/sensor_demo.py  # terminal 2: 8 modules reporting like real hardware (Python 3, no packages needed)
```

Sign in as the demo account and watch the twin, the History tab and the alerts react. The script simulates a daily
temperature cycle, soil drying, rain, battery drain and one sensor that dries out (so a *low moisture* alert appears).
Try `--rain-after 60`, `--heatwave`, or `--silence AGT-XXXX-XXXX:90` for an *offline* alert; see `--help`.
For quick alerts start the server with `ALERT_INTERVAL_SECONDS=15 OFFLINE_MINUTES=1 npm start`.

No hardware and no Python? Choose **virtual sensors** in the wizard: a simulator inside the dashboard produces readings while it is open.

## How sensor modules are identified

Every module gets three things when it is made (`npm run provision -- --count 20`):

| | |
|---|---|
| **Serial number** `AGT-7K3M-92QX` | on the label/QR code and in the firmware; the module's id everywhere |
| **Claim code** `K7M2-9QXA` | on the label only; the farmer types serial + code once in the app to claim the module |
| **Key** `dk_…` | flashed into the firmware, never printed or shown; stored only as a hash |

The module then posts readings to `POST /api/ingest` with its serial and key. Details, replies, firmware example: **`docs/DEVICE_INTEGRATION.md`**.

## Deploy for free

MongoDB Atlas (free) + Render (free web service): step by step, with the free-tier limits that matter (sleeping service, 100 ops/s,
ephemeral disk), in **`docs/DEPLOY.md`**. A `render.yaml` blueprint is included.

## Tests

```bash
npm test     # analytics (kriging, zones, health) + server: accounts, data isolation, claiming, ingest, alerts, retention
```
The server tests use a real MongoDB (a throw-away database that is dropped afterwards): a local one on port 27017, or set `TEST_MONGODB_URI`.

## Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `MONGODB_URI` | `mongodb://127.0.0.1:27017` | connection string |
| `MONGODB_DB` | `agritwin` | database name |
| `PORT` | `3000` | |
| `NODE_ENV` | | set to `production` on a real host (secure cookies, correct client IPs) |
| `ALLOW_REGISTRATION` | `true` | `false` closes sign-ups |
| `REPORT_INTERVAL_SECONDS` | `300` | reporting interval modules are told about |
| `OFFLINE_MINUTES` | `15` | silence before a physical module raises an *offline* alert |
| `RETENTION_DAYS` | `14` | sensor history older than this is deleted by MongoDB |
| `ALERT_INTERVAL_SECONDS` | `300` | how often the alert engine runs |

## Project layout
```
server/     index.js (start), app.js (routes), auth.js, logic.js (rules), db.js (MongoDB), config.js
public/     static web app (index.html, css/, js/{twin,views}/, js/api.js)
scripts/    provision-devices.mjs ("factory"), seed-demo.mjs
demo/       sensor_demo.py (simulated field hardware)
tests/      analytics + server tests
docs/       ARCHITECTURE.md, DEVICE_INTEGRATION.md, DEPLOY.md
```

## Known limitations / next steps
- No password-reset email, two-factor sign-in, or sharing a farm between accounts yet.
- Modules talk HTTP(S). MQTT (many devices, remote configuration) and LoRaWAN gateways can feed the same `ingestReading` function.
- The alert engine and rate limiters live in the server process, so run **one** instance (fine for the free tier).
- The Three.js view is a stylised, flat scene (no real elevation); use the Mapbox view for real terrain.
- Moisture predictions are statistical interpolation between sensors, not an agronomic model; the advice is a decision aid.

## Deploying
- Vercel (free, share a link): `docs/VERCEL.md`
- Render (always-on server): `docs/DEPLOY.md`
