#!/usr/bin/env python3
"""west-wt: fast multi-repository worktrees for a west workspace.

A west workspace is a manifest repository plus many independent git repositories.
This tool checks out one git worktree per project from the local object stores
(no clone, no network) into a new workspace directory, gives each project the
branch ``wt/<slug>``, restores the workspace ``.west`` configuration and keeps a
registry in the source workspace (``.west/worktrees.json``).

Commands: create / list / remove.  All commands accept ``--json``.
"""
from __future__ import annotations

import argparse
import configparser
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
REGISTRY_NAME = "worktrees.json"
LOCK_NAME = "west-wt.lock"
SOURCE_NAME = "wt-source.json"
LOCK_STALE_SECONDS = 30 * 60
# Workspace-root entries never mirrored into a new worktree. Projects (their own
# worktrees are created) are excluded separately; `.scratch` is temp per the
# workspace rules; `.dsh-plugins` is this plugin's own source directory.
IGNORED_ROOT_NAMES = {
    ".west", ".git", ".scratch", ".dsh-plugins", "node_modules", ".venv", "venv",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", "build",
}
IGNORED_ANY_NAMES = {
    ".git", ".scratch", "node_modules", ".venv", "venv", "__pycache__",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache",
}


class WtError(Exception):
    """A user-facing failure; the message is shown verbatim."""


def _run(cmd: list[str], cwd: Path | None = None, timeout: float | None = None) -> str:
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise WtError(f"{' '.join(cmd[:3])} failed ({proc.returncode}): {detail[-600:]}")
    return proc.stdout


def git(cwd: Path, *args: str) -> str:
    return _run(["git", "-c", "core.quotepath=false", "-C", str(cwd), *args]).strip()


def find_workspace(start: Path) -> Path:
    """Walk up from start to the nearest directory holding .west/config."""
    p = start.resolve()
    if p.is_file():
        p = p.parent
    for cand in (p, *p.parents):
        cfg = cand / ".west" / "config"
        if cfg.is_file():
            return cand
    raise WtError(f"not inside a west workspace (no .west/config above {start})")


def read_west_config(root: Path) -> configparser.ConfigParser:
    cp = configparser.ConfigParser()
    cp.optionxform = str  # keep option case
    cp.read(root / ".west" / "config", encoding="utf-8")
    return cp


def registry_root(ws: Path) -> Path:
    """The workspace that owns the registry (the source, not a derived worktree)."""
    marker = ws / ".west" / SOURCE_NAME
    if marker.is_file():
        try:
            data = json.loads(marker.read_text(encoding="utf-8"))
            src = Path(data["workspace"])
            if (src / ".west" / "config").is_file():
                return src.resolve()
        except (OSError, ValueError, KeyError):
            pass
    return ws.resolve()


def registry_path(owner: Path) -> Path:
    return owner / ".west" / REGISTRY_NAME


def load_registry(owner: Path) -> dict:
    path = registry_path(owner)
    if not path.is_file():
        return {"version": 1, "worktrees": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("worktrees"), dict):
            raise ValueError("bad shape")
        return data
    except (OSError, ValueError) as exc:
        raise WtError(f"registry {path} is unreadable: {exc}") from exc


def save_registry(owner: Path, data: dict) -> None:
    path = registry_path(owner)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


class RegistryLock:
    def __init__(self, owner: Path):
        self.path = owner / ".west" / LOCK_NAME
        self.owner = owner
        self.fd: int | None = None

    def __enter__(self) -> "RegistryLock":
        self.owner.joinpath(".west").mkdir(parents=True, exist_ok=True)
        try:
            if self.path.exists() and time.time() - self.path.stat().st_mtime > LOCK_STALE_SECONDS:
                self.path.unlink(missing_ok=True)
            self.fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(self.fd, f"{os.getpid()}\n".encode())
        except FileExistsError as exc:
            raise WtError(
                f"another west-wt operation is running (lock {self.path}); "
                "wait for it to finish, then retry"
            ) from exc
        return self

    def __exit__(self, *exc) -> None:
        if self.fd is not None:
            os.close(self.fd)
        self.path.unlink(missing_ok=True)


def west_bin() -> list[str]:
    exe = shutil.which("west")
    if exe:
        return [exe]
    return [sys.executable, "-m", "west"]


