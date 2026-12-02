import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../server/plugin.js";
import { OPERATIONS } from "../browser/view.js";

const RUN_ID = "20260102T000000Z-abcdef";
const JOBS = [{
  name: "alpha",
  schedule: "daily 02:00",
  locks: ["alpha"],
  enabled: true,
  status: "running",
  startedAt: "2026-01-02T00:00:00Z",
  durationSeconds: null,
  nextAt: "2026-01-03T02:00:00Z",
}];

async function sandbox(t, { jobs = JOBS, receipt = true, old = false, missingBinary = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-jobs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  const bin = join(root, "bin");
  await mkdir(workspace, { recursive: true });
  await mkdir(state, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(workspace, "jobs.toml"), "[jobs.alpha]\ncommand = \"true\"\nschedule = \"daily 02:00\"\n");

  if (receipt) {
    const dir = join(state, "runs", "alpha", RUN_ID);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "meta.json"), JSON.stringify({
      version: 1,
      job: "alpha",
      runId: RUN_ID,
      trigger: "schedule",
      status: "running",
      command: "true",
      cwd: workspace,
      schedule: "daily 02:00",
      startedAt: "2026-01-02T00:00:00Z",
      endedAt: null,
      durationSeconds: 0,
      exitCode: null,
      signal: null,
      waitedSeconds: 0,
      log: "output.log",
    }));
    await writeFile(join(dir, "output.log"), "line one\nline two\n");
  }

  const script = join(bin, "jobctl");
  await writeFile(script, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, args.join(" ") + "\\n");
if (args[0] === "list") {
  if (process.env.FAKE_LIST_FAIL) { process.stderr.write("boom from jobctl"); process.exit(78); }
  process.stdout.write(process.env.FAKE_JOBS || "[]");
} else if (args[0] === "run") {
  if (process.env.FAKE_RUN_FAIL) { process.stderr.write("lock busy or wait timeout exceeded"); process.exit(126); }
  if (process.env.FAKE_RUN_SLEEP) setTimeout(() => process.exit(0), Number(process.env.FAKE_RUN_SLEEP));
  else process.exit(0);
} else if (args[0] === "stop") {
  if (process.env.FAKE_OLD) { process.stderr.write("unknown command \\"stop\\""); process.exit(2); }
  process.stderr.write("stopped job \\"" + args[1] + "\\" (interrupted)\\n");
} else if (args[0] === "validate") {
  if (process.env.FAKE_VALIDATE_FAIL) { process.stderr.write("job: command: required"); process.exit(78); }
  process.exit(0);
} else if (args[0] === "install" || args[0] === "uninstall") {
  if (process.env.FAKE_SCHEDULE_CHANGE_FAIL) { process.stderr.write("scheduler refused the change"); process.exit(1); }
  process.exit(0);
} else {
  process.stderr.write("unknown command");
  process.exit(2);
}
`, { mode: 0o755 });

  await writeFile(join(bin, "systemctl"), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.FAKE_SCHEDULER_FAIL) { process.stderr.write("Failed to connect to scheduler"); process.exit(1); }
const activeText = Object.hasOwn(process.env, "FAKE_ACTIVE_SCHEDULES") ? process.env.FAKE_ACTIVE_SCHEDULES : "alpha";
const active = new Set((activeText || "").split(",").filter(Boolean));
for (const unit of args.filter((arg) => /^jobctl-[a-z0-9-]+\\.timer$/.test(arg))) {
  const name = unit.slice("jobctl-".length, -".timer".length);
  process.stdout.write("Id=" + unit + "\\n");
  process.stdout.write("LoadState=" + (active.has(name) ? "loaded" : "not-found") + "\\n");
  process.stdout.write("ActiveState=" + (active.has(name) ? "active" : "inactive") + "\\n\\n");
}
`, { mode: 0o755 });

  await writeFile(join(bin, "launchctl"), `#!/usr/bin/env node
if (process.env.FAKE_SCHEDULER_FAIL) { process.stderr.write("Failed to connect to scheduler"); process.exit(1); }
const activeText = Object.hasOwn(process.env, "FAKE_ACTIVE_SCHEDULES") ? process.env.FAKE_ACTIVE_SCHEDULES : "alpha";
const active = (activeText || "").split(",").filter(Boolean);
process.stdout.write("PID\\tStatus\\tLabel\\n");
for (const name of active) process.stdout.write("-\\t0\\tcom.jobctl." + name + "\\n");
`, { mode: 0o755 });

  const calls = join(root, "calls");
  const settings = {
    binary: missingBinary ? join(root, "missing-jobctl") : script,
    stateDir: state,
  };
  const context = {
    settings,
    dataDirectory: root,
    logger: { error() {} },
  };
  const peer = plugin.activate(context).peer;
  const scope = { kind: "workspace", workspace: { path: workspace, id: "workspace", label: "workspace" } };
  const request = (operation, input = {}, signal = new AbortController().signal) =>
    peer.request({ scope, operation, input, signal });

  const set = (name, value) => {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return () => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    };
  };
  const restore = [
    set("FAKE_CALLS", calls),
    set("FAKE_JOBS", JSON.stringify(jobs)),
    set("FAKE_LIST_FAIL", undefined),
    set("FAKE_RUN_FAIL", undefined),
    set("FAKE_RUN_SLEEP", undefined),
    set("FAKE_OLD", old ? "1" : undefined),
    set("FAKE_ACTIVE_SCHEDULES", "alpha"),
    set("FAKE_SCHEDULER_FAIL", undefined),
    set("FAKE_SCHEDULE_CHANGE_FAIL", undefined),
    set("FAKE_VALIDATE_FAIL", undefined),
    set("PATH", `${bin}:${process.env.PATH ?? ""}`),
    set("JOBCTL_STATE_DIR", undefined),
    set("JOBCTL_BIN", undefined),
  ];
  t.after(() => restore.forEach((fn) => fn()));
  return { root, workspace, state, calls, request, set };
}

