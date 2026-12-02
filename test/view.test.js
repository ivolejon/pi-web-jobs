import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ansiSegments,
  formatDuration,
  formatElapsed,
  formatTimestamp,
  finishedAt,
  groupJobs,
  isOverview,
  OPERATION_PATTERN,
  OPERATIONS,
  scheduleStateText,
  statusText,
} from "../browser/view.js";

const job = (name, overrides = {}) => ({
  name,
  schedule: "",
  scheduleState: null,
  enabled: true,
  locks: [],
  status: "never",
  startedAt: null,
  endedAt: null,
  durationSeconds: null,
  nextAt: null,
  runId: null,
  running: false,
  ...overrides,
});

test("every operation name satisfies the host's operation rule", () => {
  for (const [key, value] of Object.entries(OPERATIONS)) {
    assert.match(value, OPERATION_PATTERN, `${key} must match the host pattern`);
    assert.ok(value.length <= 128, `${key} must fit the host limit`);
  }
  assert.equal(OPERATION_PATTERN.test("activateSchedule"), false);
});

test("groupJobs separates scheduled and on-demand jobs", () => {
  const groups = groupJobs([
    job("manual-b"),
    job("running-z", { running: true, schedule: "daily 03:00", scheduleState: "active" }),
    job("scheduled-a", { schedule: "daily 02:00", scheduleState: "inactive" }),
    job("running-a", { running: true, schedule: "daily 01:00", scheduleState: "active" }),
    job("running-manual", { running: true, status: "running", startedAt: "2026-01-02T00:00:00Z" }),
  ]);
  assert.deepEqual(groups.scheduled.map((entry) => entry.name), ["running-a", "running-z", "scheduled-a"]);
  assert.deepEqual(groups.onDemand.map((entry) => entry.name), ["running-manual", "manual-b"]);
});

