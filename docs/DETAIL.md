# West worktree

Give each task in a west workspace its own directory, so several DSH sessions can work in parallel without stepping on each other's workspace.

## How to use

1. In the sidebar, open the "More" menu of a west workspace (or right-click the workspace) and choose "New west worktree".
2. Enter a task name (e.g. `my-task`) and branch prefix (defaults to the value last saved with "Set as default", otherwise the plugin config `branchPrefix`, initially `wt`; you can change it for this creation, and "Set as default" next to the input saves it as the default for next time), choose the base (current HEAD / revision pinned by west.yml), then click "Create and open session".
3. The plugin creates one git worktree per repository under `<source dir name>-wt\<task name>\` next to the source workspace, each on the new branch `<branchPrefix>/<task name>` (default `wt/<task name>`).
4. The new directory is added to the sidebar as a workspace, and a new session opens automatically. All reads and writes in this session stay inside this directory.
5. Remove: in the worktree workspace's "More" menu (or right-click it) choose "Remove west worktree…". After confirmation, the plugin removes each repository's worktree, the task branches and the directory, and removes the workspace from the sidebar (session history stays under "Ungrouped"). If there are uncommitted changes or extra files at the root, the first attempt is refused and a "Force remove (discard uncommitted changes)" button appears. If a session is running in this worktree, the Host refuses the removal until you stop it. "Delete workspace" only removes the sidebar entry and leaves the directory untouched.
6. Manage: the "West worktrees" entry in the plugin list below "New session" in the sidebar opens the global management page in the main area. "Manage west worktrees…" in any west workspace's context menu focuses that source workspace and switches to the management page. The page groups worktrees by source workspace and shows each one's repository completeness, uncommitted changes, running session count and missing-directory status. It supports search, refresh, create, remove, copy path, open folder, and bulk cleanup of stale entries whose directories are gone. "Open" on a row prefers the worktree's most recent session, creating a new session only when none exists. The source workspace you chose is remembered and is not reset when you switch pages or refresh. "Panel position" on the management page places the sidebar entry at Top, Default or Bottom. Progress and notices during creation and removal appear in the dialog. When the sidebar is collapsed, the plugin entry shows only its icon.

## Auto-detection

- No path configuration is needed: the plugin walks up looking for `.west/config` to decide whether a workspace is a west workspace.
- Only west workspaces show "New west worktree" in the menu; non-west workspaces do not.
- Only worktree workspaces created by this plugin and present in the registry show "Remove west worktree…".
- When a workspace lists several directories, the primary one decides. Creating from an existing worktree directory also works; the registry is always kept on the source workspace, and root mirroring and hooks are based on the source workspace too.
- By default the plugin tries `python`, `python3`, `py` in that order. If none works, or you want a specific interpreter, set `python` in the plugin row's `config`. The default branch prefix can be saved with "Set as default" in the create dialog (you can also set `branchPrefix` in the plugin row's `config`, default `wt`; the value saved from the dialog takes precedence). On the command line it is `--branch-prefix`, and prefixes must follow git branch naming rules. Existing worktrees keep the branch recorded in the registry.
- Task name rules: starts with a letter or digit, and may contain only letters, digits, `.`, `_`, `-`, up to 64 characters. It must not contain `..`, end with `.` or `.lock`, or be a Windows reserved device name (`CON`, `NUL`, `COM1`, etc.). Invalid names are rejected before creation.

## Workspace root sync (generic)

Two things happen automatically after creation, for any west workspace, with no tool-specific knowledge required:

- **Mirror root-level non-project entries**: ordinary files and directories at the source workspace root (such as `AGENTS.md`, `.mcp.json`, `.env`) are copied. Junctions and symlinks are re-pointed to the matching path inside the new worktree; links pointing outside the workspace are left unchanged. The plugin skips the west projects themselves, `.west`, `.scratch`, `.dsh-plugins`, `build`, `build-*`, `node_modules`, `.venv` and similar caches, as well as git repositories not listed in the manifest. `.west/mirror-exclude` at the source workspace root can list glob exclusions line by line (`#` starts a comment). If mirrored entries look like credentials (`.env`, `*.pem`, `*.key`, names containing `secret`/`token`), the result and the dialog show a warning.
- **Run workspace hooks**: if the source workspace has `.west/hooks/post-create*` (`.cmd`, `.bat`, `.ps1`, `.py` and `.sh` are supported), they run in order at the new worktree root after mirroring. The working directory is the new worktree, and the environment variables are `WEST_WT_SOURCE`, `WEST_WT_TARGET`, `WEST_WT_SLUG`, `WEST_WT_BRANCH` and `WEST_WT_BASE`. The first failing hook produces a warning and stops the remaining hooks, but the created worktree is not deleted.
- **Reuse same-name branches**: if a directory was deleted manually, or branches were unmerged and kept by a previous removal, creating again with the same task name does not fail. Stale worktree records are cleaned up first, then the existing task branches in each repository are attached to the new directory (commits are kept). It refuses only when a branch is checked out in another live worktree.
- **Creation notices**: mirror and hook warnings, skipped non-git projects, reused same-name branches and manifest fallbacks all appear as notices in the create dialog; the command line's `--json` output includes `warnings` and similar fields instead of silently dropping them.

