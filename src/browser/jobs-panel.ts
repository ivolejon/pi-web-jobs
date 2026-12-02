import type {
  JsonValue,
  PluginPeerRequestOptions,
  StylesheetIntegrationCapabilityV1,
  WorkspacePanelContextV5,
} from "@jmfederico/pi-web/plugin-api";
import {
  ansiSegments,
  finishedAt,
  formatElapsed,
  formatTimestamp,
  groupJobs,
  isOverview,
  scheduleStateText,
  statusText,
  OPERATIONS,
} from "./view.js";
import type { AnsiColor, AnsiNamedColor, AnsiSegment, Job, Overview } from "./view.js";

const REFRESH_MS = 2000;
const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * PI WEB's shared UI bundle draws a bordered, filled button only for
 * `ui-button--action`; `ui-button` alone is a flat text button. The class list
 * lives in one place so a call site cannot silently drop the modifier.
 */
const BUTTON = "ui-button ui-button--action ui-button--compact";

/** The part of the paired server peer this panel calls. */
type RequestPeer = {
  request(operation: string, input: JsonValue, options?: PluginPeerRequestOptions): Promise<JsonValue>;
};

type LogState = {
  name: string;
  loading?: boolean;
  content?: string;
  status?: string;
  error?: string;
};

type ButtonOptions = {
  className?: string;
  disabled?: boolean;
  title?: string;
};

type Child = Node | string | number | null | undefined;

/**
 * ANSI colours mapped onto the host's theme tokens. The fallbacks match PI WEB's
 * light theme, so a theme that omits them still reads; a run keeps its hue in
 * every theme, which matters more in a log than terminal fidelity.
 */
const ANSI_PALETTE: Record<AnsiNamedColor, string> = {
  black: "var(--pi-muted, #5f586a)",
  gray: "var(--pi-dim, #766f7e)",
  red: "var(--pi-danger, #b51d49)",
  green: "var(--pi-success, #008c82)",
  yellow: "var(--pi-warning, #b05f00)",
  blue: "var(--pi-thinking, #4f83b3)",
  magenta: "var(--pi-purple, var(--pi-accent, #6430d8))",
  cyan: "var(--pi-tool, #238c86)",
  white: "var(--pi-text-bright, var(--pi-text, currentColor))",
};

/** A log colour as a CSS value: a theme token, or a 24-bit sequence as given. */
function cssColor(color: AnsiColor): string {
  if (typeof color === "string") return ANSI_PALETTE[color];
  const [red, green, blue] = color.rgb;
  return `rgb(${red} ${green} ${blue})`;
}

