const state = {
  records: loadStoredRecords(),
  metric: "sleep_score",
  days: 14,
};

const metricLabels = {
  sleep_score: "Sleep score",
  readiness_score: "Readiness score",
  activity_score: "Activity score",
  resting_heart_rate: "Resting HR",
  hrv_balance: "HRV",
  temperature_deviation: "Temp deviation",
};

const selectors = {
  fileInput: document.querySelector("#fileInput"),
  ouraToken: document.querySelector("#ouraToken"),
  startDate: document.querySelector("#startDate"),
  endDate: document.querySelector("#endDate"),
  syncOura: document.querySelector("#syncOura"),
  syncStatus: document.querySelector("#syncStatus"),
  agentEmail: document.querySelector("#agentEmail"),
  saveAgentEmail: document.querySelector("#saveAgentEmail"),
  clearAgentEmail: document.querySelector("#clearAgentEmail"),
  ouraOtp: document.querySelector("#ouraOtp"),
  startAgent: document.querySelector("#startAgent"),
  submitOtp: document.querySelector("#submitOtp"),
  importLatest: document.querySelector("#importLatest"),
  uploadSelected: document.querySelector("#uploadSelected"),
  agentStatus: document.querySelector("#agentStatus"),
  metricSelect: document.querySelector("#metricSelect"),
  rangeButtons: [...document.querySelectorAll(".range-button")],
  daysLoaded: document.querySelector("#daysLoaded"),
  metricAverage: document.querySelector("#metricAverage"),
  bestDay: document.querySelector("#bestDay"),
  latestValue: document.querySelector("#latestValue"),
  chartTitle: document.querySelector("#chartTitle"),
  chart: document.querySelector("#trendChart"),
  dataRows: document.querySelector("#dataRows"),
  loadSample: document.querySelector("#loadSample"),
  clearData: document.querySelector("#clearData"),
};

const ouraEndpoints = [
  { name: "daily_sleep", path: "daily_sleep" },
  { name: "daily_readiness", path: "daily_readiness" },
  { name: "daily_activity", path: "daily_activity" },
];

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
  hrv_balance: hrv,
  temperature_deviation: temp,
}));

selectors.fileInput.addEventListener("change", async (event) => {
  const files = [...event.target.files];
  const uploadOnly = selectors.fileInput.dataset.uploadOnly === "true";
  const parsed = [];

  try {
    for (const file of files) {
      appendRecords(parsed, await parseImportedFile(file));
    }

    if (parsed.length) {
      state.records = mergeRecords(state.records, parsed);
      storeRecords();
      render();
    }
  } catch (error) {
    if (!uploadOnly && files.length === 1 && files[0].name.toLowerCase().endsWith(".zip") && agentEmail()) {
      try {
        await uploadExportToAgent(files[0]);
        alert(`Could not parse locally, so I uploaded ${files[0].name} to the agent for debugging.`);
      } catch (uploadError) {
        alert(`Could not parse file: ${error.message}\nUpload also failed: ${uploadError.message}`);
      }
    } else if (!uploadOnly || !agentEmail()) {
      alert(`Could not parse file: ${error.message}`);
    }
  } finally {
    selectors.fileInput.dataset.uploadOnly = "";
    event.target.value = "";
  }
});

selectors.metricSelect.addEventListener("change", (event) => {
  state.metric = event.target.value;
  render();
});

selectors.rangeButtons.forEach((button) => {
  button.addEventListener("click", () => {
    state.days = Number(button.dataset.days);
    selectors.rangeButtons.forEach((item) => item.classList.toggle("active", item === button));
    render();
  });
});

selectors.loadSample.addEventListener("click", () => {
  state.records = mergeRecords(state.records, sampleRecords);
  storeRecords();
  render();
});

selectors.clearData.addEventListener("click", () => {
  state.records = [];
  storeRecords();
  render();
});

selectors.syncOura.addEventListener("click", async () => {
  const token = selectors.ouraToken.value.trim();
  if (!token) {
    setSyncStatus("Paste an Oura personal access token first.", true);
    selectors.ouraToken.focus();
    return;
  }

  selectors.syncOura.disabled = true;
  setSyncStatus("Syncing daily sleep, readiness, and activity from Oura...");

  try {
    const records = await fetchOuraDailyRecords(token, selectors.startDate.value, selectors.endDate.value);
    state.records = mergeRecords(state.records, records);
    storeRecords();
    render();
    setSyncStatus(`Synced ${records.length} daily records from Oura.`);
  } catch (error) {
    setSyncStatus(error.message, true);
  } finally {
    selectors.syncOura.disabled = false;
  }
});