Mirroring copies files: absolute paths inside them (for example a data directory in a config file) still point to the source workspace unless a post-create hook regenerates them.

To skip sync, use `--no-mirror` / `--no-hooks` (command line only).

## Behavior

- No cloning and no network access: worktrees share the source repositories' object stores and only write worktree files.
- A new directory contains `.west/config` and `.west/wt-source.json` and is a complete west workspace, so `west build` / `west flash` work directly inside it.
- With the `manifest` base, if a repository's pinned revision cannot be resolved locally, it falls back to that repository's current HEAD and lists the fallback in `warnings` / `manifestFallbacks` instead of falling back silently.
- Each workspace has its own `build/`; only the git object stores are shared.
- Registry operations are mutually excluded through `.west/west-wt.lock`. The lock records the holder's PID, is taken over immediately when the holder process has exited, and is never removed from a live process just because it is old.
- Cleanup: run `west-wt remove <task name>` (or let the assistant call the `west_worktree` tool with `remove`). Uncommitted changes cause a refusal unless you pass `--force`. A non-force removal first checks for uncommitted changes and extra root files, and only then deletes the worktrees, branches and directory; when refused, those contents and the registry stay unchanged. Before deleting, it also verifies that `.west/wt-source.json` in the target directory still points to the source workspace, so a stale registry path cannot delete somewhere else. In `--json`, refusals that `--force` can resolve include `"forceable":true`. When removing through the DSH UI or the assistant tool, it also checks for sessions with a running turn in the worktree and refuses, telling you to stop them first. Without `--force`, merged branches are deleted automatically while unmerged branches are kept and listed; with `--force`, unmerged branches are discarded too. UI removal goes through the non-force flow first as well and lists the kept branches in the dialog. Removal also removes root entries generated by mirroring/hooks, but other files under the root still block removal; removal does not follow junctions or symlinks.
- The command-line `status` summarizes repository completeness, uncommitted-changed repositories and missing directories for each worktree. The management panel reads the same status through the Host's overview API and counts running sessions on demand.
- The `west_worktree` assistant tool detects the west workspace from the current session directory and does not depend on the sidebar.

## Limitations

- The first creation checks out every repository's worktree; more repositories and bigger projects mean more time and more disk usage, close to the size of the full worktrees.
- Worktrees are created by default under `<source dir name>-wt` next to the source workspace. If the source disk is short on space, the command line can point `--root` elsewhere (not available in the UI).
- Modules are fully isolated with no junction sharing; only root config links use junctions into this worktree.
- Worktrees isolate the filesystem only, not hardware or other shared resources. Concurrent tasks should not use the same peripheral at the same time.
