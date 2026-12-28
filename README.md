# dsh-west-worktree

A local DSH bundle + standalone CLI that gives every task its own west workspace using one git worktree per project. No configuration needed: the source workspace is detected from `.west/config`, and new worktrees go to `<source>-wt/<slug>` next to it.

## Layout

- `cli/west_wt.py` — standalone Python CLI (`info` / `create` / `list` / `remove`), no third-party dependencies.
- `index.js` — DSH Host plugin: `west_worktree` tool, `/west-worktree/api` endpoint, west-workspace detection.
- `client.js` — DSH client plugin: adds "New west worktree" to the "more" menu of each west workspace (hidden for non-west workspaces), adds "Remove west worktree…" to the menu of each tracked worktree workspace, and hosts both dialogs.
- `cordis.patch.yml` — inserts the plugin row; no config keys.

## CLI

```powershell
python cli\west_wt.py info                        # detected west workspace and worktree root
python cli\west_wt.py list
python cli\west_wt.py create my-task               # -> <source>-wt\my-task
python cli\west_wt.py create my-task --root F:\wt # optional override
python cli\west_wt.py create my-task --base manifest
python cli\west_wt.py create my-task --no-mirror --no-hooks
python cli\west_wt.py remove my-task               # refuses dirty worktrees
python cli\west_wt.py remove my-task --force
```

`--json` makes every command print one JSON object (failures print `{"ok":false,"error":...}` and exit 1).

Needs Python 3.8+, `git`, and `west` (on PATH or importable by the same Python). The DSH Host runs `python` and falls back to `python3` / `py`; set the plugin row's `python` config option to override the interpreter.

## Install in DSH

Plugins > Add plugin > pick this directory (or `plugin_manager install_bundle` with this absolute path), then enable the bundle in the desktop profile. Changes affect every session in that profile.

Published on npm as [`dsh-west-worktree`](https://www.npmjs.com/package/dsh-west-worktree): install it with `plugin_manager install_bundle` using target `dsh-west-worktree` (or `npm install dsh-west-worktree` in your DSH profile).

## Tests

```powershell
python -m unittest discover -s tests -v
```

Covers slug validation, workspace-root mirroring (files, ignored entries, junction re-rooting, exclusions, credential warnings), symlink-safe removal, real-git create/remove flows, stale-lock takeover, marker checks and forceable JSON refusals. `npm run check` runs JS syntax checks plus Host plugin tests for active-session reporting and removal refusal.

## Release

- `CI` runs tests and `npm pack --dry-run` on every push to `main` and on pull requests.
- `release` publishes to npm through Trusted Publishing (GitHub OIDC) when a `v*` tag is pushed. The tag must equal the `package.json` version; an already-published version is skipped.
- One-time setup on npmjs.com: package **dsh-west-worktree** → Settings → Trusted publishing → GitHub Actions: user `anwesc`, repository `dsh-west-worktree`, workflow `release.yml`, and allow `npm publish`.
- To release: bump `package.json` version, commit, `git tag vX.Y.Z`, `git push origin main --tags`.

## Notes

- Worktrees share the source repositories' object stores; nothing is cloned or fetched.
- When `wt/<slug>` already exists in some repositories but is not checked out by a live worktree (a previous worktree was deleted by hand or its unmerged branches were kept), `create` prunes stale records and re-attaches those branches instead of failing; only a branch checked out in a live worktree is a conflict. The output reports how many repositories were re-attached.
- `--base manifest` resolves each project's pinned revision locally; when it cannot be resolved, that project falls back to its current HEAD and is listed in `warnings` and `manifestFallbacks` instead of failing silently.
- Each worktree has its own `.west/config`, a branch `wt/<slug>` per repository, and its own build directory.
- `remove` refuses worktrees with uncommitted changes; without `--force` it deletes merged branches and keeps unmerged ones (listed in the output), with `--force` it drops them too. Non-force checks for uncommitted changes and stray files run before anything is deleted, so a refused removal leaves the worktrees, branches and registry unchanged. Before deleting, `remove` also verifies that the target still carries a `.west/wt-source.json` marker naming the source workspace; a `--json` refusal that `--force` can resolve includes `"forceable":true`. The DSH Host and tool also refuse removal while an agent turn is still running in that worktree.
- The registry lives in the source workspace at `.west/worktrees.json`. A directory created from another worktree is registered there too.
- Task names must start with a letter or digit, use only letters/digits/`.`/`_`/`-`, be at most 64 characters, and must not contain `..`, end with `.` or `.lock`, or be a Windows reserved device name (`CON`, `NUL`, `COM1`, ...).
- `.west/west-wt.lock` serializes registry operations. It stores the owner PID; a lock left by a dead process is taken over immediately, while a lock held by a live process is respected even if it is old.
- After creation the tool mirrors the source workspace's root-level non-project entries (files, dotfiles, agent entries; symlinks/junctions pointing inside the workspace are re-created against the new worktree), then runs `<source>/.west/hooks/post-create.*` (`.cmd`/`.bat`/`.ps1`/`.py`/`.sh`, cwd = new worktree, env `WEST_WT_SOURCE`, `WEST_WT_TARGET`, `WEST_WT_SLUG`, `WEST_WT_BRANCH`, `WEST_WT_BASE`). `--no-mirror` and `--no-hooks` skip these steps. Hook failures are warnings, never a rollback. When creating from a derived worktree, both mirroring and hooks use the original source workspace (`WEST_WT_SOURCE`). Root entry names matching patterns in `<source>/.west/mirror-exclude` (one glob per line, `#` comments) are skipped; mirrored names that look credential-like (`.env`, `*.pem`, `*.key`, `*secret*`, ...) produce a warning in the result and dialog.
- Mirrored files are copies: absolute paths inside them (for example an `.mcp.json` data directory) still name the source workspace unless a post-create hook regenerates them.
- Creation notices (mirror/hook failures, skipped non-git projects, reattached branches, manifest fallbacks) stay visible in the dialog after the workspace opens; the CLI returns the same information in `warnings` and the related structured fields with `--json`.
- `remove` treats `.west` and the mirrored root entries (and whatever a hook regenerated under those names) as its own scaffolding; any other file at the worktree root blocks a non-force removal. Removal never follows symlinks or junctions.
- The delete menu entry asks for confirmation, runs `remove` through the same API, then removes the worktree's DSH workspace from the sidebar (session history stays under "Ungrouped"). When the removal is refused with `"forceable":true` (uncommitted changes or stray files), the dialog offers a force-remove action; when a non-force removal keeps unmerged branches, the dialog lists them instead of closing silently.
- Hardware (serial ports, boards) is not isolated by worktrees.