test("overview merges jobctl jobs with the latest receipt", async (t) => {
  const s = await sandbox(t);
  const result = await s.request("overview");
  assert.equal(result.version, 1);
  assert.equal(result.config.exists, true);
  assert.deepEqual(result.config.paths, [join(s.workspace, "jobs.toml")]);
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].name, "alpha");
  assert.equal(result.jobs[0].scheduleState, "active");
  assert.equal(result.jobs[0].running, true);
  assert.equal(result.jobs[0].status, "running");
  assert.equal(result.jobs[0].runId, RUN_ID);
  assert.equal(result.jobs[0].endedAt, null);
  assert.equal(result.jobs[0].nextAt, "2026-01-03T02:00:00Z");
  assert.deepEqual(result.jobs[0].locks, ["alpha"]);
});

test("overview reports when the newest run finished", async (t) => {
  const s = await sandbox(t);
  const meta = join(s.state, "runs", "alpha", RUN_ID, "meta.json");
  await writeFile(meta, JSON.stringify({
    version: 1, job: "alpha", runId: RUN_ID, trigger: "manual", status: "passed",
    startedAt: "2026-01-02T00:00:00Z", endedAt: "2026-01-02T00:01:42Z", durationSeconds: 102,
    log: "output.log",
  }));
  const result = await s.request("overview");
  assert.equal(result.jobs[0].status, "passed");
  assert.equal(result.jobs[0].endedAt, "2026-01-02T00:01:42Z");
  assert.equal(result.jobs[0].durationSeconds, 102);
});

test("overview keeps a receipt without endedAt readable", async (t) => {
  const s = await sandbox(t);
  const meta = join(s.state, "runs", "alpha", RUN_ID, "meta.json");
  await writeFile(meta, JSON.stringify({
    version: 1, job: "alpha", runId: RUN_ID, status: "passed",
    startedAt: "2026-01-02T00:00:00Z", durationSeconds: 3.5, log: "output.log",
  }));
  const result = await s.request("overview");
  assert.equal(result.jobs[0].endedAt, null);
  assert.equal(result.jobs[0].durationSeconds, 3.5);
});

test("overview reports an inactive scheduler timer", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_ACTIVE_SCHEDULES", "");
  const result = await s.request("overview");
  assert.equal(result.jobs[0].scheduleState, "inactive");
});

test("overview keeps jobs available when scheduler state cannot be read", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_SCHEDULER_FAIL", "1");
  const result = await s.request("overview");
  assert.equal(result.jobs[0].scheduleState, "unknown");
});

test("a workspace without jobs.toml is an empty overview", async (t) => {
  const s = await sandbox(t);
  await rm(join(s.workspace, "jobs.toml"));
  const result = await s.request("overview");
  assert.equal(result.config.exists, false);
  assert.deepEqual(result.config.paths, []);
  assert.deepEqual(result.jobs, []);
});