selectors.saveAgentEmail.addEventListener("click", async () => {
  const email = selectors.agentEmail.value.trim().toLowerCase();
  if (!email) {
    setAgentStatus("Enter your Oura email first.", true);
    selectors.agentEmail.focus();
    return;
  }

  localStorage.setItem("moira.agentEmail", email);
  localStorage.removeItem("moira.agentSecret");
  setAgentStatus("Email saved on this device.");
  await refreshAgentStatus();
});

selectors.clearAgentEmail.addEventListener("click", () => {
  localStorage.removeItem("moira.agentEmail");
  localStorage.removeItem("moira.agentSecret");
  selectors.agentEmail.value = "";
  setAgentStatus("Email cleared on this device.");
});

selectors.startAgent.addEventListener("click", async () => {
  await callAgent("/start", { method: "POST" });
  await refreshAgentStatus();
});

selectors.submitOtp.addEventListener("click", async () => {
  const code = selectors.ouraOtp.value.trim();
  if (!code) {
    setAgentStatus("Enter the Oura login code first.", true);
    selectors.ouraOtp.focus();
    return;
  }

  await callAgent("/otp", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  selectors.ouraOtp.value = "";
  await refreshAgentStatus();
});

selectors.importLatest.addEventListener("click", async () => {
  await importLatestAgentExport({ force: true });
});

selectors.uploadSelected.addEventListener("click", () => {
  selectors.fileInput.dataset.uploadOnly = "true";
  selectors.fileInput.click();
});

async function importLatestAgentExport({ force = false } = {}) {
  try {
    setAgentStatus("Downloading latest export from the agent...");
    const response = await fetch("/moira-agent/export/latest");
    if (!response.ok) throw new Error(await response.text());
    const blob = await response.blob();
    const signature = `${blob.size}:${response.headers.get("last-modified") ?? ""}`;
    if (!force && localStorage.getItem("moira.lastAgentImport") === signature) return;
    const file = new File([blob], "oura-export.zip", { type: "application/zip" });
    const records = await parseImportedFile(file);
    state.records = mergeRecords(state.records, records);
    storeRecords();
    localStorage.setItem("moira.lastAgentImport", signature);
    render();
    setAgentStatus(`Imported ${records.length} records from latest agent export.`);
  } catch (error) {
    setAgentStatus(`Could not import latest export: ${error.message}`, true);
  }
}

async function callAgent(path, options = {}) {
  try {
    setAgentStatus("Contacting export agent...");
    const response = await fetch(`/moira-agent${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        ...(agentEmail() ? { "x-moira-email": agentEmail() } : {}),
        ...(options.headers ?? {}),
      },
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? response.statusText);
    setAgentStatus(payload.job?.message ?? "Agent request accepted.");
    return payload;
  } catch (error) {
    setAgentStatus(error.message, true);
    throw error;
  }
}

function agentEmail() {
  return (selectors.agentEmail.value.trim() || localStorage.getItem("moira.agentEmail") || "").toLowerCase();
}

async function refreshAgentStatus() {
  try {
    const response = await fetch("/moira-agent/status");
    if (!response.ok) throw new Error("Agent is not reachable.");
    const payload = await response.json();
    const updated = payload.job?.updatedAt ? new Date(payload.job.updatedAt).toLocaleString() : "";
    setAgentStatus(`${payload.job?.phase ?? "unknown"}: ${payload.job?.message ?? ""} ${updated}`.trim());
    if (payload.job?.phase === "downloaded" || payload.job?.lastDownload) {
      await importLatestAgentExport();
    }
  } catch {
    setAgentStatus("Agent is not running on this server.", true);
  }
}

function setAgentStatus(message, isError = false) {
  selectors.agentStatus.textContent = message;
  selectors.agentStatus.classList.toggle("error", isError);
}

async function parseImportedFile(file) {
  if (selectors.fileInput.dataset.uploadOnly === "true") {
    await uploadExportToAgent(file);
    return [];
  }

  if (file.name.toLowerCase().endsWith(".zip")) {
    return parseZipExport(file);
  }

  const text = await file.text();
  return parseOuraExport(text, file.name);
}

async function uploadExportToAgent(file) {
  if (!agentEmail()) {
    setAgentStatus("Save your email before uploading an export.", true);
    throw new Error("Missing email");
  }

  setAgentStatus(`Uploading ${file.name} to the agent...`);
  const response = await fetch("/moira-agent/upload-export", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-filename": encodeURIComponent(file.name),
      "x-moira-email": agentEmail(),
    },
    body: file,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? response.statusText);
  localStorage.removeItem("moira.lastAgentImport");
  setAgentStatus(payload.job?.message ?? `Uploaded ${file.name}.`);
  return payload;
}

async function parseZipExport(file) {
  if (!window.JSZip) {
    throw new Error("ZIP import needs JSZip to load. Check the CDN script or import CSV/JSON files directly.");
  }

  const zip = await window.JSZip.loadAsync(file);
  const records = [];
  const entries = Object.values(zip.files).filter((entry) => !entry.dir && isRelevantExportEntry(entry.name));

  for (const entry of entries) {
    const text = await entry.async("text");
    appendRecords(records, parseOuraExport(text, entry.name));
  }

  if (!records.length) {
    throw new Error("No parseable Oura daily summary files were found in that ZIP export.");
  }

  return records;
}

function defaultDates() {
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - 89);
  return {
    start: toDateInputValue(start),
    end: toDateInputValue(end),
  };
}

function toDateInputValue(date) {
  const offsetDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return offsetDate.toISOString().slice(0, 10);
}

async function fetchOuraDailyRecords(token, startDate, endDate) {
  const params = new URLSearchParams({ start_date: startDate, end_date: endDate });
  const endpointResults = await Promise.all(
    ouraEndpoints.map(async (endpoint) => {
      const response = await fetch(`https://api.ouraring.com/v2/usercollection/${endpoint.path}?${params}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Oura ${endpoint.name} failed (${response.status}): ${detail || response.statusText}`);
      }

      const payload = await response.json();
      return (payload.data ?? []).map((record) => normalizeOuraApiRecord(record, endpoint.name)).filter(Boolean);
    }),
  );

  return endpointResults.flat();
}

