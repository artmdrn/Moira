// Moira's server: serves the dashboard and keeps your Oura data flowing into it.
// Everything except the empty page itself needs MOIRA_AGENT_SECRET.
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { runMembershipExport } from "./membership-export.mjs";
import { createOuraApi, OuraError } from "./oura-api.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;
const LIMITS = { json: 64 * 1024, emailedExport: 36 * MB, upload: 256 * MB };
const OTP_TIMEOUT = 10 * 60_000;

// The only files that can be downloaded without the secret. Never serve the folder itself:
// data/ holds your Oura login and downloads/ your health data.
const PAGE = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/parser.js": ["parser.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/vendor/jszip.min.js": ["vendor/jszip.min.js", "text/javascript; charset=utf-8"],
};
const PAGE_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-cache",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function configFrom(env) {
  const publicUrl = (env.MOIRA_PUBLIC_URL ?? "").replace(/\/+$/, "");
  return {
    port: Number(env.PORT || 8096),
    secret: env.MOIRA_AGENT_SECRET ?? "",
    email: env.MOIRA_OURA_EMAIL ?? "",
    headless: env.MOIRA_HEADLESS !== "false",
    clientId: env.OURA_CLIENT_ID ?? "",
    clientSecret: env.OURA_CLIENT_SECRET ?? "",
    redirectUri: publicUrl && `${publicUrl}/moira-agent/oura/callback`,
    dataDir: path.resolve(rootDir, env.MOIRA_DATA_DIR || "data"),
    downloadsDir: path.resolve(rootDir, env.MOIRA_DOWNLOADS_DIR || "downloads"),
  };
}

