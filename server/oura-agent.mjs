import http from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(rootDir, "data");
const downloadsDir = path.join(rootDir, "downloads");
const debugDir = path.join(dataDir, "debug");
const profileDir = path.join(dataDir, "oura-profile");
const stateFile = path.join(dataDir, "agent-state.json");
const exportUrl = "https://membership.ouraring.com/data-export";

const config = {
  port: Number(process.env.PORT ?? 8096),
  email: process.env.MOIRA_OURA_EMAIL ?? "",
  secret: process.env.MOIRA_AGENT_SECRET ?? "",
  allowEmailAuth: process.env.MOIRA_ALLOW_EMAIL_AUTH === "true",
  headless: process.env.MOIRA_HEADLESS !== "false",
};

const job = {
  running: false,
  phase: "idle",
  message: "Idle",
  email: config.email,
  startedAt: null,
  updatedAt: new Date().toISOString(),
  lastDownload: null,
  error: null,
  lastEmailEvent: null,
};

let pendingOtp = null;

process.on("SIGTERM", () => process.exit(0));

await mkdir(dataDir, { recursive: true });
await mkdir(downloadsDir, { recursive: true });
await mkdir(debugDir, { recursive: true });
await loadState();

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);

    if (request.method === "GET" && url.pathname === "/health") {
      return json(response, 200, { ok: true });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      await refreshLastDownload();
      return json(response, 200, { job });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });
      if (job.running) return json(response, 409, { error: "Export job is already running", job });
      runExportJob().catch((error) => setJob("failed", error.message, { error: error.stack ?? error.message }));
      return json(response, 202, { job });
    }

    if (request.method === "POST" && url.pathname === "/otp") {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });
      const body = await readJson(request);
      const code = String(body.code ?? "").replace(/\D/g, "");
      if (code.length < 4) return json(response, 400, { error: "OTP code must contain at least 4 digits" });
      pendingOtp = code;
      setJob("otp_received", "OTP received. Continuing login.");
      return json(response, 200, { ok: true, job });
    }

    if (request.method === "POST" && url.pathname === "/email-event") {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });
      const body = await readJson(request);
      job.lastEmailEvent = {
        at: new Date().toISOString(),
        from: String(body.from ?? "").slice(0, 200),
        subject: String(body.subject ?? "").slice(0, 200),
        codes: Number(body.codes ?? 0),
        ouraCode: Boolean(body.ouraCode),
        ouraReady: Boolean(body.ouraReady),
        attachmentReceived: Boolean(body.attachmentReceived),
      };
      job.updatedAt = new Date().toISOString();
      await saveState();
      return json(response, 200, { ok: true });
    }

    if (request.method === "POST" && url.pathname === "/debug-export") {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });
      const body = await readJson(request);
      const filename = safeFilename(body.filename || `debug-export-${Date.now()}.zip`);
      const content = String(body.contentBase64 ?? "");
      if (!content) return json(response, 400, { error: "Missing contentBase64" });
      const target = path.join(downloadsDir, filename.endsWith(".zip") ? filename : `${filename}.zip`);
      await writeFile(target, Buffer.from(content, "base64"));
      setJob("debug_export_received", `Received ${path.basename(target)} by email.`, { lastDownload: target });
      return json(response, 200, { ok: true, path: target });
    }

    if (request.method === "POST" && url.pathname === "/upload-export") {
      if (!authorized(request)) return json(response, 401, { error: "Unauthorized" });
      const headerFilename = decodeURIComponent(String(request.headers["x-filename"] ?? ""));
      const filename = safeFilename(headerFilename || `uploaded-export-${Date.now()}.zip`);
      if (!filename.toLowerCase().endsWith(".zip")) return json(response, 400, { error: "Only ZIP exports are accepted" });
      const content = await readBuffer(request);
      if (!content.length) return json(response, 400, { error: "Uploaded file is empty" });
      const target = path.join(downloadsDir, filename);
      await writeFile(target, content);
      setJob("uploaded_export_received", `Received ${path.basename(target)} from browser upload.`, { lastDownload: target });
      return json(response, 200, { ok: true, path: target, job });
    }

    if (request.method === "GET" && url.pathname === "/export/latest") {
      const latest = await latestExportFile();
      if (!latest) return json(response, 404, { error: "No export has been downloaded yet" });
      response.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${path.basename(latest)}"`,
      });
      return createReadStream(latest).pipe(response);
    }

    return json(response, 404, { error: "Not found" });
  } catch (error) {
    return json(response, 500, { error: error.message });
  }
});

