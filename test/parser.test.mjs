import assert from "node:assert/strict";
import { test } from "node:test";
import "../parser.js";

const { cleanRecords, isRelevantExportEntry, lastDays, mergeRecords, parseOuraApi, parseOuraExport } = globalThis.Moira;
const known = (record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));

test("CSV: quoted line breaks, delimiters and quotes", () => {
  const csv = '\uFEFFday,contributors,score\r\n2026-01-02,"{""deep"": 61,\r\n ""x"": 1}",80\r\n2026-01-03,x,81\r\n';
  assert.deepEqual(parseOuraExport(csv, "dailyreadiness.csv").map(known), [
    { date: "2026-01-02", readiness_score: 80 },
    { date: "2026-01-03", readiness_score: 81 },
  ]);
});

test("CSV: semicolons and decimal commas", () => {
  const csv = "date;Average HRV;Temperature Deviation (°C);Lowest Resting Heart Rate\n2026-01-02;45;-0,2;51";
  assert.deepEqual(known(parseOuraExport(csv, "trends.csv")[0]), {
    date: "2026-01-02",
    hrv: 45,
    temperature_deviation: -0.2,
    resting_heart_rate: 51,
  });
});

test("API: scores are never shown as milliseconds or beats per minute", () => {
  const day = "2026-01-02";
  const records = parseOuraApi({
    daily_sleep: [{ day, score: 82, contributors: { deep_sleep: 90 } }],
    daily_readiness: [
      { day, score: 77, temperature_deviation: -0.1, contributors: { hrv_balance: 95, resting_heart_rate: 99 } },
    ],
    daily_activity: [{ day, score: 70 }],
    sleep: [
      { day, type: "long_sleep", average_hrv: 48, lowest_heart_rate: 52, average_heart_rate: 57 },
      { day, type: "late_nap", average_hrv: 20, lowest_heart_rate: 70 },
    ],
  });
  assert.deepEqual(mergeRecords([], records), [
    {
      date: day,
      sleep_score: 82,
      readiness_score: 77,
      activity_score: 70,
      temperature_deviation: -0.1,
      hrv: 48,
      resting_heart_rate: 52,
    },
  ]);
});

test("JSON exports with nested lists", () => {
  const json = JSON.stringify({ data: { sleep: [{ day: "2026-01-02", score: 80 }], other: [1, 2] } });
  assert.deepEqual(parseOuraExport(json, "daily_sleep.json").map(known), [{ date: "2026-01-02", sleep_score: 80 }]);
});

test("a file cannot put anything but dates and numbers on the page", () => {
  const rows = [{ day: "<img src=x>", score: 1 }, { day: "2026-13-45", score: 1 }, { day: "2026-01-02", score: "<b>" }];
  assert.deepEqual(parseOuraExport(JSON.stringify(rows), "daily_sleep.json").map(known), [{ date: "2026-01-02" }]);
  assert.deepEqual(cleanRecords([{ date: "<img>" }, { date: "2026-01-02", sleep_score: "<b>", extra: 1 }]).map(known), [
    { date: "2026-01-02" },
  ]);
  assert.deepEqual(cleanRecords("junk"), []);
});

test("a range counts days on the calendar, not records", () => {
  const records = ["2026-01-01", "2026-01-20", "2026-01-31"].map((date) => ({ date }));
  assert.deepEqual(lastDays(records, 14).map((record) => record.date), ["2026-01-20", "2026-01-31"]);
  assert.equal(lastDays(records, 0).length, 3);
});

test("which files of an export are read", () => {
  assert.ok(isRelevantExportEntry("App Data/dailysleep.csv"));
  assert.ok(isRelevantExportEntry("sleepmodel.csv"));
  assert.ok(!isRelevantExportEntry("heartrate.csv"));
  assert.ok(!isRelevantExportEntry("dailysleep.txt"));
});
