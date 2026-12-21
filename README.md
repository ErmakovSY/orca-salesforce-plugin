# Salesforce for Orca

![The Salesforce panel](images/cover.png)

A sidebar panel for deploying Salesforce DX source from [Orca](https://github.com/stablyai/orca):
check folders or files in a tree and deploy them to your default org, the way VS Code's
"Deploy This Source to Org" works, without having to know which files a folder holds.

- **Orgs**: every org the Salesforce CLI is logged in to, with its type and status (connected,
  expired scratch org, refresh token error). Pick the deploy target with the radio button (it
  becomes the project's default org, `target-org`), open an org in the browser with ↗, and
  forget any org with 🗑 (logs out and removes the saved login).
- **Authorize**: log in to a new org (production, sandbox or a custom My Domain URL) with OAuth in
  your browser, optionally as the new default.
- **Folder tree with checkboxes**: the project's package directories (`force-app`, …), loaded
  folder by folder. A checked folder is deployed as one `--source-dir`, whatever it contains;
  uncheck a file inside it to leave just that file out.
- **Changed**: only the files with uncommitted Git changes (modified, added, untracked), to
  deploy just what you are working on. Deleted files are shown but cannot be deployed.
- **Deploy target**: the target org is highlighted in the list (TARGET badge) and shown in a
  card above the buttons, colored by org type (red for production and Dev Hub, amber for
  sandboxes, green for scratch orgs). The Deploy button names it too. Production deploys ask
  for confirmation.
- **Deploy** the checked items to the target org; errors show with component, file and line
  (double-click a file in the tree or click an error to open it in Orca).
- **Delete from org** removes the checked components from the default org with a destructive
  changes manifest. Local files stay.

Orca does not let plugins add items to the file explorer's context menu yet, which is why this
is a panel.

## How the target org is enforced

The panel sends the target's username and org id with every deploy or delete. Right before
running the command, the worker reads the CLI's org list and the project's `target-org` again
and refuses, without running anything, unless:

- the username is still authorized and still belongs to that org id;
- the project's default org resolves (by alias or username) to exactly that org, so a change
  made from a terminal or another editor since the panel loaded is caught;
- the org is not an expired scratch org and has no login error.

The command then gets `--target-org <username>`, never an alias, and `SF_TARGET_ORG` and the
other org-choosing environment variables are removed from its environment. The result card
shows the username and org id the command ran against.

## Requirements

- Orca 1.4.248 or later, with plugins turned on.
- [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli) (`sf`). The plugin finds
  `sf` on `PATH` and in the usual install folders; if it does not, set its full path in
  Settings → Plugins → Salesforce → *Salesforce CLI path*.
- Git, for the Changed view.
- The workspace (or one of its direct subfolders) holds `sfdx-project.json`.

## Install

From a folder (development):

1. Orca → Settings → Plugins → **Turn on plugins** (if not on yet).
2. **Development folders…** → add this folder. It loads as `local.salesforce-deploy`.
3. Review and enable it. Orca asks to approve the worker, which runs `sf` and `git` on your
   machine.
4. Open the **Salesforce** panel (cloud icon) in the right sidebar.

From Git: install it with `orca plugin install <owner>/orca-salesforce-plugin`, or from the
Plugins page with this repository's Git URL.

## How it maps to the CLI

| Panel action | Command (run in the project folder) |
| --- | --- |
| Org list | `sf org list auth`, `sf config get target-org`, then `sf org list --all` for status |
| Target (radio) | `sf config set target-org=<alias>` (project config, shared with your terminal) |
| 🗑 Forget | `sf org logout --target-org <username> --no-prompt` |
| ↗ Open | `sf org open --target-org <username>` |
| Authorize | `sf org login web --instance-url <url> [--alias <alias>]` |
| Deploy | checks above, then `sf project deploy start --target-org <org> --source-dir <path>…` |
| Delete from org | `sf project generate manifest --type post --source-dir <path>…`, then `sf project deploy start --manifest <empty package.xml> --post-destructive-changes <manifest>` |

Only one command that changes something runs at a time; the panel shows its progress and lets
you cancel it. A desktop notification tells you when it finishes.

## Limits

- Only workspaces on this machine (not SSH or WSL hosts).
- On Linux the browser for OAuth login may not open, because Orca does not pass display
  variables to plugin workers. Log in from a terminal with `sf org login web` there.
- On Windows a single command line is limited to about 8000 characters; check whole folders
  instead of hundreds of single files.

## Development

```sh
npm test   # selection model, Git status and worker requests against a fake sf
```

Structure:

- `orca-plugin.json`: the manifest (one panel, one setting).
- `worker/`: Node worker. `sf.mjs` runs the CLI and shapes its JSON, `project.mjs` reads the
  project, folders and Git changes, `main.mjs` answers the panel's requests and runs jobs.
- `panel/`: the panel frame (plain HTML, CSS and ES modules, no build step). `selection.js` is
  the checkbox model, `app.js` draws the panel.