server.listen(config.port, "127.0.0.1", () => {
  console.log(`Oura export agent listening on 127.0.0.1:${config.port}`);
});

async function runExportJob() {
  setJob("starting", "Opening persistent Oura browser session.", {
    running: true,
    startedAt: new Date().toISOString(),
    error: null,
  });

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: config.headless,
    acceptDownloads: true,
    downloadsPath: downloadsDir,
    viewport: { width: 1360, height: 900 },
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(15_000);
    await page.goto(exportUrl, { waitUntil: "domcontentloaded" });
    await settlePage(page);
    await ensureLoggedIn(page);

    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    await page.goto(exportUrl, { waitUntil: "domcontentloaded" });
    await settlePage(page);
    await ensureLoggedIn(page);
    await dismissCookiePrompts(page);
    setJob("export_page", "Looking for export request or download controls.");

    await captureDebug(page, "export-page");
    const result = await requestOrDownloadExport(page);
    if (result.status === "downloaded") {
      setJob("downloaded", `Downloaded ${path.basename(result.path)}.`, { lastDownload: result.path });
    } else if (result.status === "requested") {
      setJob("requested", "Export request submitted. Oura may need time to prepare the file.");
    } else if (result.status === "pending") {
      setJob("pending", "Oura says the export request is pending.");
    } else {
      await captureDebug(page, "no-action");
      throw new Error("Could not find an export request or download control on the Membership Hub page.");
    }
  } finally {
    await context.close();
    job.running = false;
    job.updatedAt = new Date().toISOString();
    await saveState();
  }
}

async function ensureLoggedIn(page) {
  await dismissCookiePrompts(page);
  if (await needsEmail(page)) {
    setJob("email", `Submitting login email ${config.email}.`);
    await fillEmail(page, config.email);
    setJob("otp_wait", "Waiting for Oura login code.");
    const otp = await waitForOtp();
    await fillOtp(page, otp);
    await settlePage(page);
  }
}

async function settlePage(page) {
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await Promise.race([
    emailInput(page).first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => {}),
    page.locator("body").getByText(/download|demande|request|export|membership/i).first().waitFor({ timeout: 5_000 }).catch(() => {}),
  ]);
  await page.waitForTimeout(500);
}

async function needsEmail(page) {
  return (await emailInput(page).count()) > 0;
}

async function fillEmail(page, email) {
  const input = emailInput(page).first();
  await input.click();
  await input.fill(email);
  await clickFirst(page, [
    /continue/i,
    /sign in/i,
    /log in/i,
    /send/i,
    /next/i,
    /continuer/i,
    /connexion/i,
    /envoyer/i,
    /suivant/i,
  ]);
}

function emailInput(page) {
  return page.locator(
    [
      'input[type="email"]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[placeholder*="email" i]',
      'input[autocomplete="email"]',
    ].join(", "),
  );
}

async function fillOtp(page, code) {
  const oneTimeInput = page.locator('input[autocomplete="one-time-code"], input[name*="code" i]').first();
  if ((await oneTimeInput.count()) > 0) {
    await oneTimeInput.fill(code);
  } else {
    const digitInputs = page.locator('input[inputmode="numeric"], input[type="tel"], input[type="text"]');
    const count = await digitInputs.count();
    for (let index = 0; index < Math.min(count, code.length); index += 1) {
      await digitInputs.nth(index).fill(code[index]);
    }
  }

  await clickFirst(page, [/verify/i, /continue/i, /submit/i, /sign in/i, /v[eé]rifier/i, /continuer/i]).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function requestOrDownloadExport(page) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (/demande envoy[ée]e|request sent|en attente|pending/i.test(bodyText)) {
    const download = await clickAndWaitForDownload(page, downloadPatterns());
    if (download) return { status: "downloaded", path: download };
    return { status: "pending" };
  }

  const download = await clickAndWaitForDownload(page, downloadPatterns());
  if (download) return { status: "downloaded", path: download };

  const downloadPromise = page.waitForEvent("download", { timeout: 45_000 }).catch(() => null);
  const clicked = await clickFirst(page, requestPatterns()).catch(() => false);

  if (!clicked) return { status: "no_action" };

  const requestDownload = await downloadPromise;
  if (!requestDownload) return { status: "requested" };

  const target = path.join(downloadsDir, requestDownload.suggestedFilename());
  await requestDownload.saveAs(target);
  return { status: "downloaded", path: target };
}

