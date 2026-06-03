# Moira Oura Dashboard

A local-first Oura data viewer. Open `index.html` in a browser, request your Oura export from Membership Hub, import the ZIP/JSON/CSV export, and inspect sleep, readiness, activity, resting heart rate, HRV, and temperature trends.

The app keeps parsing and visualization entirely in the browser. It does not scrape Oura or bypass access controls; it is designed for data you export yourself or access through the official Oura API.

## Use

1. Open `index.html`.
2. Click **Open data export**, sign in to Membership Hub, and request your export.
3. Import the downloaded `.zip`, `.json`, or `.csv` export.
4. Switch metrics and ranges with the controls at the top.
5. Click **Load sample** to preview the dashboard without real data.

## Membership Export

The Membership Hub export page is a logged-in JavaScript app and Oura prepares exports asynchronously. This app opens the official export page, then parses the ZIP/CSV/JSON files locally after Oura makes them available.

Do not paste Oura login codes into source files or chat logs. Enter them only in Oura's own login page.

## Export Agent

The optional export agent uses Playwright with a persistent browser profile. It can request the Membership Hub export on your behalf after the first OTP login, then reuse Oura session cookies until Oura expires them.

Local run:

```bash
npm install
npx playwright install chromium
MOIRA_OURA_EMAIL=you@example.com MOIRA_AGENT_SECRET=change-me npm run agent
```

Dashboard endpoints expect the agent behind `/moira-agent`. The agent exposes:

- `POST /start` starts a browser export job.
- `POST /otp` accepts `{ "code": "123456" }` for the current login.
- `GET /status` returns the job state.
- `GET /export/latest` returns the newest downloaded ZIP.

For an email worker, forward only the short-lived OTP to `POST /moira-agent/otp` with header `x-moira-secret: change-me`. Do not forward full mailbox content.

`cloudflare-email-worker.js` contains a minimal Cloudflare Email Worker example. Configure these worker variables:

- `MOIRA_AGENT_URL`: your deployed agent URL, for example `https://example.com/moira-agent`
- `MOIRA_AGENT_SECRET`: the server secret configured for the agent
- `FALLBACK_EMAIL`: where non-OTP mail should be forwarded
- `CODE_FORWARD_EMAIL`: where OTP/code mail should be forwarded for phone autocomplete

The deployed worker posts Oura OTPs to Moira, forwards all detected OTP/code messages to both `FALLBACK_EMAIL` and `CODE_FORWARD_EMAIL`, and forwards non-code mail to `FALLBACK_EMAIL`.

Agent endpoints require `MOIRA_AGENT_SECRET` by default. If you deliberately want the browser UI to authorize agent actions by matching `MOIRA_OURA_EMAIL`, set `MOIRA_ALLOW_EMAIL_AUTH=true`; do this only for private deployments.

## API Sync

Create a personal access token in Oura Cloud or connect via OAuth in a future server-backed version. This is optional and may not work for unpaid accounts. The current static app calls:

- `https://api.ouraring.com/v2/usercollection/daily_sleep`
- `https://api.ouraring.com/v2/usercollection/daily_readiness`
- `https://api.ouraring.com/v2/usercollection/daily_activity`

The token is read from the input field for the request and is not stored. Parsed records are stored in browser `localStorage` so the dashboard remains populated after refresh.

## Supported Field Names

The parser accepts common export/API-style fields:

- Dates: `day`, `date`, `summary_date`, `timestamp`, `bedtime_start`
- Sleep: `sleep_score`, `score`, `score_sleep`
- Readiness: `readiness_score`, `score_readiness`
- Activity: `activity_score`, `score_activity`
- Resting heart rate: `resting_heart_rate`, `lowest_heart_rate`, `average_heart_rate`
- HRV: `hrv_balance`, `average_hrv`, `rmssd`
- Temperature: `temperature_deviation`, `temperature_delta`
