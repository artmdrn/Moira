const { METRICS, cleanRecords, isRelevantExportEntry, lastDays, mergeRecords, parseOuraApi, parseOuraExport } =
  globalThis.Moira;

const metricLabels = {
  sleep_score: "Sleep score",
  readiness_score: "Readiness score",
  activity_score: "Activity score",
  resting_heart_rate: "Resting HR",
  hrv: "HRV",
  temperature_deviation: "Temp deviation",
};

const state = {
  records: cleanRecords(load("moira.records", [])),
  metric: "sleep_score",
  days: 14,
  autoSynced: false,
};

const $ = (id) => document.getElementById(id);
const rangeButtons = [...document.querySelectorAll(".range-button")];

const sampleRecords = [
  ["2026-05-01", 82, 78, 74, 53, 61, -0.1],
  ["2026-05-02", 88, 83, 79, 51, 68, 0.0],
  ["2026-05-03", 76, 70, 72, 57, 48, 0.2],
  ["2026-05-04", 91, 86, 80, 50, 72, -0.2],
  ["2026-05-05", 84, 81, 77, 52, 66, -0.1],
  ["2026-05-06", 79, 75, 73, 55, 58, 0.1],
  ["2026-05-07", 87, 84, 82, 51, 70, -0.1],
  ["2026-05-08", 72, 69, 68, 59, 43, 0.3],
  ["2026-05-09", 86, 82, 78, 52, 63, 0.0],
  ["2026-05-10", 89, 85, 84, 50, 74, -0.2],
  ["2026-05-11", 81, 79, 76, 54, 57, 0.1],
  ["2026-05-12", 93, 88, 81, 49, 77, -0.3],
  ["2026-05-13", 85, 80, 83, 52, 64, -0.1],
  ["2026-05-14", 78, 73, 75, 56, 50, 0.2],
].map(([date, sleep, readiness, activity, rhr, hrv, temp]) => ({
  date,
  sleep_score: sleep,
  readiness_score: readiness,
  activity_score: activity,
  resting_heart_rate: rhr,
  hrv,
  temperature_deviation: temp,
}));

// ── Import ─────────────────────────────────────────────────────────────────

$("fileInput").addEventListener("change", async (event) => {
  const files = [...event.target.files];
  const failures = [];
  let count = 0;
  for (const file of files) {
    try {
      const records = await parseFile(file);
      if (!records.length) throw new Error("no daily records in this file");
      addRecords(records);
      count += records.length;
    } catch (error) {
      const damaged = file.name.toLowerCase().endsWith(".zip") && /zip/i.test(error.message);
      failures.push(`${file.name}: ${damaged ? "this ZIP cannot be opened, download it again" : error.message}`);
    }
  }
  event.target.value = "";
  showStatus("importStatus", failures.length ? failures.join("\n") : `Imported ${count} daily records.`, failures.length);
});

$("loadSample").addEventListener("click", () => addRecords(sampleRecords));

$("clearData").addEventListener("click", () => {
  if (state.records.length && !confirm("Remove all records from this browser?")) return;
  state.records = [];
  localStorage.removeItem("moira.lastAgentImport");
  save("moira.records", state.records);
  render();
});

async function parseFile(file) {
  if (!file.name.toLowerCase().endsWith(".zip")) return parseOuraExport(await file.text(), file.name);
  const zip = await JSZip.loadAsync(file);
  const records = [];
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !isRelevantExportEntry(entry.name)) continue;
    records.push(...parseOuraExport(await entry.async("text"), entry.name));
  }
  return records;
}

function addRecords(records) {
  state.records = mergeRecords(state.records, records);
  save("moira.records", state.records);
  render();
}

// ── Server ─────────────────────────────────────────────────────────────────

const secret = () => localStorage.getItem("moira.agentSecret") ?? "";

async function server(path, { headers, ...options } = {}) {
  let response;
  try {
    response = await fetch(`/moira-agent${path}`, { ...options, headers: { "x-moira-secret": secret(), ...headers } });
  } catch {
    throw new Error("Moira's server does not answer.");
  }
  if (response.ok) return response;
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404 && !payload.error) throw new Error("There is no Moira server at this address.");
  const error = new Error(payload.error ?? `The server answered ${response.status}.`);
  error.status = response.status;
  throw error;
}

const postJson = (path, body = {}) =>
  server(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Runs a click handler, with the button disabled meanwhile and errors shown to the user. */
function onClick(id, action) {
  $(id).addEventListener("click", async () => {
    $(id).disabled = true;
    try {
      await action();
    } catch (error) {
      showStatus("serverStatus", error.message, true);
    } finally {
      $(id).disabled = false;
    }
  });
}

$("secretForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  localStorage.setItem("moira.agentSecret", $("agentSecret").value.trim());
  $("agentSecret").value = "";
  await refreshStatus();
});

