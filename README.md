# Port Master

English | [简体中文](README.zh-CN.md)

Port Master is a macOS bundle for DeepSeek Harness (DSH) for seeing and safely managing local development services. Its **Recently closed** list keeps every service you stopped: saved start methods can be restarted with one click and the observed address is a link; services whose start method cannot be saved stay listed with Restart disabled and a hover explanation.

> **Current status:** Installed and enabled in the current desktop profile with user authorization (`dsh-port-master` 0.1.1 on DSH `0.4.0-rc.1`, active); the read-only tools `port_master_scan` and `port_master_check_port` are registered. Automated tests pass 328/328 under Node 20 and DSH's bundled Electron Node 24. Real macOS end-to-end smoke passed for recipe-based restart, port-change fallback, and a verified stop whose ambiguous command keeps a display-only Recently closed row (Restart disabled, reason persisted, no command stored). Earlier **main flows have been verified live in the real DSH desktop**: plugin list/details and icon, sidebar entry, Chinese/English, light/dark, stop confirmation, restart and port-change explanations, multi-port confirmation, forget start method, focus restoration, and test-data cleanup were checked on screen (evidence: [docs/verification.md](docs/verification.md)). The newer plain-language copy, disabled-button hover/focus tooltip, and clickable restart-result link are covered by automated contracts and the real end-to-end flow; a fresh desktop screenshot pass for those visual details was not possible while the session was locked. macOS only (V1); Windows/Linux are not implemented.

## Overview

Port Master is a macOS bundle for DeepSeek Harness (DSH). Its page in the DSH sidebar lists local development websites and services running on this Mac: the project, address, any other ports in use, approximate memory, and uptime. You decide what to do. Port Master never ends a service you started another way without your confirmation, and never stops unrelated services. It only cleans up services it started itself when the plugin is disabled or DSH exits normally, and never starts anything unless you ask.

## Install and use

The package is published on npm as `dsh-port-master`: run `dsh plugin --profile <profile> add dsh-port-master`. From a source checkout, install from the local directory with DSH's plugin manager (Plugins → add plugin → install from local directory), or use a packed/unpacked copy of the repository. Requirements: DSH `^0.3.0-rc.4 || ^0.4.0-rc.1` and macOS; there are no runtime dependencies, install scripts, or build steps. `package.json` `files` ships the Host entry, `src/`, `client.js`, `cordis.patch.yml`, `locale/*.json`, `icon.svg`, this README, its [`README.zh-CN.md`](README.zh-CN.md) Chinese translation, and `LICENSE`.

