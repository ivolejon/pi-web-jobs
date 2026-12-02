import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import { access, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import type {
  JsonObject,
  JsonValue,
  PiWebServerPluginV5,
} from "@jmfederico/pi-web/server-plugin-api";

const exec = promisify(execFile);

const JOB_NAME = /^[a-z0-9-]+$/;
const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const LOCAL_CONFIG = "jobs.local.toml";
const LIST_TIMEOUT_MS = 10_000;
const SCHEDULE_CHANGE_TIMEOUT_MS = 30_000;
const RUN_PROBE_MS = 400;
const MAX_LOG_BYTES = 64 * 1024;

type Settings = {
  binary: string;
  stateDir: string | undefined;
  config: string | undefined;
};

type ListedJob = Record<string, unknown> & { name: string };

type Receipt = {
  job: string;
  runId: string;
  startedAt: string;
  endedAt: string | null;
  status: string | undefined;
  durationSeconds: number | null;
  log: string;
};

type ScheduleState = "active" | "inactive" | "unknown";

type JobSummary = {
  name: string;
  schedule: string;
  scheduleState: ScheduleState | null;
  enabled: boolean;
  locks: string[];
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  nextAt: string | null;
  runId: string | null;
  running: boolean;
};

type Overview = {
  version: 1;
  config: { paths: string[]; exists: boolean };
  stateDir: string;
  jobs: JobSummary[];
};

type RunResult = { started: true; name: string; finished?: true };

type StopResult = { stopped: true; name: string; message: string };

type ScheduleResult = { changed: true; name: string; active: boolean; message: string };

type DeleteResult = {
  deleted: true;
  name: string;
  definition: string;
  runs: number;
  message: string;
};

type LogResult = {
  name: string;
  runId: string;
  status: string | undefined;
  log: string;
};

type ExecFailure = Error & {
  code?: string | number;
  stderr?: string;
  killed?: boolean;
  signal?: string;
};

type ProbeResult =
  | { state: "running" }
  | { state: "error"; error: Error }
  | { state: "exit"; code: number | null; signal: string | null };

const plugin: PiWebServerPluginV5 = {
  apiVersion: 5,
  name: "Jobs",
  activate(context) {
    const settings = readSettings(context.settings);
    return {
      peer: {
        async request({ scope, operation, input, signal }) {
          if (scope.kind !== "workspace") {
            throw new Error("Jobs requires a workspace");
          }
          try {
            switch (operation) {
              case "overview":
                return asJson(await overview(scope.workspace.path, settings, signal));
              case "run":
                return asJson(await runJob(scope.workspace.path, settings, input, signal));
              case "stop":
                return asJson(await stopJob(settings, input));
              case "activate-schedule":
                return asJson(await changeSchedule(scope.workspace.path, settings, input, true, signal));
              case "deactivate-schedule":
                return asJson(await changeSchedule(scope.workspace.path, settings, input, false, signal));
              case "delete-job":
                return asJson(await deleteJob(scope.workspace.path, settings, input, signal));
              case "logs":
                return asJson(await readLog(settings, input, signal));
              default:
                throw new Error(`Unknown Jobs operation: ${String(operation)}`);
            }
          } catch (error) {
            context.logger.error("Jobs request failed", {
              operation,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
      },
    };
  },
};

export default plugin;

/** The peer protocol carries JSON, so a response built from validated fields is JSON. */
function asJson(value: unknown): JsonValue {
  return value as JsonValue;
}

function readSettings(value: JsonObject): Settings {
  const source = recordOf(value) ?? {};
  const configuredBinary = source["binary"];
  const binary = typeof configuredBinary === "string" && configuredBinary.trim() !== ""
    ? resolveBinary(configuredBinary.trim())
    : resolveBinary((process.env["JOBCTL_BIN"] || "jobctl").trim());
  const configuredStateDir = source["stateDir"];
  const configuredConfig = source["config"];
  return {
    binary,
    stateDir: typeof configuredStateDir === "string" && configuredStateDir.trim() !== ""
      ? configuredStateDir.trim()
      : undefined,
    config: typeof configuredConfig === "string" && configuredConfig.trim() !== ""
      ? configuredConfig.trim()
      : undefined,
  };
}

function resolveBinary(value: string): string {
  if (value === "~" || value.startsWith("~/") || value.includes("/")) {
    return resolvePath(value, process.cwd());
  }
  return value;
}

async function overview(workspacePath: string, settings: Settings, signal: AbortSignal | undefined): Promise<Overview> {
  const paths = await configPaths(workspacePath, settings);
  const stateDir = stateDirectory(settings);
  if (paths.length === 0) {
    return { version: 1, config: { paths: [], exists: false }, stateDir, jobs: [] };
  }
  const listed = await listJobs(paths, stateDir, settings, signal);
  const scheduleState = await scheduleStates(listed, signal);
  const jobs = await Promise.all(listed.map(async (job): Promise<JobSummary> => {
    const receipt = await latestReceipt(stateDir, job.name);
    const status = receipt?.status ?? stringOf(job["status"]) ?? "never";
    const locks = job["locks"];
    const schedule = stringOf(job["schedule"]) ?? "";
    return {
      name: job.name,
      schedule,
      scheduleState: schedule === "" ? null : scheduleState.get(job.name) ?? "unknown",
      enabled: job["enabled"] !== false,
      locks: Array.isArray(locks) ? locks.filter((lock): lock is string => typeof lock === "string") : [],
      status,
      startedAt: receipt?.startedAt ?? stringOf(job["startedAt"]),
      endedAt: receipt?.endedAt ?? null,
      durationSeconds: numeric(receipt?.durationSeconds ?? job["durationSeconds"]),
      nextAt: stringOf(job["nextAt"]),
      runId: receipt?.runId ?? null,
      running: status === "running",
    };
  }));
  jobs.sort((left, right) => left.name.localeCompare(right.name));
  return { version: 1, config: { paths, exists: true }, stateDir, jobs };
}

async function listJobs(
  paths: readonly string[],
  stateDir: string,
  settings: Settings,
  signal: AbortSignal | undefined,
): Promise<ListedJob[]> {
  const args = ["list", "--json"];
  for (const path of paths) args.push("--config", path);
  args.push("--state-dir", stateDir);
  const { stdout } = await jobctl(settings, args, signal);
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error("jobctl list returned invalid JSON");
  }
  if (!Array.isArray(value)) throw new Error("jobctl list returned an unexpected response");
  return value.filter(isListedJob);
}

function isListedJob(value: unknown): value is ListedJob {
  const record = recordOf(value);
  return record !== undefined && typeof record["name"] === "string";
}

async function scheduleStates(
  jobs: readonly ListedJob[],
  signal: AbortSignal | undefined,
): Promise<Map<string, ScheduleState>> {
  const names = jobs
    .filter((job) => (stringOf(job["schedule"]) ?? "") !== "")
    .map((job) => job.name);
  if (names.length === 0) return new Map();
  try {
    if (process.platform === "linux") return await systemdScheduleStates(names, signal);
    if (process.platform === "darwin") return await launchdScheduleStates(names, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return new Map(names.map((name) => [name, "unknown"]));
}

async function systemdScheduleStates(
  names: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Map<string, ScheduleState>> {
  const units = names.map((name) => `jobctl-${name}.timer`);
  const result = await exec("systemctl", [
    "--user", "show", ...units,
    "--property=Id", "--property=LoadState", "--property=ActiveState", "--no-pager",
  ], {
    timeout: LIST_TIMEOUT_MS,
    signal,
    maxBuffer: 1 << 20,
    env: process.env,
    windowsHide: true,
  });
  const states = new Map<string, ScheduleState>(names.map((name) => [name, "inactive"]));
  for (const block of String(result.stdout).split(/\r?\n\s*\r?\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const separator = line.indexOf("=");
      if (separator > 0) fields.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const id = fields.get("Id");
    const name = id?.match(/^jobctl-([a-z0-9-]+)\.timer$/)?.[1];
    if (name === undefined || !states.has(name)) continue;
    states.set(name, fields.get("LoadState") === "loaded" && fields.get("ActiveState") === "active"
      ? "active"
      : "inactive");
  }
  return states;
}

async function launchdScheduleStates(
  names: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Map<string, ScheduleState>> {
  const result = await exec("launchctl", ["list"], {
    timeout: LIST_TIMEOUT_MS,
    signal,
    maxBuffer: 1 << 20,
    env: process.env,
    windowsHide: true,
  });
  const loaded = new Set(String(result.stdout).split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).at(-1))
    .filter((label): label is string => label?.startsWith("com.jobctl.") === true));
  return new Map(names.map((name) => [name, loaded.has(`com.jobctl.${name}`) ? "active" : "inactive"]));
}

async function runJob(
  workspacePath: string,
  settings: Settings,
  input: JsonValue,
  signal: AbortSignal | undefined,
): Promise<RunResult> {
  const name = jobName(input);
  const paths = await configPaths(workspacePath, settings);
  const stateDir = stateDirectory(settings);
  if (paths.length === 0) throw new Error("No jobs.toml was found in this workspace");
  const listed = await listJobs(paths, stateDir, settings, signal);
  if (!listed.some((job) => job.name === name)) throw new Error(`Unknown job: ${name}`);
  const args = ["run", name];
  for (const path of paths) args.push("--config", path);
  args.push("--state-dir", stateDir, "--trigger", "manual");
  const child = startJobctl(settings, args);
  const stderr = collectStderr(child);
  const early = await probe(child);
  if (early.state === "running") {
    child.removeAllListeners("error");
    child.unref();
    return { started: true, name };
  }
  if (early.state === "error") throw new Error(early.error.message);
  if (early.code !== 0) {
    throw new Error(stderr().trim() || `jobctl run exited with ${early.code ?? early.signal}`);
  }
  return { started: true, name, finished: true };
}

async function changeSchedule(
  workspacePath: string,
  settings: Settings,
  input: JsonValue,
  active: boolean,
  signal: AbortSignal | undefined,
): Promise<ScheduleResult> {
  const name = jobName(input);
  const paths = await configPaths(workspacePath, settings);
  const stateDir = stateDirectory(settings);
  if (paths.length === 0) throw new Error("No jobs.toml was found in this workspace");
  const listed = await listJobs(paths, stateDir, settings, signal);
  const job = listed.find((candidate) => candidate.name === name);
  if (job === undefined) throw new Error(`Unknown job: ${name}`);
  if ((stringOf(job["schedule"]) ?? "") === "") throw new Error(`Job ${name} has no schedule`);
  if (active && job["enabled"] === false) {
    throw new Error(`Job ${name} is disabled in jobs.toml`);
  }
  const args = active ? ["install", name] : ["uninstall", name];
  if (active) for (const path of paths) args.push("--config", path);
  args.push("--state-dir", stateDir);
  await jobctl(settings, args, signal, SCHEDULE_CHANGE_TIMEOUT_MS);
  return {
    changed: true,
    name,
    active,
    message: active ? `Activated the schedule for ${name}.` : `Deactivated the schedule for ${name}.`,
  };
}

/**
 * Removes a job for good: its definition in the config file that holds it, its
 * scheduler unit, and its run history. The edited config is validated before
 * anything is removed, and the file is replaced only once the rest succeeded.
 */
async function deleteJob(
  workspacePath: string,
  settings: Settings,
  input: JsonValue,
  signal: AbortSignal | undefined,
): Promise<DeleteResult> {
  const name = jobName(input);
  const paths = await configPaths(workspacePath, settings);
  const stateDir = stateDirectory(settings);
  if (paths.length === 0) throw new Error("No jobs.toml was found in this workspace");
  const listed = await listJobs(paths, stateDir, settings, signal);
  const job = listed.find((candidate) => candidate.name === name);
  if (job === undefined) throw new Error(`Unknown job: ${name}`);
  const receipt = await latestReceipt(stateDir, name);
  if (receipt?.status === "running") {
    throw new Error(`Job ${name} is running. Stop it before deleting it.`);
  }
  const definition = stringOf(job["config"]);
  if (definition === null || !paths.includes(definition)) {
    throw new Error(`jobctl did not report which config file defines ${name}`);
  }
  const original = await readFile(definition, "utf8");
  const edited = removeJobDefinition(original, name, definition);
  if ("error" in edited) throw new Error(edited.error);

  const candidate = join(dirname(definition), `.${basename(definition)}.${name}.delete`);
  await writeFile(candidate, edited.text, { mode: 0o600 });
  try {
    const args = ["validate"];
    for (const path of paths) args.push("--config", path === definition ? candidate : path);
    await jobctl(settings, args, signal);
  } finally {
    await rm(candidate, { force: true });
  }

  await jobctl(settings, ["uninstall", name, "--state-dir", stateDir], signal, SCHEDULE_CHANGE_TIMEOUT_MS);
  const runs = await countRuns(stateDir, name);
  await rm(join(stateDir, "runs", name), { recursive: true, force: true });
  await writeFile(definition, edited.text, "utf8");

  return {
    deleted: true,
    name,
    definition,
    runs,
    message: `Deleted ${name} from ${basename(definition)} with ${runs} ${runs === 1 ? "run" : "runs"}.`,
  };
}

async function countRuns(stateDir: string, name: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(join(stateDir, "runs", name), { withFileTypes: true });
  } catch {
    return 0;
  }
  return entries.filter((entry) => entry.isDirectory() && RUN_ID.test(entry.name)).length;
}

/**
 * Removes every `[jobs.<name>]` table, including sub-tables such as
 * `[jobs.<name>.env]`, and keeps the rest of the file byte for byte. A
 * definition that is not a table (an inline `jobs.name = { … }`) is refused,
 * because rewriting it correctly needs a TOML writer this plugin does not have.
 */
function removeJobDefinition(content: string, name: string, path: string): { text: string } | { error: string } {
  const lines = content.split("\n");
  const headers: { index: number; key: string[] }[] = [];
  lines.forEach((line, index) => {
    const key = tableKey(line);
    if (key !== undefined) headers.push({ index, key });
  });
  const owned = headers.filter((header) => isJobTable(header.key, name));
  if (owned.length === 0) {
    return { error: `${path} does not define ${name} as a table. Remove it by hand.` };
  }
  // Walk backwards so every index before the removed span stays valid.
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    const header = headers[i];
    if (header === undefined || !isJobTable(header.key, name)) continue;
    const next = headers[i + 1];
    lines.splice(header.index, (next?.index ?? lines.length) - header.index);
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
  return { text: text.endsWith("\n") ? text : `${text}\n` };
}

function tableKey(line: string): string[] | undefined {
  const match = line.match(/^[ \t]*\[([^[\]\n]*)\][ \t]*(?:#.*)?$/);
  if (match === null || match[1] === undefined) return undefined;
  return splitKey(match[1]);
}

function splitKey(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ".") {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts.filter((part) => part !== "");
}

function isJobTable(key: readonly string[], name: string): boolean {
  return key.length >= 2 && key[0] === "jobs" && key[1] === name;
}

async function stopJob(settings: Settings, input: JsonValue): Promise<StopResult> {
  const name = jobName(input);
  const stateDir = stateDirectory(settings);
  const receipt = await latestReceipt(stateDir, name);
  if (receipt === null || receipt.status !== "running") {
    throw new Error(`Job ${name} is not running`);
  }
  const child = startJobctl(settings, ["stop", name, "--state-dir", stateDir]);
  const stderr = collectStderr(child);
  const early = await probe(child);
  if (early.state === "running") {
    child.removeAllListeners("error");
    child.unref();
    return { stopped: true, name, message: `Stop requested for ${name}.` };
  }
  if (early.state === "error") throw new Error(early.error.message);
  if (early.code !== 0) {
    if (/unknown command|unknown flag|unexpected argument/i.test(stderr())) {
      const unsupported = new Error(
        "This jobctl version has no stop command. Update jobctl to a version that includes it.",
      ) as ExecFailure;
      unsupported.code = "stop-unsupported";
      throw unsupported;
    }
    throw new Error(stderr().trim() || `jobctl stop exited with ${early.code ?? early.signal}`);
  }
  return { stopped: true, name, message: stderr().trim() || `Stopped ${name}.` };
}

function startJobctl(settings: Settings, args: string[]): ChildProcess {
  return spawn(settings.binary, args, {
    env: process.env,
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
}

function collectStderr(child: ChildProcess): () => string {
  let stderr = "";
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
  }
  return () => stderr;
}

function probe(child: ChildProcess): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ state: "running" }), RUN_PROBE_MS);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ state: "error", error });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ state: "exit", code, signal });
    });
  });
}

