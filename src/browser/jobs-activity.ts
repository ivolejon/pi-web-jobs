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

const RUNNING_POLL_MS = 1500;
const IDLE_POLL_MS = 5000;

/**
 * The running marker in the Jobs tab. It renders into the tab's badge, which the
 * host wraps in a teal pill; `jobs-badge.css` removes that pill for this badge
 * only, so the marker is a plain pulsing dot beside the label.
 *
 * The host renders a badge once per tab-strip render, so this element polls the
 * overview itself: every 1.5 s while something runs, every 5 s while idle, and
 * never while the page is hidden.
 */
const style = `
  :host { display: inline-flex; width: 10px; height: 10px; }
  :host([hidden]) { display: none; }
  .dot { display: block; width: 10px; height: 10px; border-radius: 50%; background: var(--pi-success, #008c82); }
  .dot.live { animation: jobs-activity-pulse 1.4s ease-in-out infinite; }
  @keyframes jobs-activity-pulse { 50% { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) { .dot.live { animation: none !important; } }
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
  #running = 0;
  #stopped = false;

  constructor() {
    super();
    const sheet = document.createElement("style");
    sheet.textContent = style;
    const dot = document.createElement("span");
    dot.className = "dot live";
    this.#root.replaceChildren(sheet, dot);
    this.hidden = true;
    this.title = "";
  }

  set context(value: WorkspacePanelContextV5 | undefined) {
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
          this.#setRunning(result.jobs.filter((job) => job.running).length);
        }
      } catch {
        // An indicator is a hint, never a claim: an unreadable overview hides it.
        if (!controller.signal.aborted) this.#setRunning(0);
      }
    }
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.#poll(), this.#running > 0 ? RUNNING_POLL_MS : IDLE_POLL_MS);
  }

  #setRunning(running: number): void {
    if (running === this.#running) return;
    this.#running = running;
    this.hidden = running === 0;
    const label = running === 0 ? "" : running === 1 ? "1 job is running" : `${running} jobs are running`;
    this.title = label;
    this.setAttribute("aria-label", label);
  }
}
