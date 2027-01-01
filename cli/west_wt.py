#!/usr/bin/env python3
"""west-wt: fast multi-repository worktrees for a west workspace.

A west workspace is a manifest repository plus many independent git repositories.
This tool checks out one git worktree per project from the local object stores
(no clone, no network) into a new workspace directory, gives each project the
branch ``<prefix>/<slug>`` (default prefix ``wt``), restores the workspace ``.west`` configuration and keeps a
registry in the source workspace (``.west/worktrees.json``).

Commands: create / list / remove.  All commands accept ``--json``.
"""
from __future__ import annotations

import argparse
import configparser
import fnmatch
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
BRANCH_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*$")
WINDOWS_RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL"} | {
    f"{prefix}{i}" for prefix in ("COM", "LPT") for i in range(1, 10)
}
REGISTRY_NAME = "worktrees.json"
LOCK_NAME = "west-wt.lock"
SOURCE_NAME = "wt-source.json"
LOCK_STALE_SECONDS = 30 * 60
HOOK_TIMEOUT_SECONDS = 600
HOOK_TOTAL_TIMEOUT_SECONDS = 30 * 60
PROGRESS_PREFIX = "##WEST_WT_PROGRESS##"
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
MIRROR_SENSITIVE_RE = re.compile(
    r"(?i)(^\.env($|\.)|\.(pem|key|pfx|p12)$|credential|secret|token|"
    r"^id_rsa|^id_ed25519|^\.npmrc$|^\.pypirc$|^\.netrc$|^\.aws$|^\.ssh$)"
)


class WtError(Exception):
    """A user-facing failure; the message is shown verbatim."""

    def __init__(self, message: str, *, forceable: bool = False):
        super().__init__(message)
        self.forceable = forceable


def _progress(args, phase: str, **data) -> None:
    """Emit one machine-readable progress line when --progress is active."""
    if not getattr(args, "progress", False):
        return
    payload = {"phase": phase, **data}
    print(PROGRESS_PREFIX + json.dumps(payload, ensure_ascii=False), file=sys.stderr, flush=True)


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


def _target_belongs_to(target: Path, owner: Path) -> bool:
    """True when `target` carries a wt-source marker that names `owner`."""
    marker = target / ".west" / SOURCE_NAME
    try:
        data = json.loads(marker.read_text(encoding="utf-8"))
        workspace = data.get("workspace")
        return isinstance(workspace, str) and (
            os.path.normcase(str(Path(workspace).resolve()))
            == os.path.normcase(str(owner.resolve()))
        )
    except (OSError, ValueError, AttributeError):
        return False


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


def _read_lock_pid(path: Path) -> int | None:
    try:
        text = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not text:
        return None
    try:
        data = json.loads(text)
    except ValueError:
        data = text.splitlines()[0].strip()
    if isinstance(data, dict):
        data = data.get("pid")
    if isinstance(data, bool):
        return None
    try:
        pid = int(data)
    except (TypeError, ValueError):
        return None
    return pid if pid > 0 else None


def _pid_alive(pid: int) -> bool | None:
    """True/False when process liveness can be determined, None when unknown."""
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [
                wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)
            ]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            handle = kernel32.OpenProcess(0x1000, False, int(pid))
            if not handle:
                return ctypes.get_last_error() == 5  # ERROR_ACCESS_DENIED: exists, not ours
            try:
                code = wintypes.DWORD()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return None
                return code.value == 259  # STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:  # noqa: BLE001 - liveness is best effort
            return None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return None
    return True


class RegistryLock:
    def __init__(self, owner: Path):
        self.path = owner / ".west" / LOCK_NAME
        self.owner = owner
        self.fd: int | None = None

    def _stale(self) -> bool:
        try:
            age = time.time() - self.path.stat().st_mtime
        except OSError:
            return False
        pid = _read_lock_pid(self.path)
        if pid is not None:
            alive = _pid_alive(pid)
            if alive is False:
                return True
            if alive is True:
                return False
        return age > LOCK_STALE_SECONDS

    def __enter__(self) -> "RegistryLock":
        self.owner.joinpath(".west").mkdir(parents=True, exist_ok=True)
        for attempt in range(2):
            try:
                self.fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError as exc:
                if attempt == 0 and self._stale():
                    self.path.unlink(missing_ok=True)
                    continue
                raise WtError(
                    f"another west-wt operation is running (lock {self.path}); "
                    "wait for it to finish, then retry"
                ) from exc
            try:
                payload = json.dumps({"pid": os.getpid(), "started": time.time()})
                os.write(self.fd, (payload + "\n").encode("utf-8"))
            except OSError:
                os.close(self.fd)
                self.fd = None
                self.path.unlink(missing_ok=True)
                raise
            return self
        raise WtError(f"could not acquire lock {self.path}")

    def __exit__(self, *exc) -> None:
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None
        # Only remove our own lock; a stale-lock takeover may have replaced it.
        if _read_lock_pid(self.path) == os.getpid():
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
    if ".." in slug or slug.endswith(".") or slug.lower().endswith(".lock"):
        raise WtError(
            "slug must not contain '..', end with '.', or end with '.lock' (it becomes the task branch suffix)"
        )
    if slug.split(".", 1)[0].upper() in WINDOWS_RESERVED_NAMES:
        raise WtError(f"slug '{slug}' is a reserved Windows device name; pick another task name")
    return slug


