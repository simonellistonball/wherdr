# Homelab fork (v3-homelab)

[Documentation](README.md) · [Project](../README.md)

This branch is upstream wherdr v3.2.3 plus a few changes for one install: wherdr runs in a
Kubernetes workspace pod behind Traefik and Authentik forward auth, tasks are
[beads](https://github.com/steveyegge/beads) (`bd`, a shared Dolt hub), and
quartermaster dispatches them. Everything else is upstream and documented in the other pages.

## What differs from upstream

| Change | Where |
| --- | --- |
| Project management, coordinators, autopilot, automations and Alfred are **off and hidden**. | `nuxt.config.ts` (`runtimeConfig.public.projects`), `server/middleware/projects-off.ts`, `server/plugins/pm.ts`, `app/utils/projectsOn.ts`, `app/middleware/projects-off.global.ts`, `HomeView.vue`, `SettingsView.vue`, `CommandMenu.vue` |
| The **Beads** plugin: board, tree, dependency graph, task sheet, quartermaster actions, bead links in conversations. | `plugins/beads/` (prebuilt `index.js`), `shared/beads.ts`, `server/utils/beads.ts`, `server/api/beads/*`, `shared/coreRoutes/homelab.ts` |
| A Claude or Codex **tool call expands** to its command and output (an edit to its removed and added lines). | `server/api/chat/tool.get.ts`, `shared/toolDetail.ts`, `ToolCallDetail.vue`, `transcripts.ts`, `ChatView.vue` |
| A **sign-in proxy's redirect** reloads the page to sign in again (at most once a minute) instead of failing every call; a GET ends after 45 s and polls skip a tick while their last read is out. | `app/utils/requestGuards.ts`, `api()` in `useHerdr.ts`, `useQuotas.ts`, `useAppVersion.ts` |

### Project management off

With `runtimeConfig.public.projects` false (the default here), Home has no Board button and no
setup hint; Alfred's row, Tasks to review, the coordinators and the login banner stay mounted
(their reads gate Home's first load) but hidden; Settings has no Projects section; `/board`,
`/review` and `#/settings?section=projects` lead elsewhere. On the server, the project
management passes (`server/plugins/pm.ts`) never start, and every write under `/api/pm/` and
`/api/alfred/` is refused (`403`, `pm_off`), so nothing turns project management on or starts
Alfred or a coordinator. Reads still answer (`enabled: false`, Alfred not started).

`NUXT_PUBLIC_PROJECTS=true` in the server's environment turns all of it back on, as upstream.

## The Beads plugin

A **Beads** button in each header opens three views of the hub:

- **Board**: Needs you (`needs_me`, `blocked`), Working (`in_progress`, `hooked`), To do,
  Done (the latest 50 closed). Epics are left out (they are in the Tree).
- **Tree**: beads nested by their real parent (`parent` in `bd list --json`, bd's
  parent-child dependency), each parent folding, with `closed/total` sub-issue progress; closed
  children fold into one *N closed* row. Marks: the status, **Ready** (from
  `bd ready --limit 0`), **Blocked** (an open `blocks` dependency), **Needs you**, **Agent**.
- **Graph**: the `blocks` DAG of all open work, or of one epic (its open descendants) or one
  bead (what it waits for and what waits for it), in layers: layer 0 can start now, a bead's
  layer is one more than its highest open blocker's. Drawn by the plugin from the list (no
  `bd graph` call).

A card, row or node opens the bead's **sheet**: labels (× removes one, the field adds
comma-separated ones; a `repo:` label is kept), notes (*Add note* appends), comments, the
description, design, acceptance criteria and close reason, its parent, what it waits for and its
children, Close / Reopen, and:

- **Open agent**: the agent at work on it (below).
- **Dispatch…** (an open bead nobody works on): `quartermaster dispatch <id> [--agent K]`.
- **Resume…** (a started bead whose agent is gone): `quartermaster resume <id>`.
- **Resolve…** (a closed bead): `quartermaster resolve <id>`; when quartermaster refuses,
  **Force resolve…** asks again and passes `--force`.

Each quartermaster action is asked first; quartermaster's refusal is shown as it says it.

**The agent at work on a bead** is a herdr-core terminal, on any connected machine, whose labels
name it, looked for in this order: a bead label equal to the id (quartermaster's hc backend
sets `qm.bead`, `qm.branch` and `qm.worktree`); a branch label, or a worktree label's folder name,
that is the bead's branch (`<prefix><id with dots as dashes>[-<slug>]`, as quartermaster names
it); a terminal named after the bead (`hub-ab-7` for `hub-ab.7`); a terminal whose folder is
named like the bead's branch. Which label keys count is set by the environment (below).

**Bead ids in conversations** that the hub knows are underlined (solid when an agent works on
it, dotted otherwise) with the CSS Custom Highlight API, so the conversation's own markup is
never changed. A click opens that agent, else the bead's sheet. Ids in links, code blocks,
paths and branch names stay text; inline code counts only when it is the id alone.

### Install the plugin

The plugin ships prebuilt in this repository. `npm run build:beads-plugin` rebuilds
`plugins/beads/index.js` from `plugins/beads/src/index.ts`; commit both.

