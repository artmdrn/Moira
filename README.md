# Moira

Your Oura ring data over time: sleep, readiness, activity, resting heart rate, HRV and temperature.
A single page that keeps your data in your browser, plus an optional small server that keeps it up to
date.

## Just look at your data

1. Open `index.html` in a browser. **Load sample** shows what to expect.
2. Request your data in the [Oura Membership Hub](https://membership.ouraring.com/data-export) and
   download the ZIP when Oura's email arrives.
3. Import it. ZIP, CSV and JSON all work. Nothing leaves your browser.

## Keep it up to date

The server needs Node.js 22.9 or newer.

```bash
npm install
cp .env.example .env      # fill in at least MOIRA_AGENT_SECRET
npm start                 # http://localhost:8096
```

Enter the same secret on the page under **Your Moira server**. Then choose:

**Oura's API** is the official and reliable way. It needs an active Oura Membership.
Create an application at <https://cloud.ouraring.com/oauth/applications>, give it the redirect URI
`http://localhost:8096/moira-agent/oura/callback`, put its ID and secret into `.env`, restart, and press
**Connect Oura**. From then on Moira syncs whenever you open it. (Personal access tokens, which Moira
used before, were switched off by Oura in December 2025.)

**The export robot** works without a membership. It logs in to the Membership Hub in a real browser and
requests the export for you:

```bash
npx playwright install chromium
```

Set `MOIRA_OURA_EMAIL`, press **Request a full export** and enter the code that Oura sends you. It finds
buttons by their text, so a redesign at Oura can break it. What the page looked like when it failed is in
`data/debug/`.

## On a server

```bash
sudo useradd --system --create-home --home-dir /opt/moira --shell /usr/sbin/nologin moira
# copy the project into /opt/moira, with your .env, then:
sudo chown -R moira: /opt/moira && sudo chmod 700 /opt/moira
cd /opt/moira
sudo -u moira npm ci --omit=dev
sudo -u moira mkdir -p data downloads
```

For the export robot also:

```bash
sudo npx playwright install-deps chromium
sudo -u moira PLAYWRIGHT_BROWSERS_PATH=/opt/moira/browsers npx playwright install chromium
```

Then install [`deploy/moira.service`](deploy/moira.service) and
[`deploy/nginx.conf`](deploy/nginx.conf), and set `MOIRA_PUBLIC_URL` to the public address, both in `.env`
and in the redirect URI at Oura.

**Never let a web server publish the project folder itself.** `data/` holds your Oura login and
`downloads/` your health data. The supplied configuration sends every request through Moira, which gives
out nothing but the empty page without the secret.

## Login codes by email

If Oura writes to an address on a domain of yours at Cloudflare, `cloudflare-email-worker.js` can hand the
login codes to Moira and start the download when the export is ready.

| Variable | |
| --- | --- |
| `MOIRA_AGENT_URL` | `https://moira.example.com/moira-agent` |
| `MOIRA_AGENT_SECRET` | the same as on the server, stored as a secret |
| `FALLBACK_EMAIL` | every message is forwarded here |
| `CODE_FORWARD_EMAIL` | messages with a login code also go here |
| `EXPORT_EMAIL_TOKEN` | optional: a private word of 8 characters or more. An export ZIP sent with it in the subject is imported |

Both addresses must be verified in Cloudflare Email Routing. Deploy with `npx wrangler deploy`, then route
the address to the worker.

## What is where

| | |
| --- | --- |
| `index.html`, `app.js`, `styles.css` | the page |
| `parser.js` | makes daily records out of exports and API answers |
| `server/oura-agent.mjs` | the server: routes, secret, exports on disk |
| `server/oura-api.mjs` | Oura's OAuth and API |
| `server/membership-export.mjs` | the export robot |

`npm test` runs everything that does not need a browser or Oura.
