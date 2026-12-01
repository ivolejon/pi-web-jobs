/** Pure view helpers, kept free of the DOM so they can be tested with node --test. */

/** One job in the overview, as the server sends it. */
export type Job = {
  name: string;
  schedule: string;
  scheduleState: "active" | "inactive" | "unknown" | null;
  enabled: boolean;
  locks: string[];
  status: string;
  startedAt: string | null;
  durationSeconds: number | null;
  nextAt: string | null;
  runId: string | null;
  running: boolean;
};

/** The server's overview response. */
export type Overview = {
  version: 1;
  config: { paths: string[]; exists: boolean };
  jobs: Job[];
};

/**
 * Operations this plugin exposes. PI WEB accepts only `/^[a-z][a-z0-9.-]*$/`
 * and at most 128 characters, so a camelCase name is rejected before it reaches
 * the plugin.
 */
export const OPERATIONS = {
  overview: "overview",
  run: "run",
  stop: "stop",
  logs: "logs",
  activateSchedule: "activate-schedule",
  deactivateSchedule: "deactivate-schedule",
  deleteJob: "delete-job",
} as const;

/** The host's rule for an operation name. */
export const OPERATION_PATTERN = /^[a-z][a-z0-9.-]*$/u;

export type JobGroups = {
  running: Job[];
  scheduled: Job[];
  manual: Job[];
};

export function groupJobs(jobs: readonly Job[]): JobGroups {
  const running: Job[] = [];
  const scheduled: Job[] = [];
  const manual: Job[] = [];
  for (const job of jobs) {
    if (job.running) running.push(job);
    if (job.schedule !== "") scheduled.push(job);
    else if (!job.running) manual.push(job);
  }
  const byName = (left: Job, right: Job): number => left.name.localeCompare(right.name);
  return {
    running: running.sort(byName),
    scheduled: scheduled.sort(byName),
    manual: manual.sort(byName),
  };
}

export function formatTimestamp(value: unknown, locale?: string): string {
  if (typeof value !== "string") return "-";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "-";
  return new Date(time).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

export function formatElapsed(startedAt: unknown, now: number = Date.now()): string {
  if (typeof startedAt !== "string") return "-";
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "-";
  let seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  let minutes = Math.floor(seconds / 60);
  seconds %= 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  minutes %= 60;
  return `${hours}h ${minutes}m`;
}

export function formatDuration(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "-";
  if (value < 60) return `${value.toFixed(1)}s`;
  let seconds = Math.round(value);
  let minutes = Math.floor(seconds / 60);
  seconds %= 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  minutes %= 60;
  return `${hours}h ${minutes}m`;
}

export function statusText(job: Job): string {
  if (job.running) return "running";
  if (job.durationSeconds !== null && job.durationSeconds !== undefined) {
    return `${job.status} · ${formatDuration(job.durationSeconds)}`;
  }
  return job.status;
}

export function scheduleStateText(job: Job): string {
  switch (job.scheduleState) {
    case "active": return "Active";
    case "inactive": return "Inactive";
    case "unknown": return "Unknown";
    default: return "-";
  }
}

export function isOverview(value: unknown): value is Overview {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate["version"] !== 1) return false;
  const config = candidate["config"];
  if (config === null || typeof config !== "object") return false;
  const configFields = config as Record<string, unknown>;
  const paths = configFields["paths"];
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) return false;
  if (typeof configFields["exists"] !== "boolean") return false;
  const jobs = candidate["jobs"];
  return Array.isArray(jobs) && jobs.every(isJob);
}

function isJob(value: unknown): value is Job {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const job = value as Record<string, unknown>;
  const scheduleState = job["scheduleState"];
  return typeof job["name"] === "string"
    && typeof job["schedule"] === "string"
    && (scheduleState === "active" || scheduleState === "inactive" || scheduleState === "unknown" || scheduleState === null)
    && typeof job["running"] === "boolean";
}
