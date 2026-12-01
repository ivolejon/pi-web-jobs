/** Pure view helpers, kept free of the DOM so they can be tested with node --test. */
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
};
/** The host's rule for an operation name. */
export const OPERATION_PATTERN = /^[a-z][a-z0-9.-]*$/u;
export function groupJobs(jobs) {
    const running = [];
    const scheduled = [];
    const manual = [];
    for (const job of jobs) {
        if (job.running)
            running.push(job);
        if (job.schedule !== "")
            scheduled.push(job);
        else if (!job.running)
            manual.push(job);
    }
    const byName = (left, right) => left.name.localeCompare(right.name);
    return {
        running: running.sort(byName),
        scheduled: scheduled.sort(byName),
        manual: manual.sort(byName),
    };
}
export function formatTimestamp(value, locale) {
    if (typeof value !== "string")
        return "-";
    const time = Date.parse(value);
    if (!Number.isFinite(time))
        return "-";
    return new Date(time).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}
export function formatElapsed(startedAt, now = Date.now()) {
    if (typeof startedAt !== "string")
        return "-";
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start))
        return "-";
    let seconds = Math.max(0, Math.floor((now - start) / 1000));
    if (seconds < 60)
        return `${seconds}s`;
    let minutes = Math.floor(seconds / 60);
    seconds %= 60;
    if (minutes < 60)
        return `${minutes}m ${seconds}s`;
    const hours = Math.floor(minutes / 60);
    minutes %= 60;
    return `${hours}h ${minutes}m`;
}
export function formatDuration(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        return "-";
    if (value < 60)
        return `${value.toFixed(1)}s`;
    let seconds = Math.round(value);
    let minutes = Math.floor(seconds / 60);
    seconds %= 60;
    if (minutes < 60)
        return `${minutes}m ${seconds}s`;
    const hours = Math.floor(minutes / 60);
    minutes %= 60;
    return `${hours}h ${minutes}m`;
}
export function statusText(job) {
    if (job.running)
        return "running";
    if (job.durationSeconds !== null && job.durationSeconds !== undefined) {
        return `${job.status} · ${formatDuration(job.durationSeconds)}`;
    }
    return job.status;
}
export function scheduleStateText(job) {
    switch (job.scheduleState) {
        case "active": return "Active";
        case "inactive": return "Inactive";
        case "unknown": return "Unknown";
        default: return "-";
    }
}
export function isOverview(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return false;
    const candidate = value;
    if (candidate["version"] !== 1)
        return false;
    const config = candidate["config"];
    if (config === null || typeof config !== "object")
        return false;
    const configFields = config;
    const paths = configFields["paths"];
    if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string"))
        return false;
    if (typeof configFields["exists"] !== "boolean")
        return false;
    const jobs = candidate["jobs"];
    return Array.isArray(jobs) && jobs.every(isJob);
}
function isJob(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return false;
    const job = value;
    const scheduleState = job["scheduleState"];
    return typeof job["name"] === "string"
        && typeof job["schedule"] === "string"
        && (scheduleState === "active" || scheduleState === "inactive" || scheduleState === "unknown" || scheduleState === null)
        && typeof job["running"] === "boolean";
}