- The **Port Master** entry in the sidebar opens "Local services". The page reads a snapshot on mount, then refreshes every three seconds while the tab is visible, with Refresh at the top right.
- Each service card shows the project name, address, other ports it uses, approximate memory, uptime, where it was started, and (under Details) the working directory and start command with likely secrets redacted. One service is one launch root and its child processes; two separate servers in one project are two cards.
- **Stop service** opens an in-page confirmation listing every address that will be stopped. Cancel has initial focus; Tab stays inside the dialog; Escape and the overlay close it only when idle. If the service is still running after a short wait, a second explicit confirmation offers **Force stop** (SIGKILL). If no start method could be saved, the service still appears in Recently closed with **Restart** disabled and an explanation; stopping itself still succeeds.
- **Recently closed** lists services you stopped. When a usable start method was saved, **Restart** uses it, reports the address it actually observes, and explains when the original port was unavailable and the service came up somewhere else. The actual address in the success notice is a clickable link (the new running card's address is clickable too); Port Master never opens a browser automatically and never treats a page failing to load as a failed restart. If saving the updated method/port fails, both the actual address and the save warning stay visible. When no usable start method could be saved (for example an ambiguous command or one that may contain secrets), the entry is still kept with **Restart** disabled; hovering the button or focusing it with the keyboard shows a tooltip explaining why. **Forget start method** is offered only when a start method exists; it deletes that saved method and removes the row from Recently closed.
- A **Starting** section covers services that were restarted but have no detected port yet. It shows elapsed time and a log you can view. A startup timeout or failure is shown as such, never as success.
- Loading and refresh failures have readable messages and retry; there is no claim that an empty list means the machine is clean.

## Safety and limits

- Port Master scans only the current user's local TCP listeners, using macOS `lsof`/`ps`. It does not use the network or `sudo` and does not write into your project folders. Protected ports, processes, folders, DSH itself, low ports, other users' processes, databases, proxies, and system services are excluded or protected.
- A stop acts only on the confirmed service tree (its launch root and controlled descendants). Every change is re-validated with a fresh scan: an outdated target is rejected as stale and must be confirmed again. Stop sends SIGTERM first and waits a short time; only a second explicit confirmation sends SIGKILL to the same target. Success is reported only after a fresh scan shows the target gone and its old ports are no longer held by that service.
- Services started another way (for example in a terminal) are only stopped when you confirm. Only services Port Master itself started in the current DSH run are ended when the plugin is disabled/reloaded or DSH exits normally. There is no cleanup guarantee after a DSH crash; those processes reappear as external services on the next scan.
- A saved start method holds only what is needed to restart: the launch root's working directory, project name, executable and argument array, original port, framework, and timestamps. It never stores environment variables, logs, or full output. If arguments look like secrets, no start method is saved: you can still stop the service, and Recently closed keeps a display-only row without its command; Restart is disabled and a tooltip explains why.
- Restarting does not restore the original terminal environment; a service that depends on it may fail, and the failure log is shown instead of a false success. If the framework does not accept a port argument, changing ports may fail rather than guessing. Port Master does not stop another program that holds the original port.
- macOS only. Remote hosts, Docker containers, databases, proxies, and system services are not managed. There is no arbitrary command box and no timer-based automatic cleanup. Memory is an approximate snapshot RSS. Logs stay in memory only (about 16 KiB per service), are never written to disk, and are not sent over the network.
- Model tools are read-only: `port_master_scan` returns a small service list without commands, working directories, PIDs, or logs, and `port_master_check_port({ port })` checks whether a port is in use before you start a server. No model tool can stop, start, restart, or forget anything. V1 does not block Bash commands and cannot force a model to call these tools; only your confirmed click changes a service's state.

## Configuration

Override the `config` on the `port-master` row in your profile; the defaults are in `src/config.js` and `cordis.patch.yml` sets `config: {}`. Invalid numbers fall back to defaults; out-of-range integers are clamped. Configuration warnings go to the Host log only.

| Field | Default | Range and meaning |
| --- | ---: | --- |
| `stopGraceMs` | `4000` | `100`–`30000`. How long to wait for exit after SIGTERM (ms). |
| `startTimeoutMs` | `20000` | `1000`–`120000`. How long to wait for an observed port after Restart (ms). A live process past the timeout stays under Starting. |
| `recentLimit` | `8` | `1`–`50`. Maximum entries kept in Recently closed, including restartable entries and display-only entries that cannot be restarted. |
| `portSearchSpan` | `20` | `0`–`100`. How far to look for a nearby free port when the original is taken; `0` disables the search. |
| `protectedPorts` | `[]` | Up to 256 port numbers (1–65535). Listeners on these ports are protected and these ports are not chosen for restart. |
| `protectedProcesses` | `[]` | Up to 256 process names (≤256 chars) or positive safe-integer PIDs. Matching processes are never listed for stopping. |
| `protectedCwds` | `[]` | Up to 256 absolute directory paths, normalized and deduplicated. Services under them are protected. |

## Data and privacy

Recently closed history lives at `storages/port-master/recipes.json` under the DSH home (`$DSH_HOME` or `~/.dsh`; the profile home when the Host provides one). Writes are atomic. Restartable entries contain only the fields needed to restart; display-only closed entries contain only project name, old address, port, reason, and closed time. Neither kind contains environment variables, logs, full command output, or scan data. Scan data (PID, argv, working directory) stays in the local Host and the signed-in page; model tools receive only a whitelisted projection. Disabling or uninstalling the plugin does not delete the file; use Forget start method for restartable entries, or delete the file by hand once you are sure.

## Verification and removal

Automated checks: `node --check client.js` and `npm test`. `tests/client-static.test.js` is a file-level contract check (manifest, tokens, static copy and structure, tooltip/link hooks, icon, metadata, README); it does not render the page or prove installed-DSH appearance, focus, or interaction. Installed-appearance, focus and interaction checks are tracked separately from these automated checks; see the status note above.

To disable or uninstall, use DSH's plugin manager. Normal disable/unload ends only services Port Master started in the current DSH run and keeps saved start methods and closed-history entries. After reinstalling, Recently closed reads them again and revalidates saved methods (project folder, program, port availability); unavailable entries stay listed with Restart disabled and a hover explanation.
