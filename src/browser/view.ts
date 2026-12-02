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
  endedAt: string | null;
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
  scheduled: Job[];
  onDemand: Job[];
};

export function groupJobs(jobs: readonly Job[]): JobGroups {
  const scheduled: Job[] = [];
  const onDemand: Job[] = [];
  for (const job of jobs) {
    if (job.schedule !== "") scheduled.push(job);
    else onDemand.push(job);
  }
  const byName = (left: Job, right: Job): number => left.name.localeCompare(right.name);
  return {
    scheduled: scheduled.sort(byName),
    // An on-demand job has no schedule to sort by, so the one running now comes
    // first, then the most recently finished run; a job that never ran comes
    // last. The list answers "what ran last" before "what exists".
    onDemand: onDemand.sort((left, right) => byActivity(left, right) || byName(left, right)),
  };
}

/** The finish time of the newest run, oldest receipts lacking `endedAt` included. */
export function finishedAt(job: Job): string | null {
  if (job.endedAt !== null && job.endedAt !== undefined) return job.endedAt;
  if (job.running || job.startedAt === null || job.durationSeconds === null) return null;
  const start = Date.parse(job.startedAt);
  if (!Number.isFinite(start)) return null;
  return new Date(start + job.durationSeconds * 1000).toISOString();
}