onClick("forgetSecret", () => {
  localStorage.removeItem("moira.agentSecret");
  return refreshStatus();
});

onClick("connectOura", async () => {
  const { url } = await (await postJson("/oura/connect")).json();
  location.assign(url);
});

onClick("syncOura", () => syncOura($("startDate").value, $("endDate").value));

onClick("startAgent", async () => {
  await postJson("/start");
  await refreshStatus();
});

onClick("submitOtp", async () => {
  await postJson("/otp", { code: $("ouraOtp").value });
  $("ouraOtp").value = "";
  await refreshStatus();
});

onClick("importLatest", importLatestExport);

async function syncOura(start, end) {
  showStatus("serverStatus", "Syncing with Oura…");
  const records = parseOuraApi(await (await postJson("/oura/daily", { start, end })).json());
  addRecords(records);
  showStatus("serverStatus", `Synced ${new Set(records.map((record) => record.date)).size} days from Oura.`);
}

async function importLatestExport() {
  showStatus("serverStatus", "Fetching the latest export…");
  const blob = await (await server("/export/latest")).blob();
  const records = await parseFile(new File([blob], "oura-export.zip"));
  if (!records.length) throw new Error("The latest export has no daily records.");
  addRecords(records);
  showStatus("serverStatus", `Imported ${records.length} daily records from the latest export.`);
}

async function refreshStatus() {
  const connected = Boolean(secret());
  $("secretForm").hidden = connected;
  $("serverControls").hidden = !connected;
  if (!connected) return showStatus("serverStatus", "Optional. Enter the secret of your own Moira server to sync.");

  try {
    const { job, latestExport, oura } = await (await server("/status")).json();
    $("connectOura").hidden = !oura.configured;
    $("connectOura").textContent = oura.connected ? "Reconnect Oura" : "Connect Oura";
    $("syncRow").hidden = !oura.connected;
    $("importLatest").hidden = !latestExport;
    $("otpRow").hidden = job.phase !== "otp_wait";
    if (job.phase !== "idle") {
      showStatus("exportStatus", `${job.message} (${new Date(job.updatedAt).toLocaleString()})`, job.phase === "failed");
    }

    if (oura.connected && !state.autoSynced) {
      state.autoSynced = true;
      const newest = state.records.at(-1)?.date;
      // A week of overlap: Oura still corrects recent days.
      await syncOura(newest ? dayBefore(newest, 7) : $("startDate").value, $("endDate").value);
    }
    if (latestExport && localStorage.getItem("moira.lastAgentImport") !== latestExport.at) {
      localStorage.setItem("moira.lastAgentImport", latestExport.at); // also when it fails: do not repeat it forever
      await importLatestExport();
    }
  } catch (error) {
    if (error.status === 401) {
      localStorage.removeItem("moira.agentSecret");
      await refreshStatus(); // back to the form
    }
    showStatus("serverStatus", error.message, true);
  }
}

function showStatus(id, message, isError = false) {
  $(id).textContent = message;
  $(id).classList.toggle("error", Boolean(isError));
}

// ── View ───────────────────────────────────────────────────────────────────

$("metricSelect").addEventListener("change", (event) => {
  state.metric = event.target.value;
  render();
});

for (const button of rangeButtons) {
  button.addEventListener("click", () => {
    state.days = Number(button.dataset.days);
    render();
  });
}

function render() {
  const { metric } = state;
  const records = lastDays(state.records, state.days);
  const values = records.filter((record) => record[metric] !== null);
  const average = values.length ? values.reduce((sum, record) => sum + record[metric], 0) / values.length : null;
  // Low is good for a resting heart rate, and the temperature is best near zero.
  const rank = (record) =>
    metric === "resting_heart_rate"
      ? -record[metric]
      : metric === "temperature_deviation"
        ? -Math.abs(record[metric])
        : record[metric];
  const best = values.toSorted((a, b) => rank(b) - rank(a))[0];

  document.body.classList.toggle("has-data", state.records.length > 0);
  $("chartTitle").textContent = metricLabels[metric];
  $("daysLoaded").textContent = String(state.records.length);
  $("metricAverage").textContent = formatValue(average, metric);
  $("bestDay").textContent = best?.date ?? "–";
  $("latestValue").textContent = formatValue(values.at(-1)?.[metric], metric);
  for (const button of rangeButtons) {
    button.classList.toggle("active", Number(button.dataset.days) === state.days);
    button.setAttribute("aria-pressed", String(Number(button.dataset.days) === state.days));
  }
  renderTable(records);
  drawChart(values, metric);
}