async function readLog(settings: Settings, input: JsonValue, signal: AbortSignal | undefined): Promise<LogResult> {
  const name = jobName(input);
  const stateDir = stateDirectory(settings);
  const receipt = await latestReceipt(stateDir, name);
  if (receipt === null) throw new Error(`No run recorded for ${name}`);
  const path = join(stateDir, "runs", name, receipt.runId, basename(receipt.log || "output.log"));
  let info: Stats;
  try {
    info = await stat(path);
  } catch {
    throw new Error(`No log for the latest run of ${name}`);
  }
  const start = Math.max(0, info.size - MAX_LOG_BYTES);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(info.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    if (signal?.aborted) throw new Error("Request cancelled");
    return { name, runId: receipt.runId, status: receipt.status, log: buffer.toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function latestReceipt(stateDir: string, name: string): Promise<Receipt | null> {
  const base = join(stateDir, "runs", name);
  let entries: Dirent[];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return null;
  }
  let latest: Receipt | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    let value: unknown;
    try {
      value = JSON.parse(await readFile(join(base, entry.name, "meta.json"), "utf8"));
    } catch {
      continue;
    }
    const receipt = recordOf(value);
    if (receipt === undefined || receipt["job"] !== name) continue;
    const startedAt = stringOf(receipt["startedAt"]);
    if (startedAt === null || !Number.isFinite(Date.parse(startedAt))) continue;
    if (latest !== null && Date.parse(startedAt) <= Date.parse(latest.startedAt)) continue;
    latest = {
      job: name,
      runId: entry.name,
      startedAt,
      endedAt: stringOf(receipt["endedAt"]),
      status: stringOf(receipt["status"]) ?? undefined,
      durationSeconds: numeric(receipt["durationSeconds"]),
      log: stringOf(receipt["log"]) ?? "output.log",
    };
  }
  return latest;
}

async function jobctl(
  settings: Settings,
  args: string[],
  signal: AbortSignal | undefined,
  timeout = LIST_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await exec(settings.binary, args, {
      timeout,
      signal,
      maxBuffer: 1 << 20,
      env: process.env,
      windowsHide: true,
    });
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  } catch (error) {
    const failure: ExecFailure = error instanceof Error ? error : new Error(String(error));
    if (failure.code === "ENOENT") {
      const missing = new Error(
        `jobctl was not found at ${settings.binary}. Set plugins.jobs.settings.binary to its path.`,
      ) as ExecFailure;
      missing.code = "jobctl-missing";
      throw missing;
    }
    if (signal?.aborted) {
      const aborted = new Error("Request cancelled");
      aborted.name = "AbortError";
      throw aborted;
    }
    if (failure.killed || failure.code === "ETIMEDOUT" || failure.signal) {
      throw new Error(`jobctl ${args[0] ?? ""} did not finish within ${Math.round(timeout / 1000)} s`);
    }
    const detail = String(failure.stderr || failure.message || "").trim();
    const rejected = new Error(detail || `jobctl ${args[0] ?? ""} failed`) as ExecFailure;
    rejected.code = typeof failure.code === "number" ? failure.code : "jobctl-failed";
    throw rejected;
  }
}