async function clickAndWaitForDownload(page, patterns) {
  const downloadPromise = page.waitForEvent("download", { timeout: 20_000 }).catch(() => null);
  const clicked = await clickFirst(page, patterns).catch(() => false);
  if (!clicked) return null;
  const download = await downloadPromise;
  if (!download) return null;
  const target = path.join(downloadsDir, download.suggestedFilename());
  await download.saveAs(target);
  return target;
}

function downloadPatterns() {
  return [
    /download/i,
    /download data/i,
    /download export/i,
    /t[eé]l[eé]charger/i,
    /t[eé]l[eé]charger les donn[ée]es/i,
    /indir/i,
    /let[oö]lt/i,
  ];
}

function requestPatterns() {
  return [
    /request/i,
    /request data/i,
    /request export/i,
    /export/i,
    /prepare/i,
    /send/i,
    /demander/i,
    /demande/i,
    /demander vos donn[ée]es/i,
    /exporter/i,
    /envoyer/i,
    /iste/i,
    /talep/i,
    /k[eé]r/i,
    /adat/i,
  ];
}

async function clickFirst(page, patterns) {
  for (const pattern of patterns) {
    const locators = [
      page.getByRole("button", { name: pattern }).first(),
      page.getByRole("link", { name: pattern }).first(),
      page.locator("button, a, [role='button']", { hasText: pattern }).first(),
      page.getByText(pattern).first(),
    ];

    for (const locator of locators) {
      if ((await locator.count()) > 0 && await locator.isVisible().catch(() => false)) {
        if (await locator.isDisabled?.().catch(() => false)) continue;
        await locator.click();
        return true;
      }
    }
  }
  return false;
}

async function dismissCookiePrompts(page) {
  await clickFirst(page, [/accept/i, /agree/i, /ok/i]).catch(() => {});
}

function waitForOtp() {
  pendingOtp = null;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (pendingOtp) {
        const code = pendingOtp;
        pendingOtp = null;
        clearInterval(timer);
        resolve(code);
      } else if (Date.now() - started > 10 * 60 * 1000) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for Oura OTP."));
      }
    }, 1000);
  });
}

function authorized(request) {
  if (config.secret && request.headers["x-moira-secret"] === config.secret) return true;
  return config.allowEmailAuth && config.email && requestEmail(request) === config.email.toLowerCase();
}

function requestEmail(request) {
  return String(request.headers["x-moira-email"] ?? "").trim().toLowerCase();
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readBuffer(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function json(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

function safeFilename(value) {
  return String(value)
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, "-")
    .slice(0, 120);
}

function setJob(phase, message, extra = {}) {
  Object.assign(job, extra, {
    phase,
    message,
    updatedAt: new Date().toISOString(),
  });
  saveState().catch(() => {});
}

async function captureDebug(page, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.join(debugDir, `${stamp}-${label}`);
  await writeFile(`${base}.txt`, await page.locator("body").innerText().catch((error) => String(error)));
  await writeFile(`${base}.html`, await page.content().catch((error) => String(error)));
  await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
}

async function latestExportFile() {
  const files = await readdir(downloadsDir).catch(() => []);
  const zipFiles = await Promise.all(
    files
      .filter((file) => file.toLowerCase().endsWith(".zip"))
      .map(async (file) => {
        const absolute = path.join(downloadsDir, file);
        return { absolute, mtime: (await stat(absolute)).mtimeMs };
      }),
  );
  return zipFiles.sort((a, b) => b.mtime - a.mtime)[0]?.absolute ?? null;
}

async function refreshLastDownload() {
  const latest = await latestExportFile();
  if (latest && latest !== job.lastDownload) {
    job.lastDownload = latest;
    job.updatedAt = new Date().toISOString();
    await saveState();
  }
}

async function loadState() {
  if (!existsSync(stateFile)) return;
  try {
    const previous = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(stateFile, "utf8")));
    Object.assign(job, previous, { running: false });
    if (previous.running || ["starting", "email", "otp_wait", "otp_received", "export_page"].includes(previous.phase)) {
      job.phase = "interrupted";
      job.message = "Previous agent run was interrupted before completion.";
      job.updatedAt = new Date().toISOString();
      await saveState();
    }
  } catch {
    await saveState();
  }
}

async function saveState() {
  await writeFile(stateFile, JSON.stringify(job, null, 2));
}