function renderTable(records) {
  const rows = records.toReversed().map((record) => {
    const row = document.createElement("tr");
    row.append(...[record.date, ...METRICS.map((metric) => formatValue(record[metric], metric))].map(cell));
    return row;
  });
  if (!rows.length) {
    const empty = cell("Import an Oura export or load the sample data.");
    empty.colSpan = METRICS.length + 1;
    empty.className = "empty";
    const row = document.createElement("tr");
    row.append(empty);
    rows.push(row);
  }
  $("dataRows").replaceChildren(...rows);
}

function cell(text) {
  const element = document.createElement("td");
  element.textContent = text;
  return element;
}

function drawChart(records, metric) {
  const canvas = $("trendChart");
  // Draw at the size on screen, so that text and lines stay sharp and readable on a phone.
  const scale = window.devicePixelRatio || 1;
  const { width, height } = canvas.getBoundingClientRect();
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  context.scale(scale, scale);
  context.font = "13px system-ui, sans-serif";

  const padding = { top: 16, right: 16, bottom: 32, left: 58 };
  drawGrid(context, width, height, padding);
  context.fillStyle = "#647067";

  const points = records.map((record) => ({ date: record.date, time: Date.parse(record.date), value: record[metric] }));
  if (points.length < 2) {
    context.textAlign = "center";
    context.fillText(state.records.length ? "Not enough data for a trend" : "No data yet", width / 2, height / 2);
    return;
  }

  const values = points.map((point) => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const margin = (max - min || 1) * 0.15;
  const [first, last] = [points[0], points.at(-1)];
  const xFor = ({ time }) =>
    padding.left + ((time - first.time) / (last.time - first.time)) * (width - padding.left - padding.right);
  const yFor = (value) =>
    padding.top + ((max + margin - value) / (max - min + 2 * margin)) * (height - padding.top - padding.bottom);

  context.strokeStyle = "#1f7a5a";
  context.lineWidth = 2.5;
  context.lineJoin = "round";
  context.beginPath();
  points.forEach((point, index) => context[index ? "lineTo" : "moveTo"](xFor(point), yFor(point.value)));
  context.stroke();

  if (points.length <= 60) {
    context.fillStyle = "#1f7a5a";
    for (const point of points) {
      context.beginPath();
      context.arc(xFor(point), yFor(point.value), 3.5, 0, Math.PI * 2);
      context.fill();
    }
  }

  context.fillStyle = "#647067";
  context.textBaseline = "middle";
  context.textAlign = "right";
  context.fillText(formatValue(max, metric), padding.left - 8, yFor(max));
  if (max !== min) context.fillText(formatValue(min, metric), padding.left - 8, yFor(min));
  context.textBaseline = "alphabetic";
  context.textAlign = "left";
  context.fillText(first.date, padding.left, height - 8);
  context.textAlign = "right";
  context.fillText(last.date, width - padding.right, height - 8);
}

function drawGrid(context, width, height, padding) {
  context.strokeStyle = "#d9e0da";
  context.lineWidth = 1;
  for (let index = 0; index < 5; index += 1) {
    const y = padding.top + (index / 4) * (height - padding.top - padding.bottom);
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(width - padding.right, y);
    context.stroke();
  }
}

function formatValue(value, metric) {
  if (!Number.isFinite(value)) return "–";
  if (metric === "temperature_deviation") {
    const rounded = Math.round(value * 10) / 10 || 0; // no "-0.0"
    return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} °C`;
  }
  if (metric === "resting_heart_rate") return `${Math.round(value)} bpm`;
  if (metric === "hrv") return `${Math.round(value)} ms`;
  return String(Math.round(value));
}

// ── Helpers ────────────────────────────────────────────────────────────────

function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function dayBefore(date, days) {
  return new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);
}

// ── Start ──────────────────────────────────────────────────────────────────

$("endDate").value = today();
$("startDate").value = dayBefore(today(), 89);
localStorage.removeItem("moira.agentEmail"); // an address was used as a password before
render();
new ResizeObserver(render).observe($("trendChart"));

// Opened as a file there is no server to talk to.
if (location.protocol === "file:") {
  $("serverPanel").hidden = true;
} else {
  const outcome = new URLSearchParams(location.search).get("oura");
  if (outcome) history.replaceState(null, "", location.pathname);
  refreshStatus().then(() => {
    if (outcome === "failed") showStatus("serverStatus", "Oura was not connected. Try again.", true);
  });
  setInterval(() => {
    if (!document.hidden && secret()) refreshStatus();
  }, 15_000);
}