function jobName(input: JsonValue): string {
  const record = recordOf(input);
  if (record === undefined) throw new Error("A job name is required");
  const name = record["name"];
  if (typeof name !== "string" || !JOB_NAME.test(name)) throw new Error("Invalid job name");
  return name;
}

// configPaths answers the configuration files the panel reads, in load order. It
// mirrors jobctl's own pairing: the main file, then the local file beside it.
// A local file that does not exist is left out, so jobctl never opens it.
async function configPaths(workspacePath: string, settings: Settings): Promise<string[]> {
  const main = settings.config !== undefined
    ? resolvePath(settings.config, workspacePath)
    : join(workspacePath, "jobs.toml");
  if (!(await exists(main))) return [];
  const local = join(dirname(main), LOCAL_CONFIG);
  return (await exists(local)) ? [main, local] : [main];
}

function stateDirectory(settings: Settings): string {
  if (settings.stateDir !== undefined) return resolvePath(settings.stateDir, homedir());
  if (process.env["JOBCTL_STATE_DIR"]) return resolvePath(process.env["JOBCTL_STATE_DIR"], process.cwd());
  const stateHome = process.env["XDG_STATE_HOME"];
  if (stateHome) return join(resolvePath(stateHome, homedir()), "jobctl");
  return join(homedir(), ".local", "state", "jobctl");
}

function resolvePath(value: string, base: string): string {
  let text = value;
  if (text === "~") text = homedir();
  else if (text.startsWith("~/")) text = join(homedir(), text.slice(2));
  return isAbsolute(text) ? text : join(base, text);
}

function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