test("on-demand jobs lead with a running job, then the most recently finished run", () => {
  const groups = groupJobs([
    job("never-run"),
    job("older", { status: "passed", startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:00:10Z" }),
    job("newest", { status: "passed", startedAt: "2026-01-02T02:00:00Z", endedAt: "2026-01-02T02:00:05Z" }),
    job("middle", { status: "failed", startedAt: "2026-01-02T01:00:00Z", endedAt: "2026-01-02T01:00:08Z" }),
    job("running", { running: true, status: "running", startedAt: "2026-01-02T03:00:00Z" }),
  ]);
  assert.deepEqual(
    groups.onDemand.map((entry) => entry.name),
    ["running", "newest", "middle", "older", "never-run"],
  );
});

test("on-demand jobs with equal or missing finish times fall back to the name", () => {
  const groups = groupJobs([
    job("zulu"),
    job("alpha"),
    job("bravo", { status: "passed", startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:00:10Z" }),
    job("charlie", { status: "passed", startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:00:10Z" }),
  ]);
  assert.deepEqual(groups.onDemand.map((entry) => entry.name), ["bravo", "charlie", "alpha", "zulu"]);
});

test("finishedAt prefers the receipt end time and falls back to start plus duration", () => {
  assert.equal(finishedAt(job("a")), null);
  assert.equal(
    finishedAt(job("a", { status: "passed", startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:00:10Z" })),
    "2026-01-02T00:00:10Z",
  );
  assert.equal(
    finishedAt(job("a", { status: "passed", startedAt: "2026-01-02T00:00:00Z", durationSeconds: 12.5 })),
    "2026-01-02T00:00:12.500Z",
  );
  assert.equal(
    finishedAt(job("a", { status: "running", running: true, startedAt: "2026-01-02T00:00:00Z", durationSeconds: 0 })),
    null,
  );
});

test("format helpers render times, durations and absent values", () => {
  assert.equal(formatTimestamp(null), "-");
  assert.equal(formatTimestamp("not a date"), "-");
  assert.match(formatTimestamp("2026-01-02T00:00:00Z", "en-GB"), /2026/);
  assert.equal(formatElapsed("2026-01-02T00:00:00Z", Date.parse("2026-01-02T00:00:05Z")), "5s");
  assert.equal(formatElapsed("2026-01-02T00:00:00Z", Date.parse("2026-01-02T00:02:05Z")), "2m 5s");
  assert.equal(formatElapsed("2026-01-02T00:00:00Z", Date.parse("2026-01-02T01:02:05Z")), "1h 2m");
  assert.equal(formatDuration(null), "-");
  assert.equal(formatDuration(7.04), "7.0s");
  assert.equal(formatDuration(125), "2m 5s");
  assert.equal(statusText(job("a", { status: "failed", durationSeconds: 1.5 })), "failed · 1.5s");
  assert.equal(statusText(job("a", { running: true })), "running");
  assert.equal(
    statusText(job("a", { running: true, startedAt: "2026-01-02T00:00:00Z" }), Date.parse("2026-01-02T00:02:05Z")),
    "running · 2m 5s",
  );
  assert.equal(scheduleStateText(job("a", { scheduleState: "active" })), "Active");
  assert.equal(scheduleStateText(job("a", { scheduleState: "inactive" })), "Inactive");
  assert.equal(scheduleStateText(job("a", { scheduleState: "unknown" })), "Unknown");
});

test("ansiSegments turns SGR sequences into styled runs", () => {
  assert.deepEqual(ansiSegments("plain text"), [{ text: "plain text", style: {} }]);
  assert.deepEqual(ansiSegments(""), []);

  assert.deepEqual(ansiSegments("\u001b[32m\u001b[39m src/button.test.tsx \u001b[2m(\u001b[22m 9 tests"), [
    { text: " src/button.test.tsx ", style: {} },
    { text: "(", style: { dim: true } },
    { text: " 9 tests", style: {} },
  ]);
  assert.deepEqual(ansiSegments("\u001b[32mok\u001b[39m done"), [
    { text: "ok", style: { color: "green" } },
    { text: " done", style: {} },
  ]);
});

test("ansiSegments keeps combined attributes and drops them again", () => {
  const segments = ansiSegments("\u001b[1;31;4mfail\u001b[0m ok");
  assert.deepEqual(segments.at(-1), { text: " ok", style: {} });
  assert.deepEqual(segments.at(-2), { text: "fail", style: { bold: true, underline: true, color: "red" } });

  const cleared = ansiSegments("\u001b[1;31mbold red\u001b[22;39m plain");
  assert.deepEqual(cleared.at(-1), { text: " plain", style: {} });

  assert.deepEqual(ansiSegments("\u001b[7minverse\u001b[27m").at(-1), { text: "inverse", style: { inverse: true } });
  assert.deepEqual(ansiSegments("\u001b[3;2mdim italic\u001b[23;24m").at(-1), { text: "dim italic", style: { dim: true, italic: true } });
});

test("ansiSegments separates bright black from black", () => {
  assert.deepEqual(ansiSegments("\u001b[30mtext").at(-1)?.style, { color: "black" });
  assert.deepEqual(ansiSegments("\u001b[90mtext").at(-1)?.style, { color: "gray" });
  assert.deepEqual(ansiSegments("\u001b[92mtext").at(-1)?.style, { color: "green" });
  assert.deepEqual(ansiSegments("\u001b[97mtext").at(-1)?.style, { color: "white" });
});

test("ansiSegments reads background and extended colours", () => {
  assert.deepEqual(ansiSegments("\u001b[41mwarn\u001b[49m").at(-1)?.style, { background: "red" });
  assert.deepEqual(ansiSegments("\u001b[44mwarn").at(-1)?.style, { background: "blue" });
  assert.deepEqual(ansiSegments("\u001b[38;5;196mred").at(-1)?.style, { color: { rgb: [255, 0, 0] } });
  assert.deepEqual(ansiSegments("\u001b[38;5;244mgrey").at(-1)?.style, { color: { rgb: [128, 128, 128] } });
  assert.deepEqual(ansiSegments("\u001b[38;2;18;52;86mblue").at(-1)?.style, { color: { rgb: [18, 52, 86] } });
  assert.deepEqual(ansiSegments("\u001b[48;5;21mfill").at(-1)?.style, { background: { rgb: [0, 0, 255] } });
  assert.deepEqual(ansiSegments("\u001b[38:2::1:2:3mcolon").at(-1)?.style, { color: { rgb: [1, 2, 3] } });
});

test("ansiSegments drops cursor, title and carriage-return noise", () => {
  assert.deepEqual(ansiSegments("\u001b[2K\u001b[1Gready"), [{ text: "ready", style: {} }]);
  assert.deepEqual(ansiSegments("\u001b]0;title\u0007text"), [{ text: "text", style: {} }]);
  assert.deepEqual(ansiSegments("one\r\ntwo\rthree"), [{ text: "one\ntwo\nthree", style: {} }]);
  assert.deepEqual(ansiSegments("bell\u0007back\bspace\u007f"), [{ text: "bellbackspace", style: {} }]);
  assert.deepEqual(ansiSegments("\u001b[38;5mbroken"), [{ text: "broken", style: {} }]);
});

test("isOverview accepts the server shape and rejects malformed responses", () => {
  const valid = { version: 1, config: { paths: ["/w/jobs.toml", "/w/jobs.local.toml"], exists: true }, jobs: [job("a")] };
  assert.equal(isOverview(valid), true);
  assert.equal(isOverview({ ...valid, jobs: [{ name: "a" }] }), false);
  assert.equal(isOverview({ ...valid, config: { path: "/w/jobs.toml", exists: true } }), false);
  assert.equal(isOverview({ ...valid, jobs: [job("a", { scheduleState: "paused" })] }), false);
  assert.equal(isOverview({ ...valid, version: 2 }), false);
  assert.equal(isOverview(null), false);
});