def list_projects(ws: Path) -> list[tuple[str, str]]:
    """Return [(name, relative posix path)] for every manifest project incl. manifest repo."""
    out = _run([*west_bin(), "list", "-f", "{name}\t{path}"], cwd=ws)
    projects: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        name, _, path = line.partition("\t")
        path = path.replace("\\", "/").strip("/")
        if name and path and path not in seen:
            seen.add(path)
            projects.append((name.strip(), path))
    if not projects:
        raise WtError("west list returned no projects; is this a valid west workspace?")
    return projects


def ensure_slug(slug: str) -> str:
    slug = (slug or "").strip()
    if not SLUG_RE.match(slug):
        raise WtError(
            "slug must be 1-64 characters of letters, digits, '.', '_' or '-' and start with a letter or digit"
        )
    return slug


def default_root(owner: Path) -> Path:
    return owner.parent / f"{owner.name}-wt"


def cmd_info(args) -> dict:
    ws = find_workspace(Path(args.workspace or os.getcwd()))
    owner = registry_root(ws)
    return {
        "ok": True,
        "action": "info",
        "requested": str(ws),
        "workspace": str(owner),
        "root": str(default_root(owner)),
    }


def cmd_create(args) -> dict:
    ws = find_workspace(Path(args.workspace or os.getcwd()))
    owner = registry_root(ws)
    slug = ensure_slug(args.slug)
    root = Path(args.root).expanduser().resolve() if args.root else default_root(owner)
    target = root / slug
    base_mode = args.base
    started = time.time()

    with RegistryLock(owner):
        reg = load_registry(owner)
        if slug in reg["worktrees"]:
            raise WtError(f"worktree '{slug}' already exists at {reg['worktrees'][slug].get('path')}")
        if target.exists():
            raise WtError(f"target directory already exists: {target}")

        projects = list_projects(ws)
        branch = f"wt/{slug}"
        plan: list[dict] = []
        missing: list[str] = []
        for name, rel in projects:
            src = ws / rel
            if not (src / ".git").exists():
                missing.append(rel)
                continue
            head = git(src, "rev-parse", "--verify", "HEAD^{commit}")
            sha = head
            if base_mode == "manifest":
                # west's manifest revision may be a sha or a branch; resolve locally if possible.
                sha = _manifest_sha(ws, name, rel) or head
            plan.append({"name": name, "path": rel, "source": src, "sha": sha})
        if not plan:
            raise WtError("no git repositories found in this workspace")
        if missing:
            print(f"warning: skipped non-git project paths: {', '.join(missing)}", file=sys.stderr)

        # A previous worktree may have been removed (or deleted by hand) while
        # its branches were kept, for example when they were not fully merged.
        # Re-use such branches instead of failing; they may hold the user's work.
        # Prune records whose directories are gone, which is what a manual
        # deletion leaves behind.
        conflicts: list[str] = []
        reused: list[str] = []
        branch_ref = f"refs/heads/{branch}"
        for item in plan:
            git(item["source"], "worktree", "prune")
            try:
                git(item["source"], "rev-parse", "--verify", "--quiet", branch_ref)
            except WtError:
                continue
            holder = _branch_worktree_path(item["source"], branch_ref)
            if holder:
                conflicts.append(f"{item['path']} ({holder})")
            else:
                item["reuse"] = True
                reused.append(item["path"])
        if conflicts:
            raise WtError(
                f"branch '{branch}' is already checked out in a live worktree of: "
                + ", ".join(conflicts)
                + "; remove that worktree first or pick another slug"
            )

        target.mkdir(parents=True, exist_ok=False)
        try:
            west_dir = target / ".west"
            west_dir.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ws / ".west" / "config", west_dir / "config")
            (west_dir / SOURCE_NAME).write_text(
                json.dumps({"workspace": str(owner)}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
            (west_dir / "config").chmod(0o644)

            created: list[dict] = []
            lock = threading.Lock()
            errors: list[str] = []

            def add_one(item: dict) -> None:
                dest = target / item["path"]
                dest.parent.mkdir(parents=True, exist_ok=True)
                if item.get("reuse"):
                    git(item["source"], "worktree", "add", str(dest), branch)
                else:
                    git(item["source"], "worktree", "add", "-b", branch, str(dest), item["sha"])
                with lock:
                    created.append(item)

            jobs = max(1, min(int(args.jobs or 4), 8, len(plan)))
            with ThreadPoolExecutor(max_workers=jobs) as pool:
                futures = [pool.submit(add_one, it) for it in plan]
                for fut in as_completed(futures):
                    try:
                        fut.result()
                    except Exception as exc:  # noqa: BLE001 - collected for rollback
                        with lock:
                            errors.append(str(exc))

            if errors:
                for item in created:
                    dest = target / item["path"]
                    try:
                        git(item["source"], "worktree", "remove", "--force", str(dest))
                    except WtError:
                        pass
                    if not item.get("reuse"):
                        try:
                            git(item["source"], "branch", "-D", branch)
                        except WtError:
                            pass
                try:
                    _remove_path(target)
                except OSError:
                    shutil.rmtree(target, ignore_errors=True)
                raise WtError("worktree creation failed and was rolled back: " + " | ".join(errors)[:1200])

            # Generic workspace-root sync: mirror non-project root entries (agent
            # entries, dotfiles, MCP/harness config) and then run optional hooks.
            # Nothing here is fatal: the worktrees already exist, so failures are
            # warnings and the workspace can be fixed by hand.
            mirrored: list[str] = []
            hook_results: list[dict] = []
            sync_warnings: list[str] = []
            if not getattr(args, "no_mirror", False):
                try:
                    mirrored, mirror_warnings = mirror_workspace_root(ws, target, [p for _, p in projects])
                    sync_warnings.extend(mirror_warnings)
                except Exception as exc:  # noqa: BLE001
                    sync_warnings.append(f"workspace-root mirror failed: {exc}")
            if not getattr(args, "no_hooks", False):
                try:
                    hook_results, hook_warnings = run_post_create_hooks(owner, target, slug, branch, base_mode)
                    sync_warnings.extend(hook_warnings)
                except Exception as exc:  # noqa: BLE001
                    sync_warnings.append(f"post-create hooks failed: {exc}")
            for warning in sync_warnings:
                print(f"warning: {warning}", file=sys.stderr)

            reg["worktrees"][slug] = {
                "slug": slug,
                "path": str(target),
                "branch": branch,
                "base": base_mode,
                "createdAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                "workspace": str(owner),
                "mirrored": mirrored,
                "hooks": hook_results,
                "repos": [
                    {"name": it["name"], "path": it["path"], "sha": it["sha"]} for it in plan
                ],
            }
            save_registry(owner, reg)
        except WtError:
            raise
        except Exception as exc:  # noqa: BLE001
            try:
                _remove_path(target)
            except OSError:
                shutil.rmtree(target, ignore_errors=True)
            raise WtError(f"worktree creation failed: {exc}") from exc

    seconds = round(time.time() - started, 1)
    return {
        "ok": True,
        "action": "create",
        "slug": slug,
        "path": str(target),
        "branch": branch,
        "repos": len(plan),
        "skipped": missing,
        "reusedBranches": reused,
        "mirrored": mirrored,
        "hooks": hook_results,
        "warnings": sync_warnings,
        "seconds": seconds,
    }


def _is_link(path: Path) -> bool:
    if path.is_symlink():
        return True
    check = getattr(path, "is_junction", None)
    return bool(check()) if callable(check) else False


def _branch_worktree_path(src: Path, branch_ref: str) -> str | None:
    """Path of a live worktree in `src` that has `branch_ref` checked out, or None."""
    out = _run(["git", "-C", str(src), "worktree", "list", "--porcelain"])
    for block in out.strip().split("\n\n"):
        lines = block.splitlines()
        current = next((line[7:].strip() for line in lines if line.startswith("branch ")), None)
        if current != branch_ref:
            continue
        return next((line[9:].strip() for line in lines if line.startswith("worktree ")), "?")
    return None


def _remove_path(path: Path) -> None:
    """Delete a file or directory tree without ever following a symlink or junction."""
    is_junction = bool(getattr(path, "is_junction", lambda: False)())
    if is_junction:
        os.rmdir(path)
        return
    if path.is_symlink():
        try:
            os.unlink(path)
        except OSError:
            os.rmdir(path)
        return
    if path.is_dir():
        for entry in list(os.scandir(path)):
            _remove_path(Path(entry.path))
        path.rmdir()
    elif os.path.lexists(path):
        path.unlink()


def _leftover_files(root: Path, ignored_top: set[str]) -> list[str]:
    """Files/links (recursively) outside `.west` and the mirrored top-level entries."""
    leftovers: list[str] = []

    def walk(directory: Path) -> None:
        for entry in os.scandir(directory):
            child = Path(entry.path)
            if _is_link(child):
                leftovers.append(child.relative_to(root).as_posix())
            elif child.is_dir():
                walk(child)
            elif child.is_file():
                leftovers.append(child.relative_to(root).as_posix())

    for entry in os.scandir(root):
        if entry.name == ".west" or entry.name in ignored_top:
            continue
        child = Path(entry.path)
        if _is_link(child):
            leftovers.append(entry.name)
        elif child.is_dir():
            walk(child)
        elif child.is_file():
            leftovers.append(entry.name)
    return leftovers


def _create_dir_link(target: Path, dest: Path) -> None:
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(target), str(dest))
    else:
        os.symlink(target, dest, target_is_directory=True)


def _copy_link(src: Path, dest: Path, src_root: Path, dest_root: Path) -> None:
    """Recreate a symlink/junction; targets inside the workspace are re-rooted into dest_root."""
    target_abs = src.resolve()
    try:
        rel = os.path.relpath(str(target_abs), str(src_root))
    except ValueError:
        rel = ".."
    inside = not (rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel))
    target = Path(os.path.normpath(str(dest_root / rel))) if inside else target_abs
    if not target.exists():
        raise WtError(f"link target does not exist: {target}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    if target.is_dir():
        _create_dir_link(target, dest)
    else:
        os.symlink(target, dest)


def _copy_dir_config(src: Path, dest: Path, src_root: Path, dest_root: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    for item in os.scandir(src):
        if item.name in IGNORED_ANY_NAMES:
            continue
        child_src = Path(item.path)
        child_dest = dest / item.name
        if _is_link(child_src):
            _copy_link(child_src, child_dest, src_root, dest_root)
        elif child_src.is_dir():
            _copy_dir_config(child_src, child_dest, src_root, dest_root)
        elif child_src.is_file():
            shutil.copy2(child_src, child_dest)


def mirror_workspace_root(ws: Path, target: Path, project_paths: list[str]) -> tuple[list[str], list[str]]:
    """Mirror non-project entries of the workspace root into a fresh worktree.

    Files and real directories are copied; symlinks/junctions pointing inside the
    workspace are re-created against the new worktree (e.g. ``.agents`` points at
    the new worktree's own ``agent``), external links keep their target.
    """
    project_tops = {p.replace("\\", "/").split("/")[0] for p in project_paths}
    copied: list[str] = []
    warnings: list[str] = []
    for item in sorted(os.scandir(ws), key=lambda entry: entry.name):
        name = item.name
        if name in IGNORED_ROOT_NAMES or name in project_tops:
            continue
        if name.startswith("build-"):
            continue
        src = Path(item.path)
        dest = target / name
        if os.path.lexists(dest):
            continue
        try:
            if _is_link(src):
                _copy_link(src, dest, ws, target)
            elif src.is_dir():
                if (src / ".git").exists():
                    continue  # an unmanifested repository: never clone by copying
                _copy_dir_config(src, dest, ws, target)
            elif src.is_file():
                shutil.copy2(src, dest)
            else:
                continue
            copied.append(name)
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"mirror '{name}' failed: {exc}")
    return copied, warnings


def run_post_create_hooks(owner: Path, target: Path, slug: str, branch: str, base: str) -> tuple[list[dict], list[str]]:
    """Run `<source>/.west/hooks/post-create.*` with cwd = new worktree.

    Supported: .py, .cmd, .bat, .ps1, .sh. Stops at the first failing hook.
    """
    hooks_dir = owner / ".west" / "hooks"
    results: list[dict] = []
    warnings: list[str] = []
    if not hooks_dir.is_dir():
        return results, warnings
    scripts = sorted(p for p in hooks_dir.glob("post-create*") if p.is_file())
    if not scripts:
        return results, warnings
    env = {
        **os.environ,
        "PYTHONIOENCODING": "utf-8",
        "WEST_WT_SOURCE": str(owner),
        "WEST_WT_TARGET": str(target),
        "WEST_WT_SLUG": slug,
        "WEST_WT_BRANCH": branch,
        "WEST_WT_BASE": base,
    }
    for script in scripts:
        suffix = script.suffix.lower()
        if suffix == ".py":
            cmd = [sys.executable, str(script)]
        elif suffix in (".cmd", ".bat"):
            cmd = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", str(script)]
        elif suffix == ".ps1":
            exe = shutil.which("pwsh") or shutil.which("powershell") or "powershell"
            cmd = [exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)]
        elif suffix == ".sh":
            shell = shutil.which("sh") or shutil.which("bash")
            if not shell:
                warnings.append(f"hook {script.name} skipped: no sh available")
                continue
            cmd = [shell, str(script)]
        else:
            continue
        try:
            proc = subprocess.run(
                cmd,
                cwd=str(target),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=600,
            )
        except Exception as exc:  # noqa: BLE001
            results.append({"name": script.name, "ok": False, "error": str(exc)[:600]})
            break
        if proc.returncode == 0:
            results.append({"name": script.name, "ok": True})
        else:
            detail = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
            results.append({
                "name": script.name,
                "ok": False,
                "error": detail[-800:] or f"exit {proc.returncode}",
            })
            break
    for item in results:
        if not item["ok"]:
            warnings.append(f"post-create hook {item['name']} failed: {item['error']}")
    return results, warnings


