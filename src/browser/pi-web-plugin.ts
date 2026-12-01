import type {
  PiWebPluginV5,
  PluginCapability,
  StylesheetIntegrationCapabilityV1,
} from "@jmfederico/pi-web/plugin-api";
import { defineJobsPanel } from "./jobs-panel.js";
import { defineJobsActivity } from "./jobs-activity.js";

/**
 * The Jobs tab: the selected workspace's jobctl jobs, their schedules, the runs
 * that are in progress now, logs, and Run and Stop actions.
 *
 * The browser entry renders the panel and calls its paired server entry for the
 * workspace's jobs.toml and the machine's jobctl state.
 */

function isStylesheetIntegration(value: unknown): value is StylesheetIntegrationCapabilityV1 {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<"registerRoot" | "createController" | "subscribe", unknown>;
  return (
    typeof candidate.registerRoot === "function"
    && typeof candidate.createController === "function"
    && typeof candidate.subscribe === "function"
  );
}

const stylesheetIntegrationCapability: PluginCapability<StylesheetIntegrationCapabilityV1, 1> = {
  pluginId: "pi-web",
  id: "stylesheet-integration",
  version: 1,
  parse(value) {
    if (!isStylesheetIntegration(value)) {
      throw new Error("Stylesheet integration v1 requires registerRoot, createController and subscribe");
    }
    return value;
  },
};

let stylesheetIntegration: StylesheetIntegrationCapabilityV1 | undefined;

const plugin: PiWebPluginV5 = {
  apiVersion: 5,
  name: "Jobs",
  requires: [stylesheetIntegrationCapability],
  activate: ({ html, svg }) => {
    defineJobsPanel();
    defineJobsActivity();
    return {
      start({ capabilities }) {
        try {
          stylesheetIntegration = capabilities.resolve(stylesheetIntegrationCapability);
        } catch {
          stylesheetIntegration = undefined;
        }
      },
      contributions: {
        stylesheets: [{
          id: "badge",
          url: new URL("./jobs-badge.css", import.meta.url).href,
          order: 1000,
        }],
        workspacePanels: [
          {
            id: "workspace.jobs",
            title: "Jobs",
            icon: svg`
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="5" width="18" height="16" rx="2"></rect>
                <path d="M8 3v4"></path>
                <path d="M16 3v4"></path>
                <path d="M3 10h18"></path>
                <path d="M8 14h3"></path>
                <path d="M8 17h6"></path>
              </svg>
            `,
            order: 46,
            invalidationResources: ["workspace.files"],
            badge: (context) => html`<jobs-activity .context=${context}></jobs-activity>`,
            render: (context) =>
              html`<jobs-panel .context=${context} .stylesheetIntegration=${stylesheetIntegration}></jobs-panel>`,
          },
        ],
      },
    };
  },
};

export default plugin;