def ensure_branch_prefix(prefix: str | None) -> str:
    prefix = (prefix or "").strip().strip("/")
    if not prefix:
        raise WtError("branch prefix must not be empty (default: wt)")
    if len(prefix) > 100 or not BRANCH_PREFIX_RE.match(prefix):
        raise WtError(
            "branch prefix must be 1-100 characters of letters, digits, '.', '_', '-' "
            "or '/' between components, and start each component with a letter or digit"
        )
    for part in prefix.split("/"):
        if part.endswith(".") or part.lower().endswith(".lock") or ".." in part:
            raise WtError("branch prefix must not contain '..', end a component with '.', or end with '.lock'")
        if part.split(".", 1)[0].upper() in WINDOWS_RESERVED_NAMES:
            raise WtError(f"branch prefix component '{part}' is a reserved Windows device name")
    return prefix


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
        branch = f"{ensure_branch_prefix(getattr(args, 'branch_prefix', 'wt'))}/{slug}"
        plan: list[dict] = []
        missing: list[str] = []
        manifest_fallbacks: list[str] = []
        for name, rel in projects:
            src = ws / rel
            if not (src / ".git").exists():
                missing.append(rel)
                continue
            head = git(src, "rev-parse", "--verify", "HEAD^{commit}")
            sha = head
            if base_mode == "manifest":
                # west's manifest revision may be a sha or a branch; resolve locally if possible.
                resolved = _manifest_sha(ws, name, rel)
                if resolved is None:
                    manifest_fallbacks.append(rel)
                else:
                    sha = resolved
            plan.append({"name": name, "path": rel, "source": src, "sha": sha})
        if not plan:
            raise WtError("no git repositories found in this workspace")
        if missing:
            print(f"warning: skipped non-git project paths: {', '.join(missing)}", file=sys.stderr)
        _progress(args, "preparing", done=0, total=len(plan))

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
                    _progress(
                        args, "worktrees", done=len(created), total=len(plan), current=item["path"]
                    )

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
            if manifest_fallbacks:
                sync_warnings.append(
                    "manifest revision could not be resolved; fell back to current HEAD for: "
                    + ", ".join(manifest_fallbacks)
                )
            if not getattr(args, "no_mirror", False):
                try:
                    _progress(args, "mirroring", done=len(plan), total=len(plan))
                    # Mirror from the registry owner so root config and hooks share
                    # one "source workspace" even when creating from a derived worktree.
                    mirrored, mirror_warnings = mirror_workspace_root(owner, target, [p for _, p in projects])
                    sync_warnings.extend(mirror_warnings)
                except Exception as exc:  # noqa: BLE001
                    sync_warnings.append(f"workspace-root mirror failed: {exc}")
            if not getattr(args, "no_hooks", False):
                try:
                    _progress(args, "hooks", done=len(plan), total=len(plan))
                    hook_results, hook_warnings = run_post_create_hooks(owner, target, slug, branch, base_mode)
                    sync_warnings.extend(hook_warnings)
                except Exception as exc:  # noqa: BLE001
                    sync_warnings.append(f"post-create hooks failed: {exc}")
            for warning in sync_warnings:
                print(f"warning: {warning}", file=sys.stderr)

            _progress(args, "saving", done=len(plan), total=len(plan))
            reg["worktrees"][slug] = {
                "slug": slug,
                "path": str(target),
                "branch": branch,
                "base": base_mode,
                "createdAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                "workspace": str(owner),
                "mirrored": mirrored,
                "hooks": hook_results,
                "manifestFallbacks": manifest_fallbacks,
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
        "manifestFallbacks": manifest_fallbacks,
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
        try:
            path.rmdir()
        except PermissionError:
            os.chmod(path, stat.S_IWRITE)
            path.rmdir()
    elif os.path.lexists(path):
        try:
            path.unlink()
        except PermissionError:
            # Windows refuses to unlink read-only files (git objects, copied configs).
            os.chmod(path, stat.S_IWRITE)
            path.unlink()


def _leftover_files(
    root: Path, ignored_top: set[str], project_paths: list[str] | None = None
) -> list[str]:
    """Files/links outside `.west`, mirrored top-level entries and project worktrees."""
    skip_paths = {
        p.replace("\\", "/").strip("/") for p in (project_paths or []) if p
    }
    leftovers: list[str] = []

    def walk(directory: Path, top: bool) -> None:
        for entry in os.scandir(directory):
            child = Path(entry.path)
            rel = child.relative_to(root).as_posix()
            if rel in skip_paths:
                continue
            if top and (entry.name == ".west" or entry.name in ignored_top):
                continue
            if _is_link(child):
                leftovers.append(rel)
            elif child.is_dir():
                walk(child, False)
            elif child.is_file():
                leftovers.append(rel)

    walk(root, True)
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
    source_root = src_root.resolve()
    try:
        if os.name == "nt":
            # ntpath.relpath compares components case-sensitively, while a resolved
            # Windows path can differ in case from the spelling we were given.
            rel = os.path.relpath(
                os.path.normcase(str(target_abs)), os.path.normcase(str(source_root))
            )
        else:
            rel = os.path.relpath(str(target_abs), str(source_root))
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


def _mirror_exclude_patterns(ws: Path) -> list[str]:
    """Root-entry name patterns from `<source>/.west/mirror-exclude`."""
    try:
        text = (ws / ".west" / "mirror-exclude").read_text(encoding="utf-8")
    except OSError:
        return []
    patterns: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            patterns.append(line)
    return patterns


def mirror_workspace_root(ws: Path, target: Path, project_paths: list[str]) -> tuple[list[str], list[str]]:
    """Mirror non-project entries of the workspace root into a fresh worktree.

    Files and real directories are copied; symlinks/junctions pointing inside the
    workspace are re-created against the new worktree (e.g. ``.agents`` points at
    the new worktree's own ``agent``), external links keep their target.
    """
    project_tops = {p.replace("\\", "/").split("/")[0] for p in project_paths}
    exclude_patterns = _mirror_exclude_patterns(ws)
    copied: list[str] = []
    warnings: list[str] = []
    for item in sorted(os.scandir(ws), key=lambda entry: entry.name):
        name = item.name
        if name in IGNORED_ROOT_NAMES or name in project_tops:
            continue
        if name.startswith("build-"):
            continue
        if any(fnmatch.fnmatch(name, pattern) for pattern in exclude_patterns):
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
    sensitive = [name for name in copied if MIRROR_SENSITIVE_RE.search(name)]
    if sensitive:
        warnings.append(
            "mirrored workspace-root entries that may contain credentials: "
            + ", ".join(sensitive)
            + "; review them or add patterns to .west/mirror-exclude"
        )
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
    deadline = time.monotonic() + HOOK_TOTAL_TIMEOUT_SECONDS
    for script in scripts:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            results.append({"name": script.name, "ok": False, "error": "post-create hook time budget exceeded"})
            break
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
                timeout=min(HOOK_TIMEOUT_SECONDS, remaining),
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


def cmd_status(args) -> dict:
    ws = find_workspace(Path(args.workspace or os.getcwd()))
    owner = registry_root(ws)
    reg = load_registry(owner)
    if getattr(args, "slug", None):
        slugs = [ensure_slug(args.slug)]
        if slugs[0] not in reg["worktrees"]:
            raise WtError(f"unknown worktree '{slugs[0]}' (see: west-wt list)")
    else:
        slugs = sorted(reg["worktrees"])

    entries = []
    for slug in slugs:
        entry = reg["worktrees"][slug]
        target = Path(entry.get("path", ""))
        repos = entry.get("repos", [])
        present = target.is_dir()
        repos_present = 0
        dirty_repos: list[str] = []

        def inspect_repo(repo: dict) -> tuple[str, bool, bool]:
            rel = repo["path"]
            wt = target / rel
            repo_present = wt.exists()
            dirty = False
            if repo_present and (wt / ".git").exists():
                try:
                    dirty = bool(git(wt, "status", "--porcelain"))
                except WtError:
                    dirty = False
            return rel, repo_present, dirty

        if present and repos:
            jobs = max(1, min(8, len(repos)))
            with ThreadPoolExecutor(max_workers=jobs) as pool:
                for rel, repo_present, dirty in pool.map(inspect_repo, repos):
                    if repo_present:
                        repos_present += 1
                    if dirty:
                        dirty_repos.append(rel)

        if not present:
            state = "missing"
        elif repos and repos_present < len(repos):
            state = "incomplete"
        elif dirty_repos:
            state = "dirty"
        else:
            state = "ok"

        entries.append(
            {
                "slug": slug,
                "path": str(target),
                "branch": entry.get("branch"),
                "createdAt": entry.get("createdAt"),
                "repos": len(repos),
                "reposPresent": repos_present,
                "missing": not present,
                "dirtyRepos": dirty_repos,
                "state": state,
            }
        )
    return {"ok": True, "action": "status", "workspace": str(owner), "worktrees": entries}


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
        repos = entry.get("repos", [])
        mirrored_names = set(entry.get("mirrored") or [])

        # The registry path must still look like a worktree this tool created
        # from `owner`; otherwise a stale entry could delete an unrelated dir.
        if os.path.lexists(target) and not _is_link(target) and target.is_dir():
            if not _target_belongs_to(target, owner):
                raise WtError(
                    f"refusing to remove: {target} does not carry a .west/wt-source.json marker for {owner}"
                )

        # Preflight every non-force blocker before anything is deleted, so a
        # refused removal leaves the worktrees, branches and registry untouched.
        # Project worktree directories are removed by git below and are therefore
        # not user leftovers; anything else outside `.west` and the mirrored
        # workspace-root entries blocks the removal unless --force is given.
        if not args.force and os.path.lexists(target):
            if _is_link(target) or not target.is_dir():
                raise WtError(
                    f"worktree path is not a plain directory: {target}; pass --force to delete it",
                    forceable=True,
                )
        if not args.force and target.is_dir():
            dirty: list[str] = []
            for repo in repos:
                wt = target / repo["path"]
                if not (wt / ".git").exists():
                    continue
                try:
                    status = git(wt, "status", "--porcelain")
                except WtError:
                    continue
                if status:
                    dirty.append(repo["path"])
            if dirty:
                raise WtError(
                    "refusing to remove: uncommitted changes in " + ", ".join(dirty)
                    + " (commit/stash them, or pass --force)",
                    forceable=True,
                )
            leftover = _leftover_files(target, mirrored_names, [r["path"] for r in repos])
            if leftover:
                raise WtError(
                    "worktree directory still has files outside the mirrored workspace-root config: "
                    + ", ".join(leftover[:8])
                    + (" ..." if len(leftover) > 8 else "")
                    + "; pass --force to delete it",
                    forceable=True,
                )

        # Remove the repository worktrees first; keep branches and the registry
        # entry until the directory is really gone, so a failure can be retried.
        for repo in repos:
            src = owner / repo["path"]
            wt = target / repo["path"]
            if not (src / ".git").exists():
                continue
            if wt.exists():
                try:
                    if args.force:
                        git(src, "worktree", "remove", "--force", str(wt))
                    else:
                        git(src, "worktree", "remove", str(wt))
                except WtError as exc:
                    if not args.force:
                        raise WtError(str(exc), forceable=True) from exc
            try:
                git(src, "worktree", "prune")
            except WtError:
                pass

        if os.path.lexists(target):
            _remove_path(target)

        kept_branches: list[str] = []
        for repo in repos:
            src = owner / repo["path"]
            if not (src / ".git").exists():
                continue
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
    elif action == "status":
        items = result["worktrees"]
        if not items:
            print(f"no worktrees registered in {result['workspace']}")
            return
        print(f"{'SLUG':<24} {'STATE':<10} {'REPOS':<8} {'DIRTY':<5} {'PATH'}")
        for it in items:
            repos = f"{it['reposPresent']}/{it['repos']}"
            print(
                f"{it['slug']:<24} {it['state']:<10} {repos:<8} "
                f"{len(it['dirtyRepos']):<5} {it['path']}"
            )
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
    p_create.add_argument("--branch-prefix", default="wt",
                          help="branch prefix for the new worktrees (default: wt, giving wt/<slug>)")
    p_create.add_argument("--jobs", type=int, default=4, help="parallel git worktree operations (default 4)")
    p_create.add_argument("--no-mirror", action="store_true",
                          help="do not mirror non-project workspace-root entries (dotfiles, agent entries, links)")
    p_create.add_argument("--no-hooks", action="store_true",
                          help="do not run .west/hooks/post-create* in the source workspace")
    p_create.add_argument("--progress", action="store_true", help=argparse.SUPPRESS)
    common(p_create)

    p_list = sub.add_parser("list", help="list worktrees created from this workspace")
    common(p_list)

    p_status = sub.add_parser("status", help="show worktree status including uncommitted changes")
    p_status.add_argument("slug", nargs="?")
    common(p_status)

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
        elif args.command == "status":
            result = cmd_status(args)
        else:
            result = cmd_remove(args)
        emit(args, result)
        return 0
    except WtError as exc:
        if args.json:
            payload = {"ok": False, "error": str(exc)}
            if getattr(exc, "forceable", False):
                payload["forceable"] = True
            print(json.dumps(payload, ensure_ascii=False))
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
