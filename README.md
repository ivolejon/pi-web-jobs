# Jobs

[![npm version](https://img.shields.io/npm/v/pi-web-jobs)](https://www.npmjs.com/package/pi-web-jobs)

A PI WEB tab that shows the selected workspace's `jobctl` jobs: which schedules are active, what ran last, and
what is running now. **Activate** and **Deactivate** control a job's scheduler entry, **Run** starts a job,
**Stop** ends a running job, and **Log** shows the tail of its output.

![The Jobs tab in PI WEB while a job runs](https://raw.githubusercontent.com/ivolejon/pi-web-jobs/main/docs/images/jobs-tab-live.png)

*The real tab in PI WEB while `architecture-tests` runs: the pulsing dot beside the label, both config files it
read, the running job, and a scheduled job with its next run. The host supplies the theme tokens and the button
styles.*

## Why this tab

`jobctl` already keeps the schedule in the workspace's `jobs.toml` and the runs in its state directory. This
tab puts the two beside each other:

- **Scheduled** shows whether each scheduler entry is active, its next run when active, and its last result.
- **Activate** installs and starts the scheduler entry through `jobctl install`.
- **Deactivate** stops and removes the scheduler entry through `jobctl uninstall`.
- **Running now** shows the jobs whose latest receipt says `running`, with how long they have been running.
- **Run** and **Stop** go through `jobctl`, so a manual run takes the same locks, timeout, receipt and log as a
  scheduled one.
- **Log** reads the latest run's `output.log` without leaving the tab.
- The **Jobs** tab carries a pulsing dot while jobs run, so a long job is visible without opening the panel.

**Delete** removes a job for good: its definition from the config file that holds it, its scheduler unit, and
its run history. The browser's own confirm dialog asks once before anything happens, because the definition is a
file in the repository. A definition that is an inline `jobs.<name> = { … }` rather than a `[jobs.<name>]` table
is refused, since rewriting it correctly needs a TOML writer this plugin does not have. A running job must be
stopped first.

A workspace may also carry a `jobs.local.toml` beside `jobs.toml`. The panel reads both, in that order, and
hands both to `jobctl`, which lets the local file restate a job the shared file defines. The header lists
every file it read, so a job is never shown without saying where it came from. The same pairing is what
`jobctl install` pins into the scheduler unit, so a scheduled run reads the same files as the panel.

## Requirements

- PI WEB with browser API v5 and server API v5, including the `stylesheet-integration` v1 capability. It was
  checked on PI WEB `1.202611.6`. An older host skips the tab instead of rendering it unstyled.
- `jobctl` on the session daemon's `PATH`, or named through `binary` below. It must provide:
  - `run`, `stop`, `install`, `uninstall` and `logs`, plus `list --json`
  - `list --json` naming each job's config file in `config`, and a `--config` flag that may be repeated, so the
    panel can read `jobs.toml` and `jobs.local.toml` together

  Those two arrived in [`jobctl` commit `088b38d`](https://github.com/ivolejon/jobctl/commit/088b38d), and no
  release tag exists yet. An older build reads one config file: the overview still lists jobs, but **Delete**
  cannot tell which file defines a job and refuses, and a run of a job defined only in `jobs.toml` fails with
  `unknown job`.
- A `jobs.toml` in the selected workspace, and optionally a `jobs.local.toml` beside it.
- A session-daemon restart after installation, because the plugin has a server entry. A browser reload alone is
  not enough.
- A session-daemon restart after **every** update as well, including a documentation-only one. The host serves a
  plugin's browser files from the revision the daemon has activated, and a package whose files changed advertises
  a revision the running daemon cannot serve: a page reload then loses the tab until the daemon restarts. The
  open tab keeps working, because its code is already loaded.

## Install

The package is [`pi-web-jobs`](https://www.npmjs.com/package/pi-web-jobs) on npm. It ships compiled
JavaScript, so installing or updating it never needs a build.

```bash
pi install npm:pi-web-jobs
systemctl --user restart pi-web-sessiond
```

Or open **Settings → Pi packages** in PI WEB, enter `npm:pi-web-jobs`, and install it there. Restarting the
session daemon interrupts active sessions and terminals, so finish important work first.

To follow `main` between releases, install the git source instead:

```bash
pi install git:github.com/ivolejon/pi-web-jobs
systemctl --user restart pi-web-sessiond
```

For local development, link a clone instead:

```bash
git clone https://github.com/ivolejon/pi-web-jobs.git
ln -sfn "$(pwd)/pi-web-jobs" ~/.pi-web/plugins/jobs
```

Then reload the browser and enable **Jobs** under **Settings → PI WEB plugins** if it is not enabled by
default. On a machine where `PI_WEB_DATA_DIR` is set, link into `$PI_WEB_DATA_DIR/plugins` instead.

## Settings

The plugin reads machine-global settings. In the PI WEB configuration (`$PI_WEB_CONFIG`, or
`~/.config/pi-web/config.json`):

```json
{
  "plugins": {
    "jobs": {
      "enabled": true,
      "settings": {
        "binary": "/usr/local/bin/jobctl",
        "stateDir": "/root/.local/state/jobctl",
        "config": "jobs.toml"
      }
    }
  }
}
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `binary` | The `jobctl` binary or its name | `$JOBCTL_BIN`, then `jobctl` |
| `stateDir` | The state directory `jobctl` uses | `$JOBCTL_STATE_DIR`, `$XDG_STATE_HOME/jobctl`, `~/.local/state/jobctl` |
| `config` | The config file, relative to each workspace | `jobs.toml` |

Restart the session daemon after a settings change.

## Behavior

| Section | Source |
| --- | --- |
| Config files | `<workspace>/jobs.toml`, then `<workspace>/jobs.local.toml` when it exists |
| Scheduled jobs | `jobctl list --json` over every config file |
| Schedule state on Linux | The active state of `jobctl-<name>.timer` in the systemd user manager |
| Schedule state on macOS | Whether `com.jobctl.<name>` is loaded in the user's launchd domain |
| Running now | The newest receipt under `stateDir/runs/<job>/` whose `status` is `running` |
| Last | The newest receipt for the job |
| Log | The last 64 KiB of the newest run's `output.log`, with ANSI colour sequences drawn as colours |
| Tab badge | A pulsing dot while any job's latest receipt is `running`; it polls every 1.5 s while running and every 5 s while idle, and stops when the tab strip unmounts |
| Delete | `jobctl list --json` names the file; the table is removed, `jobctl uninstall` drops the unit, and `runs/<job>/` is removed |

The tab refreshes every two seconds while it is open and when the workspace's files change. The tab-strip
badge runs its own small timer, because the host redraws a badge only when it redraws the strip and a job
finishes without that. The badge is a hint, never a claim: an unreadable overview hides it.

The host draws every badge as a teal pill, which suits a count rather than a status light. `jobs-badge.css`
removes that pill for the Jobs badge only, through `.tab-badge:has(jobs-activity)`, so the marker is a plain dot
beside the label. If a later host renames the class the rule stops applying and the pill returns; nothing else
depends on it.

Status, card and row colours use the PI WEB theme tokens, not hard-coded colours: `--pi-surface` for the job
background (a little lighter than the page's `--pi-bg`), `--pi-success` and `--pi-danger` for the check and
cross, `--pi-accent` for a running spinner and `--pi-muted` for a never-run dash. The tab follows the selected
light, dark or paper theme.

The open log is remembered per workspace in session storage. After a page reload it reopens and scrolls to the
bottom. A refresh keeps your scroll position unless you were already at the bottom.

The log keeps the program's colours. `jobctl` writes the job's output unchanged, so a program that thinks it is
on a terminal leaves SGR escape sequences in `output.log`; the panel reads them into styled runs instead of
showing them literally. The colours come from the PI WEB theme tokens, so they follow the selected theme: red is
`--pi-danger`, green `--pi-success`, yellow `--pi-warning`, blue `--pi-thinking`, cyan `--pi-tool`, magenta
`--pi-purple` and grey `--pi-dim`. Bold, dim, italic, underline and reverse video are drawn too, and a
256-colour or 24-bit sequence uses the colour it names. Cursor movement, window titles and other non-colour
sequences carry no meaning here and are dropped, and a progress bar's carriage returns become line breaks.

**Activate** runs `jobctl install NAME` with every config file and the configured state directory.
**Deactivate** runs `jobctl uninstall NAME`. Both operations use jobctl's ownership checks and show its diagnostic
if the scheduler refuses the change. A job disabled in `jobs.toml` cannot be activated, but an existing scheduler
entry can still be deactivated.

**Run** runs `jobctl run NAME --trigger manual`. A busy lock, an invalid config or an unknown job is shown in the
tab; jobctl's own run receipt and log are the record.

**Stop** runs `jobctl stop NAME`. jobctl sends `SIGTERM` to the runner, which forwards it to the job's process
group, waits `kill_grace`, records the run as `interrupted` and exits 143. The tab returns as soon as the stop is
requested and the next refresh shows the final status. A job that is not running, or whose recorded runner is
gone, is reported instead of being signaled.

Disabled jobs can still be run manually, as in jobctl.

## Limits

- Schedule state is **Unknown** if the plugin cannot query the systemd user manager or the launchd user domain.
  The plugin does not infer activation from the schedule text or from jobctl's next-run estimate.
- `jobctl` scheduler names and state are machine-wide and keyed by job name. Use unique names across workspaces,
  because an active scheduler entry with the same name is the entry that **Deactivate** removes.
- The receipt is the source of "running". A runner killed with `SIGKILL` can leave a stale `running` receipt;
  **Stop** refuses when the recorded runner is gone or its pid was reused (it compares the process start time).
- **Stop** needs a jobctl version with the `stop` command and a run that wrote its process record. Runs started
  by an older build cannot be stopped this way.
- **Delete** edits the config file that holds the job. When that is the tracked `jobs.toml`, the change appears
  as a diff in git; when it is `jobs.local.toml`, nothing else changes.
- **Delete** removes `stateDir/runs/<job>/`, so the job's log and receipts are gone. Lock files are left alone.

## Development

The source is TypeScript in `src/`. `src/browser/` compiles to `browser/` and `src/server/` compiles to
`server/`, each with its own `tsconfig`, so the browser entry cannot reach Node globals and the server entry
cannot reach the DOM.

```bash
npm install
npm run build   # compile src/ into browser/ and server/
npm run check   # type-check both runtimes without emitting
npm test        # build, then run the node:test suite against the compiled output
```

The tests use `node:test` and fake `jobctl` and scheduler binaries. They cover schedule state and activation,
the server's overview, run, stop and log requests, the missing binary and old-version paths, response validation,
and the view helpers. No third-party runtime dependency is needed.

`test/panel.html` is a preview with sample data. It mirrors the host's button and badge rules, so a styling bug
shows up there too. Serve the repository and open it in a browser:

```bash
python3 -m http.server 8765
# http://127.0.0.1:8765/test/panel.html
```

The compiled output is committed because the host serves those files by path. Run `npm run build` after editing
`src/` and commit `browser/` and `server/` with the change. `prepack` rebuilds them, so `npm pack` and
`npm publish` always ship what `src/` produced. The browser entry is `browser/pi-web-plugin.js`; the server
entry is `server/plugin.js`. The package is limited to those two directories, the README and the license.

Publishing runs from `.github/workflows/publish.yml` when a GitHub release is published. The release tag must
match `package.json`, the committed build must match `src/`, and npm receives the packed tarball through
trusted publishing or the repository's `NPM_TOKEN` secret.

## License

[MIT](LICENSE).
