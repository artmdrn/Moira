// Turns Oura exports and API answers into one record per day. No DOM and no network in here.
// A classic script, not a module, so that index.html also works when opened as a file.
(() => {
  const METRICS = [
    "sleep_score",
    "readiness_score",
    "activity_score",
    "resting_heart_rate",
    "hrv",
    "temperature_deviation",
  ];

  // Oura also has "hrv_balance" and "resting_heart_rate" contributors. Those are scores from 0 to 100,
  // not milliseconds or beats per minute, so they are left out on purpose.
  const FIELDS = {
    date: ["day", "date", "summary_date", "timestamp", "bedtime_start", "period_start", "start_datetime"],
    sleep_score: ["sleep_score", "score_sleep", "daily_sleep_score"],
    readiness_score: ["readiness_score", "score_readiness", "daily_readiness_score"],
    activity_score: ["activity_score", "score_activity", "daily_activity_score"],
    resting_heart_rate: [
      "lowest_heart_rate",
      "lowest_resting_heart_rate",
      "lowest_heart_rate_bpm",
      "resting_heart_rate",
      "average_resting_heart_rate",
      "average_heart_rate",
    ],
    hrv: ["average_hrv", "average_hrv_ms", "rmssd"],
    temperature_deviation: [
      "temperature_deviation",
      "temperature_deviation_c",
      "temperature_delta",
      "temperature_trend_deviation",
    ],
  };

  function parseOuraExport(text, fileName) {
    const trimmed = text.replace(/^\uFEFF/, "").trim();
    if (!trimmed) return [];
    const isCsv = fileName.toLowerCase().endsWith(".csv") || !/^[[{]/.test(trimmed);
    const rows = isCsv ? parseCsv(trimmed) : collectArrays(JSON.parse(trimmed)).flat();
    return normalizeAll(rows, fileName);
  }

  /** Answers of the Oura API by collection: { daily_sleep: [...], sleep: [...], ... } */
  function parseOuraApi(collections) {
    return Object.entries(collections).flatMap(([name, rows]) => normalizeAll(rows, name));
  }

  function normalizeAll(rows, source) {
    return rows.map((row) => normalizeRecord(row, normalizeHeader(source))).filter(Boolean);
  }

  function normalizeRecord(row, source) {
    if (!row || typeof row !== "object") return null;
    const fields = Object.fromEntries(Object.entries(row).map(([key, value]) => [normalizeHeader(key), value]));

    const date = String(pick(fields, FIELDS.date) ?? "").slice(0, 10);
    if (!isDate(date)) return null;
    // Naps and rests have their own heart rate. Only the night counts for the day.
    if (fields.type && /^(deleted|sleep|late_nap|rest)$/.test(fields.type)) return null;

    const record = { date };
    for (const metric of METRICS) record[metric] = numberFrom(pick(fields, FIELDS[metric]));

    const score = numberFrom(pick(fields, ["score", "value"]));
    if (score !== null) {
      if (/readiness|valmius|felkeszultseg|hazirlik/.test(source)) record.readiness_score ??= score;
      else if (/activity|aktivitas|aktivite/.test(source)) record.activity_score ??= score;
      else if (/sleep|alvas|uyku|sommeil/.test(source)) record.sleep_score ??= score;
    }
    return record;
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
    const rows = splitCsv(text, detectDelimiter(text));
    const headers = rows.shift().map(normalizeHeader);
    return rows.map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]?.trim() ?? ""])));
  }

  function detectDelimiter(text) {
    const sample = text.split(/\r?\n/, 1)[0];
    const columns = (delimiter) => splitCsv(sample, delimiter)[0].length;
    return [",", ";", "\t"].sort((a, b) => columns(b) - columns(a))[0];
  }

  /** Quoted cells may contain delimiters, doubled quotes and line breaks. */
  function splitCsv(text, delimiter) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;

    const endRow = () => {
      row.push(cell);
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      cell = "";
    };

    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      if (quoted) {
        if (character !== '"') cell += character;
        else if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === delimiter) {
        row.push(cell);
        cell = "";
      } else if (character === "\n") endRow();
      else if (character !== "\r") cell += character;
    }
    endRow();
    return rows;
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

  function isDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
  }

  function mergeRecords(existing, incoming) {
    const byDate = new Map(existing.map((record) => [record.date, record]));
    for (const record of incoming) {
      const known = Object.entries(record).filter(([, value]) => value !== null);
      byDate.set(record.date, { ...byDate.get(record.date), ...Object.fromEntries(known) });
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** The last days on the calendar, counted back from the newest record. 0 means all. */
  function lastDays(records, days) {
    if (!days || !records.length) return records;
    const cutoff = Date.parse(records.at(-1).date) - days * 86_400_000;
    return records.filter((record) => Date.parse(record.date) > cutoff);
  }

  /** Records saved by an earlier version, or by hand: keep only what the page can show. */
  function cleanRecords(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((record) => isDate(record?.date))
      .map((record) => ({
        date: record.date,
        ...Object.fromEntries(METRICS.map((metric) => [metric, numberFrom(record[metric] ?? undefined)])),
      }));
  }

  globalThis.Moira = {
    METRICS,
    cleanRecords,
    isRelevantExportEntry,
    lastDays,
    mergeRecords,
    parseOuraApi,
    parseOuraExport,
  };
})();
