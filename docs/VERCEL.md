# Deploy on Vercel (free Hobby plan) and share the link

AgriTwin runs on Vercel as one serverless function (`api/index.js`) plus the static files in `public/`.
The database stays on MongoDB Atlas.

## 1. Atlas: let Vercel connect
Vercel has no fixed IP address, so in Atlas go to **Security > Network Access > Add IP address > Allow access from anywhere** (`0.0.0.0/0`).
This is safe as long as your database user has a strong password.

## 2. Put the project on GitHub
In the project folder (PowerShell):

```
git init
git add .
git commit -m "AgriTwin"
```

Create an empty **private** repository on github.com, then run the two commands it shows (`git remote add origin ...` and `git push -u origin main`).
`.gitignore` already keeps `.env`, `node_modules` and the device key files out of the repository. Check that `.env` does not appear on GitHub.

## 3. Create the Vercel project
1. vercel.com > **Add New > Project** > import the repository.
2. **Framework Preset: Other.** Leave Build Command and Output Directory empty.
3. Open **Environment Variables** and add:
   - `MONGODB_URI` = your Atlas connection string (the same one as in your `.env`)
   - `MONGODB_DB` = `agritwin`
4. Click **Deploy**. You get an address like `https://agritwin-yourname.vercel.app`.

Check `https://<your-address>/api/health`. It should answer `{"ok":true}`. If it answers 503, the connection string or the Atlas network access list is wrong.

Command-line alternative: `npx vercel` (first deploy and login), then `npx vercel --prod`. Add the variables with `npx vercel env add MONGODB_URI`.

## 4. Mapbox
In your Mapbox account, edit the public token and add `https://<your-address>` under **URL restrictions** so nobody else can use your token. Add your `localhost` address too if you still develop locally.

## 5. Demo data and sensors
Your `.env` already points at Atlas, so the data you created locally is the data the site shows.

- To feed it from your laptop: `python demo/sensor_demo.py --url https://<your-address>`
- Real or demo modules use the same address: `POST https://<your-address>/api/ingest`

The dashboard only shows live values while something is sending readings.

## 6. Share it
Send people the address. With `ALLOW_REGISTRATION=true` (the default) anyone with the link can create an account and a farm of their own; accounts cannot see each other's data.
To limit who can sign up, add `ALLOW_REGISTRATION=false` in Vercel (Settings > Environment Variables) and redeploy; then give people the demo login or create accounts yourself.

## How it differs from running `npm start`
- **Alerts** are checked when there is traffic (a sensor reading or someone with the dashboard open), at most once per `ALERT_INTERVAL_SECONDS` (default 300). With nobody online and no sensors sending, nothing is checked. Vercel's free cron only runs once a day, so it cannot replace this.
- **Rate limits** (login attempts, ingest) are counted per running instance, so they are looser than on a single server.
- **Polling**: browser tabs in the background stop polling, and lists refresh every 10 s (the live dashboard every 5 s). Every poll is one function call, which counts against the Hobby plan allowance, so leave fewer tabs open when you are not looking.
- **Region**: in Vercel > Project Settings > Functions, pick the region closest to your Atlas cluster. A far-away region makes every request slower.
- Vercel's Hobby plan is meant for personal, non-commercial use. Check Vercel's current terms before you use it for a paying product, and move to Pro or to a normal host then.

If you want a plain always-on server instead, `render.yaml` and `docs/DEPLOY.md` describe that route.