const style = `
  :host { display: block; height: 100%; overflow: auto; }
  .jobs { display: flex; flex-direction: column; gap: 18px; padding: 16px; max-width: 1100px; }
  .toolbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .toolbar h2 { margin: 0; font-size: 1.1rem; }
  .toolbar .muted { margin-top: 4px; }
  h2, h3, h4 { margin: 0; }
  h3 { font-size: .95rem; margin-bottom: 8px; }
  h4 { font-size: .95rem; }
  .muted { opacity: .65; font-size: .85rem; }
  .last-run { display: flex; flex-direction: column; gap: 2px; }
  .last-run time { white-space: nowrap; }
  .empty { margin: 0; }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 10px; }
  .card {
    display: flex; flex-direction: column; gap: 8px;
    background: var(--pi-surface, color-mix(in srgb, currentColor 4%, transparent));
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    border-radius: 8px; padding: 12px;
  }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; }
  th, td { padding: 6px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
  .error { border: 1px solid color-mix(in srgb, var(--pi-danger, #c33) 45%, transparent); border-radius: 8px; padding: 10px 12px; }
  tbody tr { background: var(--pi-surface, color-mix(in srgb, currentColor 4%, transparent)); }
  tbody tr:hover { background: var(--pi-surface-hover, var(--pi-surface)); }
  .notice { margin: 0; }
  .error p { margin: 6px 0 0; }
  pre { margin: 0; padding: 10px; border-radius: 8px; background: color-mix(in srgb, currentColor 7%, transparent); max-height: 340px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: .8rem; font-family: var(--pi-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); line-height: 1.45; tab-size: 4; }
  .ansi-bold { font-weight: 600; }
  .ansi-dim { opacity: .7; }
  .ansi-italic { font-style: italic; }
  .ansi-underline { text-decoration: underline; }
  .ansi-inverse { background: var(--pi-text); color: var(--pi-bg); }
  .status-icon { width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .status-passed { color: var(--pi-success, var(--pi-accent, #6d4aff)); }
  .status-failed, .status-timed_out, .status-start_failed { color: var(--pi-danger, var(--pi-error, #c0392b)); }
  .status-interrupted, .status-never { color: var(--pi-muted, var(--pi-text, currentColor)); opacity: .75; }
  .status-running { color: var(--pi-accent, #6d4aff); }
  .schedule-state { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
  .schedule-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .schedule-active { color: var(--pi-success, var(--pi-accent, #6d4aff)); }
  .schedule-inactive, .schedule-unknown { color: var(--pi-muted, var(--pi-text, currentColor)); }
  .state-note { margin-top: 2px; }
  .sources { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
  .spin { animation: jobs-spin 1s linear infinite; transform-origin: 12px 12px; }
  @keyframes jobs-spin { to { transform: rotate(360deg); } }
  @media (min-width: 701px) {
    td:first-child, td:last-child { white-space: nowrap; }
  }
  @media (max-width: 700px) {
    .jobs { padding: 12px; }
    table, tbody, tr, td { display: block; width: 100%; box-sizing: border-box; }
    thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    tbody { display: flex; flex-direction: column; gap: 8px; }
    tbody tr { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 8px; overflow: hidden; }
    td { display: grid; grid-template-columns: minmax(78px, .35fr) minmax(0, 1fr); gap: 8px; padding: 7px 10px; }
    td::before { content: attr(data-label); font-size: .78rem; font-weight: 600; opacity: .65; }
    td:last-child { border-bottom: 0; }
  }
`;

export function defineJobsPanel(): void {
  if (customElements.get("jobs-panel") !== undefined) return;
  customElements.define("jobs-panel", JobsPanel);
}

class JobsPanel extends HTMLElement {
  #root = this.attachShadow({ mode: "closed" });
  #style = document.createElement("style");
  #integration: StylesheetIntegrationCapabilityV1 | undefined;
  #releaseStyles: (() => void) | undefined;
  #context: WorkspacePanelContextV5 | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #controller: AbortController | undefined;
  #sequence = 0;
  #loading = true;
  #data: Overview | undefined;
  #error: string | undefined;
  #notice: string | undefined;
  #busy = new Set<string>();
  #log: LogState | undefined;
  #logPre: HTMLElement | undefined;
  #logView: { content: string; body: HTMLElement } | undefined;
  #logToken = 0;
  #forceLogBottom = false;

  constructor() {
    super();
    this.#style.textContent = style;
  }

  set stylesheetIntegration(value: StylesheetIntegrationCapabilityV1 | undefined) {
    this.#integration = value;
    if (this.isConnected) this.#registerStyles();
  }

  get stylesheetIntegration(): StylesheetIntegrationCapabilityV1 | undefined {
    return this.#integration;
  }

  set context(value: WorkspacePanelContextV5 | undefined) {
    const previous = this.#context;
    this.#context = value;
    if (previous?.workspace.id !== value?.workspace.id) {
      this.#logToken += 1;
      this.#log = undefined;
      this.#logPre = undefined;
      this.#forceLogBottom = false;
    }
    if (this.isConnected) this.#start();
    else this.#render();
  }

  get context(): WorkspacePanelContextV5 | undefined {
    return this.#context;
  }

  connectedCallback(): void {
    this.#registerStyles();
    this.#start();
  }

  disconnectedCallback(): void {
    this.#stop();
    this.#releaseStyles?.();
    this.#releaseStyles = undefined;
  }