function normalizeOuraApiRecord(source, endpointName) {
  const base = normalizeRecord(source);
  if (!base) return null;

  if (endpointName === "daily_sleep") {
    return {
      date: base.date,
      sleep_score: numberFrom(source.score),
      resting_heart_rate: numberFrom(source.contributors?.resting_heart_rate ?? source.lowest_heart_rate),
      hrv_balance: numberFrom(source.contributors?.hrv_balance ?? source.average_hrv),
    };
  }

  if (endpointName === "daily_readiness") {
    return {
      date: base.date,
      readiness_score: numberFrom(source.score),
      temperature_deviation: numberFrom(source.temperature_deviation),
    };
  }

  if (endpointName === "daily_activity") {
    return {
      date: base.date,
      activity_score: numberFrom(source.score),
    };
  }

  return base;
}

function parseOuraExport(text, fileName) {
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (fileName.toLowerCase().endsWith(".csv") || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return parseCsv(trimmed).map((row) => normalizeExportRecord(row, fileName)).filter(Boolean);
  }

  const payload = JSON.parse(trimmed);
  const arrays = collectArrays(payload);
  const records = [];
  for (const array of arrays) {
    for (const record of array) {
      const normalized = normalizeExportRecord(record, fileName);
      if (normalized) records.push(normalized);
    }
  }
  return records;
}

function appendRecords(target, source) {
  for (const record of source) target.push(record);
}

function isRelevantExportEntry(fileName) {
  const name = normalizeHeader(fileName);
  return (
    /\.(csv|json)$/i.test(fileName) &&
    [
      "dailyactivity",
      "daily_activity",
      "dailyreadiness",
      "daily_readiness",
      "dailysleep",
      "daily_sleep",
      "sleepmodel",
      "sleep_model",
    ].some((pattern) => name.includes(pattern))
  );
}

function parseCsv(text) {
  const delimiter = detectCsvDelimiter(text);
  const rows = text.split(/\r?\n/).filter(Boolean).map((line) => splitCsvLine(line, delimiter));
  const headers = rows.shift()?.map(normalizeHeader) ?? [];
  return rows.map((row) =>
    Object.fromEntries(headers.map((header, index) => [header, row[index]?.trim() ?? ""])),
  );
}

function collectArrays(value) {
  const arrays = [];
  const stack = [value];
  const seen = new WeakSet();

  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      if (current.length && current.some((item) => item && typeof item === "object" && looksLikeOuraRecord(item))) {
        arrays.push(current);
        continue;
      }
      for (const item of current) stack.push(item);
      continue;
    }

    for (const child of Object.values(current)) {
      if (child && typeof child === "object") stack.push(child);
    }
  }

  return arrays;
}