```sh
DATA_DIR=/path/to/data node plugins/beads/install.mjs
```

copies `manifest.json` and `index.js` to `$DATA_DIR/plugins/beads/` and sets
`"communityPlugins": "1"` in `$DATA_DIR/settings.json` (`{"v":1,"settings":{…}}`), keeping
the other settings, so **Community plugins** is on with no prompt. `--no-enable` only copies.
Run it from the image's entrypoint (or an init container) before wherdr starts, on every
start: a new image then brings its plugin. A data folder whose `settings.json` has no
`communityPlugins` yet and already holds the plugin turns the switch on by itself the first time
(upstream's rule); one that says `"0"` stays off until the script or Settings › Plugins changes it.

## Hub mode: one wherdr, many workspaces

One central wherdr (the hub) runs in its own pod with its own hc core, which has no agents;
each workspace is an hc machine of that core
(`hc machine add dev@workspace.ws-<name>.svc.cluster.local --name <name>`). bd runs on the hub
(the shared Dolt hub through `BEADS_DIR`); quartermaster runs on the workspaces.

- **Agents on every machine.** herdr-core's `terminal.list` answers for every connected
  machine, with `<machine>/tN` addresses, as the app's own inventory reads it; the plugin's
  links, bead mentions and *Open agent* use those terminals and open the pane the app shows
  each one in. Once more than one machine is connected, agent chips, graph nodes and *Open
  agent* name the machine (`Agent · basis`; the hub's own core is `hub`).
- **quartermaster on the bead's machine.** With `WHERDR_BEADS_MACHINES_FILE` set, Dispatch,
  Resume, Resolve and the `quartermaster version` probe run on one machine through herdr-core's
  `machine.exec` (as `hc exec --on <machine>` does), chosen in this order: (a) the machine of
  the bead's agent; (b) the machine the file gives for the bead's `repo:<name>` label; (c) the
  file's `default`. With none, the sheet shows no quartermaster button and says why, as it
  does when quartermaster does not answer there. The confirmation names the machine
  (*Dispatch hub-ab.7 through quartermaster on basis?*). Without the variable, quartermaster
  runs on wherdr's own machine, as before.
- On the workspace, the command runs as `sh -c` with `~/.profile` and
  `~/.config/wherdr/beads.env` read and `~/.local/bin`, `~/bin`, `~/go/bin`, `/usr/local/bin`
  put first on `PATH` (a non-interactive SSH shell reads none of them), from the home folder,
  with a 300 s limit.

The machines file, written by the hub from each machine's `~/.config/quartermaster/config.toml`
`repos`, is read again whenever its modification time changes:

```json
{ "repos": { "steak": "basis", "radar": "radar" }, "default": "basis" }
```

`repos` maps a repo name (the bead's `repo:` label) to an hc machine name; `default` is a
machine name or `null`. Entries that are not plain names are ignored. A file that cannot be read
or parsed shows its error on the board and routes nowhere (never to the hub).

## Environment

The deployment sets:

| Variable | Value here |
| --- | --- |
| `HC_SOCKET` | The hc session's socket (required). |
| `DATA_DIR` | wherdr's data folder (passkeys, push keys, `settings.json`, `plugins/`). |
| `PORT`, `HOST` | `127.0.0.1` and the port the socat relay forwards to. |
| `APP_URL` | The public `https://` address (allowed host, Web Push). |
| `WHERDR_TRUSTED_NETWORKS` | The pod network Traefik connects from: every address in `X-Forwarded-For` must be trusted (still honoured in v3). |
| `WHERDR_UPDATE_CHECK` | `off`. |
| `WHERDR_SKILL` | `off` (used by `bin/wherdr` only; harmless with `node .output/server/index.mjs`). |
| `BEADS_DIR`, `BEADS_DOLT_*`, `BEADS_ACTOR` | bd's hub settings; also read from `~/.config/wherdr/beads.env` (`BEADS_*` lines). |
| `WHERDR_BD` | bd's command (default `bd` on `PATH`). |
| `WHERDR_QUARTERMASTER` | quartermaster's command (default `quartermaster`; in hub mode looked up on the workspace's `PATH`), or `off`. Its actions show only while `quartermaster version` answers on the machine they would run on. |
| `WHERDR_BEADS_MACHINES_FILE` | Hub mode: the machines file above. Unset: quartermaster runs here. |
| `WHERDR_BEADS_BEAD_LABELS` | Label keys naming a terminal's bead (default `qm.bead,bead,quartermaster.bead`). |
| `WHERDR_BEADS_BRANCH_LABELS` | Label keys naming its branch (default `qm.branch,branch,quartermaster.branch`). |
| `WHERDR_BEADS_WORKTREE_LABELS` | Label keys naming its worktree folder (default `qm.worktree,worktree,quartermaster.worktree`). |
| `NUXT_PUBLIC_PROJECTS` | Unset (project management off); `true` brings it back. |

`WHERDR_PM_DIR` is upstream's project-management folder (`~/.wherdr/pm`); it does not matter
while project management is off.