function finishTime(job: Job): number {
  const value = finishedAt(job);
  const time = value === null ? Number.NaN : Date.parse(value);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/** Running first, then the newest finish, then jobs that never ran. */
function byActivity(left: Job, right: Job): number {
  if (left.running !== right.running) return left.running ? -1 : 1;
  return byLatestFinish(left, right);
}

function byLatestFinish(left: Job, right: Job): number {
  const leftTime = finishTime(left);
  const rightTime = finishTime(right);
  if (leftTime === rightTime) return 0;
  return leftTime > rightTime ? -1 : 1;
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

export function statusText(job: Job, now: number = Date.now()): string {
  if (job.running) {
    return job.startedAt === null ? "running" : `running · ${formatElapsed(job.startedAt, now)}`;
  }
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

/**
 * A colour a terminal log can name. Bright variants reuse the theme's hue: PI
 * WEB's palette carries one colour per meaning and a hard-coded lighter shade
 * would fight the selected theme. Bright black is the exception, since it reads
 * as muted grey rather than as black.
 */
export type AnsiNamedColor =
  | "black"
  | "gray"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white";

/** A named terminal colour, or a 24-bit colour from an extended SGR sequence. */
export type AnsiColor = AnsiNamedColor | { rgb: readonly [number, number, number] };

/** The SGR attributes a log run carries. */
export type AnsiStyle = {
  color?: AnsiColor;
  background?: AnsiColor;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
};

/** One run of log text and the style that applies to it. */
export type AnsiSegment = { text: string; style: AnsiStyle };

const SGR_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** C0 controls other than ESC, LF and TAB; the panel never draws these. */
const CONTROL_NOISE = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/gu;

const ESC = "\u001b";

/**
 * Splits a log into runs of styled text, so the panel can draw colours instead
 * of the escape sequences a program left behind when it thought it was on a
 * terminal. Cursor movement and title changes carry no meaning in a static log
 * view, so only SGR (`…m`) changes a run's style.
 */
export function ansiSegments(text: string): AnsiSegment[] {
  const source = text.replace(/\r\n?/gu, "\n");
  const segments: AnsiSegment[] = [];
  let style: AnsiStyle = {};
  let start = 0;
  let index = 0;
  const emit = (end: number): void => {
    const run = source.slice(start, end).replace(CONTROL_NOISE, "");
    if (run !== "") segments.push({ text: run, style });
  };
  while (index < source.length) {
    if (source[index] !== ESC) {
      index += 1;
      continue;
    }
    emit(index);
    const escape = readEscape(source, index);
    if (escape.sgr !== undefined) style = applySgr(style, escape.sgr);
    index = escape.end;
    start = index;
  }
  emit(source.length);
  return segments;
}

type Escape = { end: number; sgr?: string };

function readEscape(source: string, start: number): Escape {
  const kind = source[start + 1];
  if (kind === "[") {
    let index = start + 2;
    while (index < source.length && !isFinalByte(source[index] ?? "")) index += 1;
    if (index >= source.length) return { end: source.length };
    const sgr = source[index] === "m" ? source.slice(start + 2, index) : undefined;
    return { end: index + 1, sgr };
  }
  if (kind === "]") {
    let index = start + 2;
    while (index < source.length) {
      if (source[index] === "\u0007") return { end: index + 1 };
      if (source[index] === ESC && source[index + 1] === "\\") return { end: index + 2 };
      index += 1;
    }
    return { end: source.length };
  }
  return { end: Math.min(start + 2, source.length) };
}

function isFinalByte(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x40 && code <= 0x7e;
}

function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const next: AnsiStyle = { ...style };
  const groups = params === "" ? ["0"] : params.split(";");
  const paint = (color: AnsiColor, background: boolean): void => {
    if (background) next.background = color;
    else next.color = color;
  };
  for (let index = 0; index < groups.length; index += 1) {
    const parts = (groups[index] ?? "").split(":");
    const head = parts[0] ?? "";
    const code = head === "" ? 0 : sgrNumber(head);
    if (code === undefined) continue;
    if (code === 38 || code === 48) {
      const extended = extendedColor(groups, index, parts);
      if (extended.color !== undefined) paint(extended.color, code === 48);
      index = extended.next;
      continue;
    }
    const named = namedColor(code);
    if (named !== undefined) {
      paint(named.color, named.background);
      continue;
    }
    switch (code) {
      case 0:
        delete next.color;
        delete next.background;
        delete next.bold;
        delete next.dim;
        delete next.italic;
        delete next.underline;
        delete next.inverse;
        break;
      case 1: next.bold = true; break;
      case 2: next.dim = true; break;
      case 3: next.italic = true; break;
      case 4: next.underline = true; break;
      case 7: next.inverse = true; break;
      case 21:
      case 22:
        delete next.bold;
        delete next.dim;
        break;
      case 23: delete next.italic; break;
      case 24: delete next.underline; break;
      case 27: delete next.inverse; break;
      case 39: delete next.color; break;
      case 49: delete next.background; break;
      default: break;
    }
  }
  return next;
}

function namedColor(code: number): { color: AnsiColor; background: boolean } | undefined {
  if (code >= 30 && code <= 37) return { color: SGR_NAMES[code - 30] ?? "white", background: false };
  if (code >= 90 && code <= 97) return { color: brightName(code - 90), background: false };
  if (code >= 40 && code <= 47) return { color: SGR_NAMES[code - 40] ?? "white", background: true };
  if (code >= 100 && code <= 107) return { color: brightName(code - 100), background: true };
  return undefined;
}

function brightName(index: number): AnsiNamedColor {
  return index === 0 ? "gray" : SGR_NAMES[index] ?? "white";
}

function extendedColor(
  groups: readonly string[],
  index: number,
  parts: readonly string[],
): { color?: AnsiColor; next: number } {
  const colon = parts.slice(1).filter((part) => part !== "");
  if (colon.length > 0) {
    const mode = sgrNumber(colon[0] ?? "");
    if (mode === 5) return { color: indexedColor(sgrNumber(colon[1] ?? "")), next: index };
    if (mode === 2) {
      const channels = colon.slice(1).slice(-3);
      return {
        color: rgbColor(sgrNumber(channels[0] ?? ""), sgrNumber(channels[1] ?? ""), sgrNumber(channels[2] ?? "")),
        next: index,
      };
    }
    return { next: index };
  }
  const mode = sgrNumber(groups[index + 1] ?? "");
  if (mode === 5) {
    return { color: indexedColor(sgrNumber(groups[index + 2] ?? "")), next: Math.min(index + 2, groups.length - 1) };
  }
  if (mode === 2) {
    const end = Math.min(index + 4, groups.length - 1);
    return {
      color: rgbColor(
        sgrNumber(groups[index + 2] ?? ""),
        sgrNumber(groups[index + 3] ?? ""),
        sgrNumber(groups[index + 4] ?? ""),
      ),
      next: end,
    };
  }
  return { next: index };
}

/** The xterm 256-colour palette: 16 named colours, a 6x6x6 cube, then a grey ramp. */
function indexedColor(value: number | undefined): AnsiColor | undefined {
  if (value === undefined || value < 0 || value > 255) return undefined;
  if (value < 8) return SGR_NAMES[value] ?? "white";
  if (value < 16) return brightName(value - 8);
  if (value < 232) {
    const cube = value - 16;
    const level = (size: number): number => {
      const step = Math.floor(cube / size) % 6;
      return step === 0 ? 0 : 55 + step * 40;
    };
    return { rgb: [level(36), level(6), level(1)] };
  }
  const gray = 8 + (value - 232) * 10;
  return { rgb: [gray, gray, gray] };
}

function rgbColor(red: number | undefined, green: number | undefined, blue: number | undefined): AnsiColor | undefined {
  if (red === undefined || green === undefined || blue === undefined) return undefined;
  return { rgb: [channel(red), channel(green), channel(blue)] };
}

function channel(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function sgrNumber(value: string | undefined): number | undefined {
  if (value === undefined || !/^[0-9]+$/u.test(value)) return undefined;
  return Number(value);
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