export async function createAgent(config, { fetch, runExport = runMembershipExport } = {}) {
  if (config.secret.length < 16) {
    throw new Error("Set MOIRA_AGENT_SECRET to at least 16 random characters, for example: openssl rand -hex 24");
  }

  const { dataDir, downloadsDir } = config;
  const debugDir = path.join(dataDir, "debug");
  const stateFile = path.join(dataDir, "agent-state.json");
  for (const dir of [dataDir, downloadsDir, debugDir]) await mkdir(dir, { recursive: true, mode: 0o700 });

  const oura = createOuraApi({ ...config, tokenFile: path.join(dataDir, "oura-tokens.json"), fetch });
  const secretHash = sha256(config.secret);
  const job = await loadJob();
  let otp = null; // { resolve, reject } while a login is waiting for its code
  let saving = Promise.resolve();

  // ── Job ────────────────────────────────────────────────────────────────

  async function loadJob() {
    const saved = await readFile(stateFile, "utf8").then(JSON.parse).catch(() => ({}));
    const fresh = { phase: "idle", message: "Idle", running: false, startedAt: null, lastEmailEvent: null };
    const loaded = { updatedAt: new Date().toISOString() };
    for (const key of Object.keys(fresh)) loaded[key] = saved[key] ?? fresh[key];
    if (loaded.running) {
      Object.assign(loaded, { running: false, phase: "interrupted", message: "The last export run was interrupted." });
    }
    return loaded;
  }

  function setJob(phase, message, extra = {}) {
    Object.assign(job, extra, { phase, message, updatedAt: new Date().toISOString() });
    const text = JSON.stringify(job, null, 2);
    saving = saving.then(() => writeFile(stateFile, text, { mode: 0o600 })).catch((error) => console.error(error));
  }

  function waitForOtp() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No login code arrived within 10 minutes.")), OTP_TIMEOUT);
      otp = {
        resolve: (code) => {
          clearTimeout(timer);
          otp = null;
          resolve(code);
        },
        stop: () => {
          clearTimeout(timer);
          otp = null;
        },
      };
    });
  }

  function startExport() {
    if (!config.email) throw new HttpError(409, "Set MOIRA_OURA_EMAIL on the server first.");
    if (job.running) throw new HttpError(409, "An export is already running.");
    setJob("starting", "Opening the Oura browser session.", { running: true, startedAt: new Date().toISOString() });
    runExport({
      email: config.email,
      headless: config.headless,
      profileDir: path.join(dataDir, "oura-profile"),
      downloadsDir,
      debugDir,
      safeFilename,
      report: setJob,
      waitForOtp,
    })
      .then((result) => {
        const messages = {
          downloaded: () => `Downloaded ${path.basename(result.path)}.`,
          requested: () => "Export requested. Oura needs some time to prepare the file.",
          pending: () => "Oura is still preparing the export.",
        };
        setJob(result.status, messages[result.status](), { running: false });
      })
      .catch((error) => {
        console.error(error);
        setJob("failed", error.message.split("\n")[0], { running: false });
      })
      .finally(() => otp?.stop());
  }

  // ── Exports on disk ────────────────────────────────────────────────────

  async function latestExport() {
    const found = [];
    for (const name of await readdir(downloadsDir)) {
      if (!name.toLowerCase().endsWith(".zip")) continue;
      const file = path.join(downloadsDir, name);
      const { mtime, size } = await stat(file);
      found.push({ file, name, mtime, size });
    }
    return found.sort((a, b) => b.mtime - a.mtime)[0] ?? null;
  }

  /** Written aside first, so that a broken upload never becomes the latest export. */
  async function storeExport(name, source) {
    const target = path.join(downloadsDir, name);
    const partial = `${target}.${process.pid}.${Date.now()}.part`;
    try {
      await pipeline(source, createWriteStream(partial, { mode: 0o600 }));
      if (!(await isZip(partial))) throw new HttpError(400, "This is not a ZIP file.");
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  // ── Routes ─────────────────────────────────────────────────────────────

  const routes = {
    "GET /status": async (_request, response) => {
      const latest = await latestExport();
      json(response, 200, {
        job,
        latestExport: latest && { name: latest.name, at: latest.mtime.toISOString() },
        oura: { configured: oura.configured, connected: await oura.connected() },
      });
    },

    "POST /start": async (_request, response) => {
      startExport();
      json(response, 202, { job });
    },

    "POST /otp": async (request, response) => {
      const code = String((await readJson(request)).code ?? "").replace(/\D/g, "");
      if (code.length < 4 || code.length > 8) throw new HttpError(400, "A login code has 4 to 8 digits.");
      if (!otp) throw new HttpError(409, "No login is waiting for a code.");
      setJob("otp_received", "Login code received.");
      otp.resolve(code);
      json(response, 200, { job });
    },

    "POST /email-event": async (request, response) => {
      const body = await readJson(request);
      job.lastEmailEvent = {
        at: new Date().toISOString(),
        from: String(body.from ?? "").slice(0, 200),
        subject: String(body.subject ?? "").slice(0, 200),
        ouraCode: Boolean(body.ouraCode),
        ouraReady: Boolean(body.ouraReady),
        attachmentReceived: Boolean(body.attachmentReceived),
      };
      setJob(job.phase, job.message);
      json(response, 200, { ok: true });
    },

    // An export that the email worker found in a message.
    "POST /debug-export": async (request, response) => {
      const body = await readJson(request, LIMITS.emailedExport);
      const name = zipName(body.filename);
      await storeExport(name, [Buffer.from(String(body.contentBase64 ?? ""), "base64")]);
      if (!job.running) setJob("export_received", `Received ${name} by email.`);
      json(response, 200, { job });
    },

    "POST /upload-export": async (request, response) => {
      const name = zipName(decode(request.headers["x-filename"]));
      await storeExport(name, limited(request, LIMITS.upload));
      if (!job.running) setJob("export_received", `Received ${name}.`);
      json(response, 200, { job });
    },

    "GET /export/latest": async (_request, response) => {
      const latest = await latestExport();
      if (!latest) throw new HttpError(404, "There is no export on the server yet.");
      response.writeHead(200, {
        "content-type": "application/zip",
        "content-length": latest.size,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(latest.name)}`,
        "last-modified": latest.mtime.toUTCString(),
        "cache-control": "no-store",
      });
      await pipeline(createReadStream(latest.file), response);
    },

    "POST /oura/connect": async (_request, response) => json(response, 200, { url: oura.authorizeUrl() }),

    "POST /oura/daily": async (request, response) => {
      const { start, end } = await readJson(request);
      if (!isDate(start) || !isDate(end) || start > end) throw new HttpError(400, "Choose a valid date range.");
      json(response, 200, await oura.daily(start, end));
    },
  };

  async function ouraCallback(params, response) {
    let result = "connected";
    try {
      await oura.finish(params.get("state"), params.get("code"));
    } catch (error) {
      if (!(error instanceof OuraError)) console.error(error);
      result = "failed";
    }
    // Relative: works both behind /moira-agent and at the root of a domain.
    response.writeHead(303, { location: `../../?oura=${result}`, "referrer-policy": "no-referrer" }).end();
  }

  async function handle(request, response) {
    const url = new URL(request.url, "http://agent");
    const page = request.method === "GET" && PAGE[url.pathname];
    if (page) {
      response.writeHead(200, { ...PAGE_HEADERS, "content-type": page[1] });
      return response.end(await readFile(path.join(rootDir, page[0])));
    }

    const route = url.pathname.replace(/^\/moira-agent(?=\/)/, "");
    if (request.method === "GET" && route === "/health") return json(response, 200, { ok: true });
    // Oura sends the browser here without the secret. The one-time `state` protects it.
    if (request.method === "GET" && route === "/oura/callback") return ouraCallback(url.searchParams, response);

    if (!timingSafeEqual(sha256(String(request.headers["x-moira-secret"] ?? "")), secretHash)) {
      throw new HttpError(401, "Wrong or missing agent secret.");
    }
    const handler = routes[`${request.method} ${route}`];
    if (!handler) throw new HttpError(404, "Not found");
    return handler(request, response);
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      const status = error instanceof HttpError ? error.status : error instanceof OuraError ? 502 : 500;
      if (status === 500) console.error(error);
      if (response.headersSent) return response.destroy();
      if (!request.complete) response.setHeader("connection", "close");
      return json(response, status, { error: status === 500 ? "Something went wrong. See the server log." : error.message });
    });
  });
  server.requestTimeout = 10 * 60_000;
  return server;
}

function sha256(value) {
  return createHash("sha256").update(value).digest();
}

function isDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") && !Number.isNaN(Date.parse(value));
}

function decode(value) {
  try {
    return decodeURIComponent(String(value ?? ""));
  } catch {
    throw new HttpError(400, "Bad file name.");
  }
}

function safeFilename(value) {
  return (
    String(value)
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^[.-]+/, "")
      .slice(-120) || "oura-export.zip"
  );
}

function zipName(value) {
  const name = safeFilename(value || `oura-export-${Date.now()}.zip`);
  if (!name.toLowerCase().endsWith(".zip")) throw new HttpError(400, "Only ZIP exports are accepted.");
  return name;
}

async function isZip(file) {
  const handle = await open(file);
  try {
    const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    return buffer.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  } finally {
    await handle.close();
  }
}

async function* limited(request, limit) {
  // Checked first, because breaking off in the middle closes the connection without an answer.
  if (Number(request.headers["content-length"]) > limit) throw new HttpError(413, "This file is too large.");
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "This file is too large.");
    yield chunk;
  }
}

async function readJson(request, limit = LIMITS.json) {
  const chunks = [];
  for await (const chunk of limited(request, limit)) chunks.push(chunk);
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (value && typeof value === "object") return value;
  } catch {
    // Reported below.
  }
  throw new HttpError(400, "Expected a JSON object.");
}

function json(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(payload));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const config = configFrom(process.env);
  try {
    const server = await createAgent(config);
    server.listen(config.port, "127.0.0.1", () => console.log(`Moira: http://127.0.0.1:${config.port}`));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  process.on("SIGTERM", () => process.exit(0));
}