  #registerStyles(): void {
    this.#releaseStyles?.();
    this.#releaseStyles = this.#integration?.registerRoot(this.#root, { sharedUi: true });
  }

  #start(): void {
    this.#stop();
    void this.#reload();
    const stored = this.#storedLog();
    if (this.#log === undefined && stored !== undefined) void this.#showLog(stored);
    this.#timer = setInterval(() => {
      if (!document.hidden) void this.#reload(true);
    }, REFRESH_MS);
  }

  #stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#controller?.abort();
    this.#controller = undefined;
  }

  #peer(): RequestPeer | undefined {
    const peer = this.#context?.peer;
    if (peer === undefined || peer.request === undefined) return undefined;
    return peer;
  }

  async #reload(silent = false): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) {
      this.#loading = false;
      this.#data = undefined;
      this.#error = "The Jobs backend is unavailable. Enable the plugin and restart the session daemon.";
      this.#render();
      return;
    }
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    const sequence = ++this.#sequence;
    if (!silent) {
      this.#loading = true;
      this.#error = undefined;
      this.#render();
    }
    try {
      const result = await peer.request("overview", {}, { signal: controller.signal });
      if (sequence !== this.#sequence) return;
      if (!isOverview(result)) throw new Error("The Jobs backend returned an invalid response");
      this.#data = result;
      this.#error = undefined;
      this.#loading = false;
    } catch (error) {
      if (sequence !== this.#sequence || controller.signal.aborted) return;
      this.#error = message(error);
      this.#loading = false;
    }
    this.#render();
  }

  async #run(name: string): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) return;
    this.#busy.add(name);
    this.#notice = undefined;
    this.#render();
    try {
      const result = objectOf(await peer.request("run", { name }));
      this.#notice = result?.["finished"] === true ? `Ran ${name}.` : `Started ${name}.`;
      if (this.isConnected) setTimeout(() => void this.#reload(true), 300);
    } catch (error) {
      this.#notice = message(error);
    } finally {
      this.#busy.delete(name);
      this.#render();
    }
  }

  async #setSchedule(name: string, active: boolean): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) return;
    this.#busy.add(name);
    this.#notice = undefined;
    this.#render();
    try {
      const operation = active ? OPERATIONS.activateSchedule : OPERATIONS.deactivateSchedule;
      const result = objectOf(await peer.request(operation, { name }));
      this.#notice = textField(result, "message")
        ?? `${active ? "Activated" : "Deactivated"} the schedule for ${name}.`;
      if (this.isConnected) setTimeout(() => void this.#reload(true), 300);
    } catch (error) {
      this.#notice = message(error);
    } finally {
      this.#busy.delete(name);
      this.#render();
    }
  }

  async #deleteJob(name: string): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) return;
    // A native modal: it blocks, cannot be missed, and needs no dialog of its own.
    const confirmed = window.confirm(
      `Delete the job "${name}"?\n\n`
      + "This removes its definition from its config file, its scheduler entry and its run history.",
    );
    if (!confirmed) return;
    this.#busy.add(name);
    this.#notice = undefined;
    this.#render();
    try {
      const result = objectOf(await peer.request(OPERATIONS.deleteJob, { name }));
      this.#notice = textField(result, "message") ?? `Deleted ${name}.`;
      if (this.#log?.name === name) {
        this.#log = undefined;
        this.#logPre = undefined;
        this.#storeLog(undefined);
      }
      if (this.isConnected) setTimeout(() => void this.#reload(true), 300);
    } catch (error) {
      this.#notice = message(error);
    } finally {
      this.#busy.delete(name);
      this.#render();
    }
  }

  async #stopJob(name: string): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) return;
    this.#busy.add(name);
    this.#notice = undefined;
    this.#render();
    try {
      const result = objectOf(await peer.request("stop", { name }));
      this.#notice = textField(result, "message") ?? `Stopped ${name}.`;
      if (this.isConnected) setTimeout(() => void this.#reload(true), 300);
    } catch (error) {
      this.#notice = message(error);
    } finally {
      this.#busy.delete(name);
      this.#render();
    }
  }

  async #showLog(name: string): Promise<void> {
    const peer = this.#peer();
    if (peer === undefined) return;
    const token = ++this.#logToken;
    this.#storeLog(name);
    this.#forceLogBottom = true;
    this.#log = { name, loading: true };
    this.#render();
    try {
      const result = objectOf(await peer.request("logs", { name }));
      if (token !== this.#logToken) return;
      this.#log = { name, content: textField(result, "log") ?? "", status: textField(result, "status") };
    } catch (error) {
      if (token !== this.#logToken) return;
      this.#log = { name, error: message(error) };
    }
    this.#render();
  }

  #logKey(): string | undefined {
    const workspace = this.#context?.workspace.id;
    return workspace !== undefined ? `jobs.log:${workspace}` : undefined;
  }

  #storedLog(): string | undefined {
    const key = this.#logKey();
    if (key === undefined) return undefined;
    try {
      return sessionStorage.getItem(key) ?? undefined;
    } catch {
      return undefined;
    }
  }

  #storeLog(name: string | undefined): void {
    const key = this.#logKey();
    if (key === undefined) return;
    try {
      if (name === undefined) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, name);
    } catch {
      // A browser that blocks session storage still gets the in-memory panel.
    }
  }

  #render(): void {
    const previous = this.#logPre;
    const atBottom = previous === undefined
      || previous.scrollHeight - previous.scrollTop - previous.clientHeight < 24;
    const offset = previous?.scrollTop ?? 0;

    const view = element("div", { class: "jobs" });
    const sources = this.#data?.config.paths ?? [];
    view.append(element("div", { class: "toolbar" },
      element("div", {},
        element("h2", { text: "Jobs" }),
        sources.length === 0
          ? element("div", { class: "muted", text: this.#context?.workspace.label ?? "" })
          : element("div", { class: "sources" }, ...sources.map((path) => element("div", { class: "muted", text: path }))),
      ),
      button("Refresh", () => void this.#reload(), { className: BUTTON }),
    ));
    if (this.#notice !== undefined) {
      view.append(element("p", { class: "notice", role: "status", text: this.#notice }));
    }
    if (this.#error !== undefined) {
      view.append(element("div", { class: "error", role: "alert" },
        element("strong", { text: "Could not load jobs" }),
        element("p", { text: this.#error }),
      ));
    }
    if (this.#loading && this.#data === undefined) {
      view.append(element("p", { class: "muted", text: "Loading jobs…" }));
    } else if (this.#data !== undefined) {
      this.#renderData(view, this.#data);
    }
    let logPre: HTMLElement | undefined;
    if (this.#log !== undefined) logPre = this.#renderLog(view, this.#log);
    this.#logPre = logPre;
    this.#root.replaceChildren(this.#style, view);
    if (logPre !== undefined) {
      logPre.scrollTop = this.#forceLogBottom || atBottom ? logPre.scrollHeight : offset;
      this.#forceLogBottom = false;
    }
  }

  #renderData(view: HTMLElement, data: Overview): void {
    if (!data.config.exists) {
      view.append(element("p", { class: "empty", text: "No jobs.toml in this workspace." }),
        element("p", { class: "muted", text: "Expected at jobs.toml, or beside it as jobs.local.toml." }));
      return;
    }
    const groups = groupJobs(data.jobs);
    view.append(element("section", {},
      element("h3", { text: "Running now" }),
      groups.running.length === 0
        ? element("p", { class: "empty muted", text: "Nothing is running." })
        : element("div", { class: "cards" }, ...groups.running.map((job) => this.#runningCard(job))),
    ));
    view.append(element("section", {},
      element("h3", { text: "Scheduled" }),
      groups.scheduled.length === 0
        ? element("p", { class: "empty muted", text: "No scheduled jobs." })
        : this.#jobTable(groups.scheduled, true),
    ));
    view.append(element("section", {},
      element("h3", { text: "On demand" }),
      groups.manual.length === 0
        ? element("p", { class: "empty muted", text: "No on-demand jobs." })
        : this.#jobTable(groups.manual, false),
    ));
  }

  #runningCard(job: Job): HTMLElement {
    const busy = this.#busy.has(job.name);
    return element("div", { class: "card" },
      element("div", { class: "row" },
        element("h4", { text: job.name }),
        statusIcon(job),
      ),
      element("div", { class: "muted", text: job.schedule === "" ? "On demand" : job.schedule }),
      element("div", { class: "muted", text: `Started ${formatTimestamp(job.startedAt)}` }),
      element("div", { class: "muted", text: `Running for ${formatElapsed(job.startedAt)}` }),
      element("div", { class: "row" },
        button(busy ? "Stopping…" : "Stop", () => void this.#stopJob(job.name), {
          className: BUTTON,
          disabled: busy,
          title: `Stop ${job.name}`,
        }),
        button("Log", () => void this.#showLog(job.name), { className: BUTTON, title: `Show the log of ${job.name}` }),
      ),
    );
  }

  #scheduleButtons(job: Job, busy: boolean): HTMLElement[] {
    const scheduleButton = (active: boolean): HTMLElement => button(
      busy
        ? `${active ? "Activating" : "Deactivating"}…`
        : (active ? "Activate" : "Deactivate"),
      () => void this.#setSchedule(job.name, active),
      {
        className: BUTTON,
        disabled: busy || (active && !job.enabled),
        title: active && !job.enabled
          ? `Enable ${job.name} in jobs.toml before activating its schedule`
          : `${active ? "Activate" : "Deactivate"} the schedule for ${job.name}`,
      },
    );
    if (job.scheduleState === "unknown") return [scheduleButton(true), scheduleButton(false)];
    return [scheduleButton(job.scheduleState !== "active")];
  }

  #deleteButtons(job: Job, busy: boolean): HTMLElement[] {
    return [button("Delete", () => void this.#deleteJob(job.name), {
      className: `${BUTTON} danger`,
      disabled: busy || job.running,
      title: job.running ? `Stop ${job.name} before deleting it` : `Delete ${job.name}`,
    })];
  }

  #jobTable(jobs: readonly Job[], withSchedule: boolean): HTMLElement {
    const rows = jobs.map((job) => {
      const busy = this.#busy.has(job.name);
      const cells = [
        element("td", { text: job.name, "data-label": "Job" }),
        ...(withSchedule ? [element("td", { text: job.schedule, "data-label": "Schedule" })] : []),
        ...(withSchedule ? [element("td", { "data-label": "State" },
          element("div", {},
            element("div", { class: `schedule-state schedule-${job.scheduleState ?? "unknown"}` },
              element("span", { class: "schedule-dot", "aria-hidden": "true" }),
              element("span", { text: scheduleStateText(job) }),
            ),
            ...(!job.enabled ? [element("div", { class: "muted state-note", text: "Disabled in jobs.toml" })] : []),
          ),
        )] : []),
        ...(withSchedule ? [element("td", {
          "data-label": "Next",
          text: !job.enabled
            ? "disabled"
            : job.scheduleState === "active"
              ? (job.nextAt ? formatTimestamp(job.nextAt) : "unknown")
              : "-",
        })] : []),
        element("td", { "data-label": "Last run" },
          element("div", { class: "last-run" },
            element("time", { class: "muted", text: formatTimestamp(finishedAt(job)) }),
            element("div", { class: "row" },
              statusIcon(job),
              element("span", { text: statusText(job) }),
            ),
          ),
        ),
        element("td", { "data-label": "Actions" },
          element("div", { class: "row" },
            button("Run", () => void this.#run(job.name), {
              className: BUTTON,
              disabled: busy || job.running,
              title: job.running ? `${job.name} is already running` : `Run ${job.name}`,
            }),
            ...(withSchedule ? this.#scheduleButtons(job, busy) : []),
            button("Log", () => void this.#showLog(job.name), {
              className: BUTTON,
              disabled: job.runId === null,
              title: job.runId === null ? `${job.name} has no runs yet` : `Show the log of ${job.name}`,
            }),
            ...this.#deleteButtons(job, busy),
          ),
        ),
      ];
      return element("tr", {}, ...cells);
    });
    const headers = ["Job", ...(withSchedule ? ["Schedule", "State", "Next"] : []), "Last run", "Actions"];
    return element("table", {},
      element("thead", {}, element("tr", {}, ...headers.map((text) => element("th", { text })))),
      element("tbody", {}, ...rows),
    );
  }

  #renderLog(view: HTMLElement, log: LogState): HTMLElement | undefined {
    let body: HTMLElement;
    let pre: HTMLElement | undefined;
    if (log.loading === true) {
      body = element("p", { class: "muted", text: "Loading log…" });
    } else if (log.error !== undefined) {
      body = element("p", { class: "error", text: log.error });
    } else {
      const content = log.content ?? "";
      if (this.#logView?.content === content) {
        pre = this.#logView.body;
      } else {
        pre = logBody(content === "" ? "(no output)" : content);
        this.#logView = { content, body: pre };
      }
      body = pre;
    }
    view.append(element("section", {},
      element("div", { class: "toolbar" },
        element("h3", { text: `Log: ${log.name}` }),
        button("Hide", () => {
          this.#logToken += 1;
          this.#log = undefined;
          this.#logPre = undefined;
          this.#logView = undefined;
          this.#forceLogBottom = false;
          this.#storeLog(undefined);
          this.#render();
        }, { className: BUTTON }),
      ),
      body,
    ));
    return pre;
  }
}

/**
 * Builds the log body. The host keeps `jobctl`'s log byte for byte, so a job
 * that colours its output leaves SGR sequences in it; drawing them keeps the
 * colour and drops the literal escapes.
 */
function logBody(content: string): HTMLElement {
  const pre = element("pre", { class: "log" });
  for (const segment of ansiSegments(content)) pre.append(ansiSpan(segment));
  return pre;
}

function ansiSpan(segment: AnsiSegment): HTMLElement {
  const span = document.createElement("span");
  span.textContent = segment.text;
  const { color, background, bold, dim, italic, underline, inverse } = segment.style;
  if (color !== undefined) span.style.color = cssColor(color);
  if (background !== undefined) {
    span.style.backgroundColor = `color-mix(in srgb, ${cssColor(background)} 22%, transparent)`;
  }
  const classes: string[] = [];
  if (bold === true) classes.push("ansi-bold");
  if (dim === true) classes.push("ansi-dim");
  if (italic === true) classes.push("ansi-italic");
  if (underline === true) classes.push("ansi-underline");
  if (inverse === true) classes.push("ansi-inverse");
  if (classes.length > 0) span.className = classes.join(" ");
  return span;
}

function statusIcon(job: Job): SVGSVGElement {
  const known = ["passed", "failed", "timed_out", "interrupted", "start_failed", "never"];
  const status = job.running ? "running" : (known.includes(job.status) ? job.status : "never");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `status-icon status-${status}`);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const path of iconPaths(status)) {
    const node = document.createElementNS(SVG_NS, "path");
    node.setAttribute("d", path);
    if (status === "running") node.setAttribute("class", "spin");
    svg.append(node);
  }
  return svg;
}

function iconPaths(status: string): string[] {
  switch (status) {
    case "passed":
      return ["M20 6 9 17l-5-5"];
    case "failed":
    case "timed_out":
    case "start_failed":
      return ["M18 6 6 18", "M6 6l12 12"];
    case "interrupted":
      return ["M9 6v12", "M15 6v12"];
    case "running":
      return ["M12 4a8 8 0 1 1-8 8"];
    default:
      return ["M5 12h14"];
  }
}

function element(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = typeof value === "string" ? value : String(value ?? "");
    else if (key === "className") node.className = typeof value === "string" ? value : "";
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === undefined || child === null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function button(label: string, onClick: () => void, options: ButtonOptions = {}): HTMLElement {
  return element("button", {
    type: "button",
    class: options.className ?? "",
    disabled: options.disabled,
    title: options.title,
    text: label,
    onclick: onClick,
  });
}

function objectOf(value: JsonValue): Record<string, JsonValue> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, JsonValue>;
}

function textField(value: Record<string, JsonValue> | undefined, key: string): string | undefined {
  const field = value?.[key];
  return typeof field === "string" ? field : undefined;
}

function message(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return String(error);
}
