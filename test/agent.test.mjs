import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { configFrom, createAgent } from "../server/oura-agent.mjs";

const SECRET = "a-long-enough-test-secret";
const ZIP = Buffer.from("PK\x03\x04 not a real archive");
const cleanup = [];
after(async () => {
  for (const action of cleanup) await action();
});

let agent;
beforeEach(async () => {
  agent = await start();
});

async function start({ env = {}, ...deps } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "moira-"));
  const config = configFrom({
    MOIRA_AGENT_SECRET: SECRET,
    MOIRA_OURA_EMAIL: "me@example.com",
    MOIRA_DATA_DIR: path.join(dir, "data"),
    MOIRA_DOWNLOADS_DIR: path.join(dir, "downloads"),
    ...env,
  });
  const server = await createAgent(config, deps);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  const call = (route, { secret = SECRET, headers, body, ...options } = {}) =>
    fetch(`${base}/moira-agent${route}`, {
      redirect: "manual",
      ...options,
      body: body && !(body instanceof Uint8Array) ? JSON.stringify(body) : body,
      headers: { ...(secret && { "x-moira-secret": secret }), ...headers },
    });
  return { base, call, config };
}

const post = (body) => ({ method: "POST", body });
const upload = (name, body) => ({ method: "POST", headers: { "x-filename": encodeURIComponent(name) }, body });

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out");
}

test("nothing but the empty page is available without the secret", async () => {
  await writeFile(path.join(agent.config.downloadsDir, "oura.zip"), ZIP);
  for (const [method, route] of [
    ["GET", "/export/latest"],
    ["GET", "/status"],
    ["POST", "/start"],
    ["POST", "/otp"],
    ["POST", "/email-event"],
    ["POST", "/debug-export"],
    ["POST", "/upload-export"],
    ["POST", "/oura/connect"],
    ["POST", "/oura/daily"],
    ["GET", "/no-such-route"],
  ]) {
    for (const options of [
      { secret: "" },
      { secret: "wrong" },
      { secret: "", headers: { "x-moira-email": "me@example.com" } },
    ]) {
      const response = await agent.call(route, { method, ...options });
      assert.equal(response.status, 401, `${method} ${route}`);
      assert.deepEqual(Object.keys(await response.json()), ["error"]);
    }
  }
});

test("the page is served, the folder around it is not", async () => {
  for (const file of ["/", "/app.js", "/parser.js", "/styles.css", "/vendor/jszip.min.js"]) {
    const response = await fetch(agent.base + file);
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  }
  for (const file of ["/package.json", "/data/agent-state.json", "/downloads/oura.zip", "/server/oura-agent.mjs", "/.env"]) {
    assert.equal((await fetch(agent.base + file)).status, 401, file);
  }
});

test("a weak secret is refused", async () => {
  for (const secret of ["", "change-me"]) {
    await assert.rejects(createAgent({ ...agent.config, secret }), /MOIRA_AGENT_SECRET/);
  }
});

test("upload, then download the latest export", async () => {
  assert.equal((await agent.call("/export/latest")).status, 404);
  assert.equal((await agent.call("/upload-export", upload("../../évil name.zip", ZIP))).status, 200);
  assert.deepEqual(await readdir(agent.config.downloadsDir), ["évil-name.zip"]);

  const response = await agent.call("/export/latest");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), ZIP);
  assert.ok(response.headers.get("last-modified"));
  const { latestExport } = await (await agent.call("/status")).json();
  assert.equal(latestExport.name, "évil-name.zip");
});

test("only ZIP files are stored, and nothing is left of the others", async () => {
  assert.equal((await agent.call("/upload-export", upload("a.zip", Buffer.from("<html>")))).status, 400);
  assert.equal((await agent.call("/upload-export", upload("a.html", ZIP))).status, 400);
  assert.equal((await agent.call("/debug-export", post({ filename: "a.zip", contentBase64: "" }))).status, 400);
  assert.deepEqual(await readdir(agent.config.downloadsDir), []);
});

test("an export received by email", async () => {
  const body = { filename: "oura.zip", contentBase64: ZIP.toString("base64") };
  assert.equal((await agent.call("/debug-export", post(body))).status, 200);
  assert.deepEqual(await readFile(path.join(agent.config.downloadsDir, "oura.zip")), ZIP);
});

test("bad and oversized requests get an answer", async () => {
  assert.equal((await agent.call("/otp", { method: "POST", body: Buffer.from("{") })).status, 400);
  assert.equal((await agent.call("/otp", { method: "POST", body: Buffer.alloc(100_000, "1") })).status, 413);
  assert.equal((await agent.call("/health")).status, 200);
});