def _manifest_sha(ws: Path, name: str, rel: str) -> str | None:
    """Resolve the revision west records for a project (`west list -f {revision}`)."""
    try:
        rev = _run([*west_bin(), "list", "-f", "{revision}", name], cwd=ws).strip().splitlines()[0]
    except (WtError, IndexError):
        return None
    src = ws / rel
    try:
        return git(src, "rev-parse", "--verify", f"{rev}^{{commit}}")
    except WtError:
        return None


def cmd_list(args) -> dict:
    ws = find_workspace(Path(args.workspace or os.getcwd()))
    owner = registry_root(ws)
    reg = load_registry(owner)
    entries = []
    for slug, entry in sorted(reg["worktrees"].items()):
        path = Path(entry.get("path", ""))
        present = path.is_dir()
        repos_present = 0
        if present:
            repos_present = sum(
                1 for r in entry.get("repos", []) if (path / r["path"]).exists()
            )
        entries.append(
            {
                "slug": slug,
                "path": str(path),
                "branch": entry.get("branch"),
                "createdAt": entry.get("createdAt"),
                "repos": len(entry.get("repos", [])),
                "reposPresent": repos_present,
                "missing": not present,
            }
        )
    return {"ok": True, "action": "list", "workspace": str(owner), "worktrees": entries}


