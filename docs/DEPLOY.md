# Deploying for free (MongoDB Atlas + Render)

Everything below fits in free tiers. The limits quoted are the ones the providers publish today; check them before relying on them.

## 1. Database: MongoDB Atlas (free)

1. Create an account at <https://www.mongodb.com/cloud/atlas> and create a **Free** cluster (formerly "M0"; 512 MB, MongoDB 8.0).
2. **Database Access** → add a database user with a long random password. Special characters in the password must be URL-encoded in the connection string.
3. **Network Access** → add `0.0.0.0/0`. Free hosts such as Render do not have a fixed outgoing IP address, so you cannot allow-list a single one. The database user's password is what protects the cluster, so make it strong.
4. **Connect → Drivers** → copy the connection string:
   `mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority`

Things to know about the free cluster: reads + writes are capped at **100 operations per second** (the app is built to stay far below that), data transfer is limited to 10 GB in and out per rolling 7 days, and Atlas may pause clusters that are idle for a long time (sensors reporting regularly keep it active).

Storage is not a concern: 50 sensors reporting every 5 minutes for 14 days is about 200,000 small readings, and MongoDB deletes older ones by itself.

## 2. Web app: Render (free)

1. Push this project to a GitHub repository (the `.env` file and `demo/devices.json` are git-ignored; keep it that way).
2. In Render: **New → Blueprint**, pick the repository. It reads `render.yaml`.
3. When asked, paste your Atlas connection string as `MONGODB_URI`.
4. After the first deploy open the service URL, **create your account**, then in Render add the environment variable `ALLOW_REGISTRATION=false` so strangers cannot sign up.

Prefer clicking through manually? Create a **Web Service**, runtime Node, build command `npm install`, start command `npm start`, health check path `/api/health`, and set `NODE_ENV=production`, `MONGODB_URI`, `MONGODB_DB=agritwin`.

### What the free Render plan means for a sensor network

- A free web service **spins down after 15 minutes without incoming traffic** and takes about a minute to start again. Sensors posting every 5 minutes keep it awake, and the demo script retries while it wakes.
- If **all** sensors go silent, the service will fall asleep, and a sleeping service cannot raise "offline" alerts. Start-up runs the alert check immediately, so alerts appear as soon as anything wakes it, but for continuous monitoring add a free uptime pinger (for example UptimeRobot or cron-job.org) that requests `https://YOUR-APP.onrender.com/api/health` every 5 minutes. One always-on service uses about 720 of the 750 free instance hours per month, so keep it to one service.
- The disk is wiped on every restart. That is why nothing is stored in files: all data is in MongoDB.
- Render's free tier does not allow outgoing SMTP, so if you add password-reset emails later use an email service with an HTTP API.

## 3. Mapbox token

The token in `public/js/config.js` is a public (`pk.`) token, which is meant to be visible in the browser. In your Mapbox account, restrict it to your site's URL so nobody else can use it.

## 4. Making sensor modules for real

Run the provisioning step against the **production** database (put the Atlas URI in your local `.env`, or pass it inline):

```bash
npm run provision -- --count 20 --prefix AGT --out production/batch-01.json
```

The output file has, for each module, a **serial number**, a **claim code** and a secret **key**:

| | Goes where | Purpose |
|---|---|---|
| serial | label / QR code, and the firmware | the module's id everywhere |
| claim code | label only | the farmer types it once to claim the module |
| key | firmware only, never printed | proves a reading really comes from that module |

Keep `production/batch-01.json` private (it holds the keys). The database stores only hashes.

## 5. Checklist before real users

- [ ] Strong Atlas password; `ALLOW_REGISTRATION=false` after creating accounts
- [ ] Mapbox token restricted to your domain
- [ ] An uptime pinger on `/api/health` if you need continuous offline alerts
- [ ] Provisioning output stored somewhere safe, not in git