test("a missing jobctl binary is reported as such", async (t) => {
  const s = await sandbox(t, { missingBinary: true });
  await assert.rejects(s.request("overview"), /jobctl was not found/);
});

test("a failing jobctl list keeps its diagnostic", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_LIST_FAIL", "1");
  await assert.rejects(s.request("overview"), /boom from jobctl/);
});

test("run validates the job and starts jobctl", async (t) => {
  const s = await sandbox(t, { jobs: [{ ...JOBS[0], status: "never", startedAt: null }] });
  s.set("FAKE_RUN_SLEEP", "1500");
  const result = await s.request("run", { name: "alpha" });
  assert.equal(result.started, true);
  const calls = await readFile(s.calls, "utf8");
  assert.match(calls, /run alpha --config .*jobs\.toml --state-dir .*state --trigger manual/);
});

test("run rejects an unknown job", async (t) => {
  const s = await sandbox(t);
  await assert.rejects(s.request("run", { name: "missing" }), /Unknown job/);
});

test("run returns a quick jobctl failure", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_RUN_FAIL", "1");
  await assert.rejects(s.request("run", { name: "alpha" }), /lock busy/);
});

test("a local config file beside jobs.toml is read and passed on", async (t) => {
  const s = await sandbox(t);
  const local = join(s.workspace, "jobs.local.toml");
  await writeFile(local, "[jobs.alpha]\ncommand = \"true\"\nschedule = \"daily 03:00\"\n");
  const overview = await s.request("overview");
  assert.deepEqual(overview.config.paths, [join(s.workspace, "jobs.toml"), local]);

  s.set("FAKE_RUN_SLEEP", "1500");
  await s.request("run", { name: "alpha" });
  await s.request("activate-schedule", { name: "alpha" });
  const calls = await readFile(s.calls, "utf8");
  for (const line of calls.split("\n").filter((entry) => entry.startsWith("run ") || entry.startsWith("install "))) {
    assert.equal((line.match(/--config /g) ?? []).length, 2, `${line} must name both config files`);
    assert.ok(line.includes(local), `${line} must name the local file`);
  }
});

test("activate installs a scheduled job", async (t) => {
  const s = await sandbox(t);
  const result = await s.request("activate-schedule", { name: "alpha" });
  assert.equal(result.active, true);
  const calls = await readFile(s.calls, "utf8");
  assert.match(calls, /install alpha --config .*jobs\.toml --state-dir .*state/);
});

test("deactivate uninstalls a scheduled job", async (t) => {
  const s = await sandbox(t);
  const result = await s.request("deactivate-schedule", { name: "alpha" });
  assert.equal(result.active, false);
  const calls = await readFile(s.calls, "utf8");
  assert.match(calls, /uninstall alpha --state-dir .*state/);
});

test("activate refuses manual and disabled jobs", async (t) => {
  const s = await sandbox(t, { jobs: [
    { ...JOBS[0], name: "manual", schedule: "", status: "never" },
    { ...JOBS[0], name: "disabled", enabled: false, status: "never" },
  ] });
  await assert.rejects(s.request("activate-schedule", { name: "manual" }), /has no schedule/);
  await assert.rejects(s.request("activate-schedule", { name: "disabled" }), /disabled in jobs\.toml/);
});

test("a scheduler change keeps the jobctl diagnostic", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_SCHEDULE_CHANGE_FAIL", "1");
  await assert.rejects(s.request("activate-schedule", { name: "alpha" }), /scheduler refused the change/);
});

async function missing(path) {
  try {
    await access(path);
    return false;
  } catch {
    return true;
  }
}