function looksLikeOuraRecord(value) {
  const keys = Object.keys(value).map(normalizeHeader);
  return keys.some((key) =>
    [
      "day",
      "date",
      "summary_date",
      "timestamp",
      "bedtime_start",
      "score",
      "sleep_score",
      "readiness_score",
      "activity_score",
      "average_hrv",
      "lowest_heart_rate",
    ].includes(key),
  );
}

function detectCsvDelimiter(text) {
  const sample = text.split(/\r?\n/).find(Boolean) ?? "";
  const delimiters = [",", ";", "\t"];
  return delimiters
    .map((delimiter) => ({ delimiter, count: splitCsvLine(sample, delimiter).length }))
    .sort((a, b) => b.count - a.count)[0].delimiter;
}

function splitCsvLine(line, delimiter = ",") {
  const cells = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    const next = line[index + 1];

    if (character === '"' && quoted && next === '"') {
      cell += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === delimiter && !quoted) {
      cells.push(cell);
      cell = "";
    } else {
      cell += character;
    }
  }

  cells.push(cell);
  return cells;
}

function normalizeHeader(header) {
  return header
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/^\uFEFF/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeExportRecord(source, fileName) {
  const normalizedSource = normalizeObjectKeys(source);
  const record = normalizeRecord(normalizedSource);
  if (!record) return null;

  const context = normalizeHeader(fileName);
  const genericScore = numberFrom(pick(normalizedSource, ["score", "value"]));

  if (Number.isFinite(genericScore)) {
    if (/readiness|daily_readiness|valmius|felkeszultseg|hazirlik/.test(context)) {
      record.readiness_score ??= genericScore;
      record.sleep_score = null;
    } else if (/activity|daily_activity|aktivitas|aktivite/.test(context)) {
      record.activity_score ??= genericScore;
      record.sleep_score = null;
    } else if (/sleep|daily_sleep|alvas|uyku|sommeil/.test(context)) {
      record.sleep_score ??= genericScore;
    }
  }

  return record;
}

function normalizeObjectKeys(source) {
  const output = {};
  for (const [key, value] of Object.entries(source)) {
    output[normalizeHeader(key)] = value;
  }
  return output;
}

function normalizeRecord(source) {
  const normalizedSource = normalizeObjectKeys(source);
  const date = pick(normalizedSource, [
    "day",
    "date",
    "summary_date",
    "timestamp",
    "bedtime_start",
    "bedtime_start_delta",
    "period_start",
    "start_datetime",
  ]);
  if (!date) return null;

  return {
    date: String(date).slice(0, 10),
    sleep_score: numberFrom(pick(normalizedSource, ["sleep_score", "score_sleep", "daily_sleep_score"])),
    readiness_score: numberFrom(pick(normalizedSource, ["readiness_score", "score_readiness", "daily_readiness_score"])),
    activity_score: numberFrom(pick(normalizedSource, ["activity_score", "score_activity", "daily_activity_score"])),
    resting_heart_rate: numberFrom(
      pick(normalizedSource, ["resting_heart_rate", "lowest_heart_rate", "average_heart_rate", "lowest_heart_rate_bpm"]),
    ),
    hrv_balance: numberFrom(pick(normalizedSource, ["hrv_balance", "average_hrv", "rmssd", "average_hrv_ms"])),
    temperature_deviation: numberFrom(pick(normalizedSource, ["temperature_deviation", "temperature_delta", "temperature_trend_deviation"])),
  };
}

function pick(source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== "") return source[key];
  }
  return undefined;
}