def cmd_remove(args) -> dict:
    ws = find_workspace(Path(args.workspace or os.getcwd()))
    owner = registry_root(ws)
    slug = ensure_slug(args.slug)

    with RegistryLock(owner):
        reg = load_registry(owner)
        entry = reg["worktrees"].get(slug)
        if entry is None:
            raise WtError(f"unknown worktree '{slug}' (see: west-wt list)")
        target = Path(entry["path"])

        dirty: list[str] = []
        if target.is_dir():
            for repo in entry.get("repos", []):
                wt = target / repo["path"]
                if not (wt / ".git").exists():
                    continue
                try:
                    status = git(wt, "status", "--porcelain")
                except WtError:
                    continue
                if status:
                    dirty.append(repo["path"])
            if dirty and not args.force:
                raise WtError(
                    "refusing to remove: uncommitted changes in " + ", ".join(dirty)
                    + " (commit/stash them, or pass --force)"
                )

        kept_branches: list[str] = []
        for repo in entry.get("repos", []):
            src = owner / repo["path"]
            wt = target / repo["path"]
            if (src / ".git").exists() or (src / ".git").is_file():
                if wt.exists():
                    try:
                        if args.force:
                            git(src, "worktree", "remove", "--force", str(wt))
                        else:
                            git(src, "worktree", "remove", str(wt))
                    except WtError:
                        if not args.force:
                            raise
                try:
                    git(src, "worktree", "prune")
                except WtError:
                    pass
                if (src / ".git").exists() or (src / ".git").is_file():
                    try:
                        if args.force:
                            git(src, "branch", "-D", entry["branch"])
                        else:
                            try:
                                git(src, "branch", "-d", entry["branch"])
                            except WtError:
                                kept_branches.append(repo["path"])
                    except WtError:
                        pass

        if os.path.lexists(target):
            mirrored_names = set(entry.get("mirrored") or [])
            if args.force:
                _remove_path(target)
            else:
                # Expected leftovers after the repo worktrees are gone: our `.west`
                # scaffolding, the workspace-root entries mirrored at creation and
                # whatever a hook regenerated under those names. Everything else is
                # user data and blocks the removal unless --force is given.
                leftover = _leftover_files(target, mirrored_names)
                if leftover:
                    raise WtError(
                        "worktree directory still has files outside the mirrored workspace-root config: "
                        + ", ".join(leftover[:8])
                        + (" ..." if len(leftover) > 8 else "")
                        + "; pass --force to delete it"
                    )
                _remove_path(target)

        del reg["worktrees"][slug]
        save_registry(owner, reg)

    return {
        "ok": True,
        "action": "remove",
        "slug": slug,
        "path": str(target),
        "branchesKept": kept_branches,
    }