test("delete removes the definition, the schedule and the runs", async (t) => {
  const s = await sandbox(t, { receipt: false });
  const run = join(s.state, "runs", "alpha", RUN_ID);
  await mkdir(run, { recursive: true });
  await writeFile(join(run, "meta.json"), JSON.stringify({ job: "alpha", runId: RUN_ID, status: "passed", startedAt: "2026-01-02T00:00:00Z", log: "output.log" }));
  const local = join(s.workspace, "jobs.local.toml");
  await writeFile(join(s.workspace, "jobs.toml"), "[jobs.keep]\ncommand = \"true\"\n");
  await writeFile(local, "[jobs.alpha]\ncommand = \"true\"\nschedule = \"daily 02:00\"\n\n[jobs.beta]\ncommand = \"true\"\n");
  s.set("FAKE_JOBS", JSON.stringify([{ ...JOBS[0], config: local }]));

  const result = await s.request("delete-job", { name: "alpha" });
  assert.equal(result.deleted, true);
  assert.equal(result.definition, local);
  assert.equal(result.runs, 1);

  const edited = await readFile(local, "utf8");
  assert.doesNotMatch(edited, /jobs\.alpha/);
  assert.match(edited, /jobs\.beta/);
  assert.match(await readFile(join(s.workspace, "jobs.toml"), "utf8"), /jobs\.keep/);
  assert.equal(await missing(join(s.state, "runs", "alpha")), true);

  const calls = await readFile(s.calls, "utf8");
  assert.match(calls, /uninstall alpha --state-dir/);
  assert.match(calls, /validate --config/);
});

test("delete refuses a running job", async (t) => {
  const s = await sandbox(t);
  s.set("FAKE_JOBS", JSON.stringify([{ ...JOBS[0], config: join(s.workspace, "jobs.toml") }]));
  await assert.rejects(s.request("delete-job", { name: "alpha" }), /is running/);
});

test("delete keeps the file and the runs when the edited config is invalid", async (t) => {
  const s = await sandbox(t, { receipt: false });
  const original = await readFile(join(s.workspace, "jobs.toml"), "utf8");
  s.set("FAKE_JOBS", JSON.stringify([{ ...JOBS[0], config: join(s.workspace, "jobs.toml") }]));
  s.set("FAKE_VALIDATE_FAIL", "1");
  await assert.rejects(s.request("delete-job", { name: "alpha" }), /job: command: required/);
  assert.equal(await readFile(join(s.workspace, "jobs.toml"), "utf8"), original);
  assert.equal(await missing(join(s.state, "runs", "alpha")), true);
});

test("delete refuses a definition that is not a table", async (t) => {
  const s = await sandbox(t, { receipt: false });
  await writeFile(join(s.workspace, "jobs.toml"), "[jobs]\nalpha = { command = \"true\" }\n");
  s.set("FAKE_JOBS", JSON.stringify([{ ...JOBS[0], config: join(s.workspace, "jobs.toml") }]));
  await assert.rejects(s.request("delete-job", { name: "alpha" }), /does not define alpha as a table/);
});

test("stop calls jobctl stop", async (t) => {
  const s = await sandbox(t);
  const result = await s.request("stop", { name: "alpha" });
  assert.equal(result.stopped, true);
  assert.match(result.message, /stopped job "alpha"/);
});

test("an old jobctl reports the missing stop command", async (t) => {
  const s = await sandbox(t, { old: true });
  await assert.rejects(s.request("stop", { name: "alpha" }), (error) => error.code === "stop-unsupported");
});

test("stop reports a job that is not running", async (t) => {
  const s = await sandbox(t, { receipt: false });
  await assert.rejects(s.request("stop", { name: "alpha" }), /not running/);
});

test("logs returns the tail of the latest run", async (t) => {
  const s = await sandbox(t);
  const result = await s.request("logs", { name: "alpha" });
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.log, "line one\nline two\n");
});

test("logs caps a large file at the last 64 KiB", async (t) => {
  const s = await sandbox(t);
  const path = join(s.state, "runs", "alpha", RUN_ID, "output.log");
  await writeFile(path, "x".repeat(70 * 1024) + "end");
  const result = await s.request("logs", { name: "alpha" });
  assert.equal(result.log.length, 64 * 1024);
  assert.ok(result.log.endsWith("end"));
});

test("invalid input and unknown operations are refused", async (t) => {
  const s = await sandbox(t);
  await assert.rejects(s.request("run", { name: "Bad_Name" }), /Invalid job name/);
  await assert.rejects(s.request("overview", {}, AbortSignal.abort()), /cancelled/);
  await assert.rejects(s.request("nope"), /Unknown Jobs operation/);
});

test("the panel's operation names are all handled by the server", async (t) => {
  for (const operation of Object.values(OPERATIONS)) {
    const s = await sandbox(t);
    const error = await s.request(operation, { name: "alpha" }).then(
      () => undefined,
      (failure) => failure instanceof Error ? failure.message : String(failure),
    );
    if (error !== undefined) assert.doesNotMatch(error, /Unknown Jobs operation/, `${operation} is not handled`);
  }
});