function numberFrom(value) {
  if (value === undefined) return null;
  const number = Number(String(value).replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

function mergeRecords(existing, incoming) {
  const byDate = new Map(existing.map((record) => [record.date, record]));

  incoming.forEach((record) => {
    byDate.set(record.date, { ...(byDate.get(record.date) ?? {}), ...dropNulls(record) });
  });

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function dropNulls(record) {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
}

function filteredRecords() {
  if (!state.days || state.records.length <= state.days) return state.records;
  return state.records.slice(-state.days);
}

function render() {
  const records = filteredRecords();
  const metric = state.metric;
  const values = records.filter((record) => Number.isFinite(record[metric]));
  const average = values.length
    ? values.reduce((sum, record) => sum + record[metric], 0) / values.length
    : null;
  const best = values.length ? [...values].sort((a, b) => b[metric] - a[metric])[0] : null;
  const latest = values.at(-1);

  selectors.chartTitle.textContent = metricLabels[metric];
  selectors.daysLoaded.textContent = String(state.records.length);
  selectors.metricAverage.textContent = formatValue(average, metric);
  selectors.bestDay.textContent = best ? best.date : "-";
  selectors.latestValue.textContent = latest ? formatValue(latest[metric], metric) : "-";

  renderTable(records);
  drawChart(records, metric);
}

function renderTable(records) {
  if (!records.length) {
    selectors.dataRows.innerHTML =
      '<tr><td colspan="7" class="empty">Import an Oura export or load the sample data.</td></tr>';
    return;
  }

  selectors.dataRows.innerHTML = records
    .slice()
    .reverse()
    .map(
      (record) => `<tr>
        <td>${record.date}</td>
        <td>${formatValue(record.sleep_score, "sleep_score")}</td>
        <td>${formatValue(record.readiness_score, "readiness_score")}</td>
        <td>${formatValue(record.activity_score, "activity_score")}</td>
        <td>${formatValue(record.resting_heart_rate, "resting_heart_rate")}</td>
        <td>${formatValue(record.hrv_balance, "hrv_balance")}</td>
        <td>${formatValue(record.temperature_deviation, "temperature_deviation")}</td>
      </tr>`,
    )
    .join("");
}

function drawChart(records, metric) {
  const canvas = selectors.chart;
  const context = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  const padding = { top: 30, right: 28, bottom: 54, left: 56 };
  const points = records
    .map((record) => ({ date: record.date, value: record[metric] }))
    .filter((point) => Number.isFinite(point.value));

  context.clearRect(0, 0, width, height);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);

  drawGrid(context, width, height, padding);

  if (points.length < 2) {
    context.fillStyle = "#647067";
    context.font = "28px system-ui";
    context.textAlign = "center";
    context.fillText("Load data to draw a trend", width / 2, height / 2);
    return;
  }

  const minValue = Math.min(...points.map((point) => point.value));
  const maxValue = Math.max(...points.map((point) => point.value));
  const span = maxValue - minValue || 1;
  const yMin = minValue - span * 0.15;
  const yMax = maxValue + span * 0.15;

  const xFor = (index) =>
    padding.left + (index / Math.max(points.length - 1, 1)) * (width - padding.left - padding.right);
  const yFor = (value) =>
    padding.top + ((yMax - value) / (yMax - yMin)) * (height - padding.top - padding.bottom);

  context.strokeStyle = "#1f7a5a";
  context.lineWidth = 5;
  context.lineJoin = "round";
  context.beginPath();
  points.forEach((point, index) => {
    const x = xFor(index);
    const y = yFor(point.value);
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.stroke();

  points.forEach((point, index) => {
    context.beginPath();
    context.fillStyle = "#235f9f";
    context.arc(xFor(index), yFor(point.value), 6, 0, Math.PI * 2);
    context.fill();
  });

  context.fillStyle = "#647067";
  context.font = "22px system-ui";
  context.textAlign = "left";
  context.fillText(formatValue(yMax, metric), 8, padding.top + 8);
  context.fillText(formatValue(yMin, metric), 8, height - padding.bottom + 8);
  context.textAlign = "center";
  context.fillText(points[0].date.slice(5), padding.left, height - 16);
  context.fillText(points.at(-1).date.slice(5), width - padding.right, height - 16);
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
  if (!Number.isFinite(value)) return "-";
  if (metric === "temperature_deviation") return `${value.toFixed(1)} C`;
  if (metric === "resting_heart_rate") return `${Math.round(value)} bpm`;
  if (metric === "hrv_balance") return `${Math.round(value)} ms`;
  return String(Math.round(value));
}

function setSyncStatus(message, isError = false) {
  selectors.syncStatus.textContent = message;
  selectors.syncStatus.classList.toggle("error", isError);
}

function loadStoredRecords() {
  try {
    const records = JSON.parse(localStorage.getItem("moira.records") ?? "[]");
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function storeRecords() {
  localStorage.setItem("moira.records", JSON.stringify(state.records));
}

const dates = defaultDates();
selectors.startDate.value = dates.start;
selectors.endDate.value = dates.end;
selectors.agentEmail.value = localStorage.getItem("moira.agentEmail") || "";
refreshAgentStatus();
setInterval(refreshAgentStatus, 15_000);
render();