test("export job: waits for the login code, then reports", async () => {
  let received;
  const { call } = await start({
    runExport: async ({ email, report, waitForOtp }) => {
      assert.equal(email, "me@example.com");
      report("otp_wait", "Waiting");
      received = await waitForOtp();
      return { status: "downloaded", path: "/somewhere/private/oura.zip" };
    },
  });
  assert.equal((await call("/otp", post({ code: "123456" }))).status, 409, "nobody asked for a code yet");
  assert.equal((await call("/start", post())).status, 202);
  assert.equal((await call("/start", post())).status, 409, "one job at a time");
  assert.equal((await call("/otp", post({ code: "123 456" }))).status, 200);
  await until(async () => !(await (await call("/status")).json()).job.running);
  assert.equal(received, "123456");

  const text = await (await call("/status")).text();
  assert.match(text, /Downloaded oura\.zip/);
  assert.doesNotMatch(text, /somewhere|me@example\.com/);
});

test("a failed job can be started again", async () => {
  const { call } = await start({
    runExport: async () => {
      throw new Error("Chromium is missing\nlong technical details");
    },
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal((await call("/start", post())).status, 202);
    await until(async () => (await (await call("/status")).json()).job.phase === "failed");
  }
  assert.equal((await (await call("/status")).json()).job.message, "Chromium is missing");
});

// ── Oura API ───────────────────────────────────────────────────────────────

function fakeOura({ expiresIn = 3600 } = {}) {
  const calls = { token: [], data: [] };
  const fetch = async (url, options) => {
    if (String(url) === "https://api.ouraring.com/oauth/token") {
      calls.token.push(Object.fromEntries(options.body));
      const number = calls.token.length;
      return Response.json({ access_token: `access${number}`, refresh_token: `refresh${number}`, expires_in: expiresIn });
    }
    const { pathname, searchParams } = new URL(url);
    calls.data.push(options.headers.authorization);
    const next = pathname.endsWith("/sleep") && !searchParams.has("next_token") ? "page2" : null;
    return Response.json({ data: [{ day: searchParams.get("start_date"), page: next ? 1 : 2 }], next_token: next });
  };
  const env = { OURA_CLIENT_ID: "id", OURA_CLIENT_SECRET: "shh", MOIRA_PUBLIC_URL: "https://moira.example/" };
  return { calls, fetch, env };
}

async function connect({ call }) {
  const { url } = await (await call("/oura/connect", post())).json();
  const state = new URL(url).searchParams.get("state");
  const response = await call(`/oura/callback?code=abc&state=${state}`, { secret: "" });
  return { url: new URL(url), state, response };
}

test("connecting to Oura and reading days", async () => {
  const oura = fakeOura();
  const connected = await start(oura);
  assert.equal((await connected.call("/oura/daily", post({ start: "2026-01-01", end: "2026-01-02" }))).status, 502);

  const { url, state, response } = await connect(connected);
  assert.equal(url.searchParams.get("redirect_uri"), "https://moira.example/moira-agent/oura/callback");
  assert.equal(response.status, 303);
  const target = new URL(response.headers.get("location"), "https://moira.example/moira-agent/oura/callback");
  assert.equal(target.href, "https://moira.example/?oura=connected");
  assert.equal(oura.calls.token[0].code, "abc");
  const { mode } = await stat(path.join(connected.config.dataDir, "oura-tokens.json"));
  assert.equal(mode & 0o777, 0o600);

  const replay = await connected.call(`/oura/callback?code=evil&state=${state}`, { secret: "" });
  assert.match(replay.headers.get("location"), /oura=failed/);
  assert.equal(oura.calls.token.length, 1, "a login link works once");

  const answer = await connected.call("/oura/daily", post({ start: "2026-01-01", end: "2026-01-02" }));
  const data = await answer.json();
  assert.deepEqual(Object.keys(data), ["daily_sleep", "daily_readiness", "daily_activity", "sleep"]);
  assert.equal(data.sleep.length, 2, "all pages are read");
  assert.equal((await connected.call("/oura/daily", post({ start: "x", end: "2026-01-02" }))).status, 400);
});

test("a strange browser cannot attach another Oura account", async () => {
  const oura = fakeOura();
  const { call } = await start(oura);
  for (const query of ["code=evil", "code=evil&state=guess"]) {
    assert.match((await call(`/oura/callback?${query}`, { secret: "" })).headers.get("location"), /oura=failed/);
  }
  assert.equal(oura.calls.token.length, 0);
});

test("a refresh token is used once, even by simultaneous requests", async () => {
  const oura = fakeOura({ expiresIn: 1 });
  const connected = await start(oura);
  await connect(connected);
  const range = post({ start: "2026-01-01", end: "2026-01-02" });
  const answers = await Promise.all([connected.call("/oura/daily", range), connected.call("/oura/daily", range)]);
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200]);
  const used = oura.calls.token.slice(1).map((call) => call.refresh_token);
  assert.equal(new Set(used).size, used.length);
  await connected.call("/oura/daily", range);
  assert.equal(oura.calls.token.at(-1).refresh_token, `refresh${oura.calls.token.length - 1}`);
});