def emit(args, result: dict) -> None:
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
        return
    action = result.get("action")
    if action == "create":
        print(f"created '{result['slug']}' at {result['path']}")
        print(f"  branch {result['branch']} in {result['repos']} repositories ({result['seconds']}s)")
        if result.get("skipped"):
            print(f"  skipped (not git repositories): {', '.join(result['skipped'])}")
        reused = result.get("reusedBranches") or []
        if reused:
            print(
                f"  reattached existing branch {result['branch']} in {len(reused)} repositories "
                "(commits on it were kept)"
            )
        mirrored = result.get("mirrored") or []
        if mirrored:
            print(f"  mirrored workspace-root entries: {', '.join(mirrored)}")
        for hook in result.get("hooks") or []:
            print(f"  post-create hook {hook['name']}: {'ok' if hook['ok'] else 'FAILED'}")
        for warning in result.get("warnings") or []:
            print(f"  warning: {warning}")
    elif action == "list":
        items = result["worktrees"]
        if not items:
            print(f"no worktrees registered in {result['workspace']}")
            return
        print(f"{'SLUG':<24} {'REPOS':<8} {'PATH'}")
        for it in items:
            state = "missing" if it["missing"] else f"{it['reposPresent']}/{it['repos']}"
            print(f"{it['slug']:<24} {state:<8} {it['path']}")
    elif action == "remove":
        print(f"removed '{result['slug']}' ({result['path']})")
        if result.get("branchesKept"):
            print(
                "  branches kept (not fully merged, pass --force to drop): "
                + ", ".join(result["branchesKept"])
            )
    elif action == "info":
        print(f"west workspace: {result['workspace']}")
        print(f"new worktrees go to: {result['root']}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="west-wt",
        description="Fast multi-repository git worktrees for a west workspace.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--workspace", "-w", help="any path inside the west workspace (default: cwd)")
        p.add_argument("--json", action="store_true", help="print one JSON object")

    p_info = sub.add_parser("info", help="show the detected west workspace and where new worktrees go")
    common(p_info)

    p_create = sub.add_parser("create", help="create a worktree workspace for a task")
    p_create.add_argument("slug", help="task name: letters, digits, '.', '_' or '-' (1-64 chars)")
    p_create.add_argument("--root", help="parent directory of the new worktree (default: <workspace>-wt next to the source)")
    p_create.add_argument("--base", choices=["current", "manifest"], default="current",
                          help="current: each repo's current HEAD (default); manifest: revision pinned by west.yml")
    p_create.add_argument("--jobs", type=int, default=4, help="parallel git worktree operations (default 4)")
    p_create.add_argument("--no-mirror", action="store_true",
                          help="do not mirror non-project workspace-root entries (dotfiles, agent entries, links)")
    p_create.add_argument("--no-hooks", action="store_true",
                          help="do not run .west/hooks/post-create* in the source workspace")
    common(p_create)

    p_list = sub.add_parser("list", help="list worktrees created from this workspace")
    common(p_list)

    p_remove = sub.add_parser("remove", help="remove a worktree and its branches")
    p_remove.add_argument("slug")
    p_remove.add_argument("--force", action="store_true", help="discard uncommitted changes and unmerged branches")
    common(p_remove)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "info":
            result = cmd_info(args)
        elif args.command == "create":
            result = cmd_create(args)
        elif args.command == "list":
            result = cmd_list(args)
        else:
            result = cmd_remove(args)
        emit(args, result)
        return 0
    except WtError as exc:
        if args.json:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1
    except subprocess.TimeoutExpired as exc:
        message = f"command timed out: {exc}"
        if args.json:
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
        else:
            print(f"error: {message}", file=sys.stderr)
        return 1
    except OSError as exc:
        message = f"file operation failed (is a file still open in another process?): {exc}"
        if args.json:
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
        else:
            print(f"error: {message}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
