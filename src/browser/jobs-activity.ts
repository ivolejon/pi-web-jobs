import type {
  JsonValue,
  PluginPeerRequestOptions,
  WorkspacePanelContextV5,
} from "@jmfederico/pi-web/plugin-api";
import { isOverview } from "./view.js";

/** The part of the paired server peer this element calls. */
type RequestPeer = {
  request(operation: string, input: JsonValue, options?: PluginPeerRequestOptions): Promise<JsonValue>;
};

function requestPeer(context: WorkspacePanelContextV5 | undefined): RequestPeer | undefined {
  const peer = context?.peer;
  if (peer === undefined || peer.request === undefined) return undefined;
  return peer as RequestPeer;
}

/**
 * A live marker in the Jobs tab strip: an animated spinner while any job runs,
 * nothing otherwise. It polls on its own, because the host re-renders a badge
 * only when it re-renders the tab strip, and a running job ends without one.
 *
 * A job that runs for an hour must not cost a request every second, so the
 * element polls every 1.5 s while something runs and every 5 s while idle.
 */
const RUNNING_POLL_MS = 1500;
const IDLE_POLL_MS = 5_000;

const style = `
  :host { display: inline-flex; align-items: center; }
  :host([hidden]) { display: none; }
 svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2.5; stroke-linecap: round; }
  @media (prefers-reduced-motion: reduce) { svg { animation: none !important; } }
  .spin { animation: jobs-activity-spin 1s linear infinite; transform-origin: 12px 12px; }
  @keyframes jobs-activity-spin { to { transform: rotate(360deg); } }
`;

export function defineJobsActivity(): void {
  if (customElements.get("jobs-activity") !== undefined) return;
  customElements.define("jobs-activity", JobsActivity);
}

class JobsActivity extends HTMLElement {
  #root = this.attachShadow({ mode: "closed" });
  #context: WorkspacePanelContextV5 | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #controller: AbortController | undefined;
  #running = false;
  #stopped = false;

  constructor() {
    super();
    const sheet = document.createElement("style");
    sheet.textContent = style;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("class", "spin");
    const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arc.setAttribute("d", "M12 4a8 8 0 1 1-8 8");
    svg.append(arc);
    this.#root.replaceChildren(sheet, svg);
    this.hidden = true;
    this.title = "";
  }

  set context(value: WorkspacePanelContextV5 | undefined) {
    if (value?.workspace.id === this.#context?.workspace.id) {
      this.#context = value;
      return;
    }
    this.#context = value;
    this.#restart();
  }

  get context(): WorkspacePanelContextV5 | undefined {
    return this.#context;
  }

  connectedCallback(): void {
    this.#restart();
  }

  disconnectedCallback(): void {
    this.#stopped = true;
    this.#cancel();
  }

  #restart(): void {
    this.#stopped = false;
    this.#cancel();
    void this.#poll();
  }

  #cancel(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#controller?.abort();
    this.#controller = undefined;
  }

  async #poll(): Promise<void> {
    if (this.#stopped) return;
    const peer = requestPeer(this.#context);
    if (peer !== undefined && document.visibilityState === "visible") {
      this.#controller?.abort();
      const controller = new AbortController();
      this.#controller = controller;
      try {
        const result = await peer.request("overview", {}, { signal: controller.signal });
        if (!controller.signal.aborted && isOverview(result)) {
          this.#setRunning(result.jobs.some((job) => job.running));
        }
      } catch {
        // A badge is a hint, never a claim: an unreadable overview hides it.
        if (!controller.signal.aborted) this.#setRunning(false);
      }
    }
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#poll(), this.#running ? RUNNING_POLL_MS : IDLE_POLL_MS);
  }

  #setRunning(running: boolean): void {
    if (running === this.#running) return;
    this.#running = running;
    this.hidden = !running;
    const label = running ? "A job is running" : "";
    this.title = label;
    this.setAttribute("aria-label", label);
  }
}
