"""Unit tests for the pure parts of west_wt.py (no `west` workspace required)."""
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

CLI = Path(__file__).resolve().parents[1] / "cli" / "west_wt.py"
spec = importlib.util.spec_from_file_location("west_wt", CLI)
west_wt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(west_wt)


def make_dir_link(target: Path, link: Path) -> None:
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link, target_is_directory=True)


def git_run(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc


def remove_tree(path: Path) -> None:
    """Remove a temp tree including read-only git object files on Windows."""
    if not path.exists():
        return

    def on_error(func, target, _exc):
        os.chmod(target, stat.S_IWRITE)
        func(target)

    shutil.rmtree(path, onerror=on_error)


class SlugTests(unittest.TestCase):
    def test_valid_slugs(self):
        for slug in ("fix-hfp", "Task_1", "v1.2.3", "a", "a.b", "feature.v2"):
            self.assertEqual(west_wt.ensure_slug(slug), slug)

    def test_invalid_slugs(self):
        for slug in (
            "", "../x", "-start", "a b", "a" * 65, "a/b",
            "a..b", "foo.lock", "foo.LOCK", "trail.", "CON", "con.txt", "NUL", "COM1", "LPT9.device",
        ):
            with self.assertRaises(west_wt.WtError):
                west_wt.ensure_slug(slug)

    def test_branch_prefixes(self):
        self.assertEqual(west_wt.ensure_branch_prefix("wt"), "wt")
        self.assertEqual(west_wt.ensure_branch_prefix(" work/wt "), "work/wt")
        self.assertEqual(west_wt.ensure_branch_prefix("wt/"), "wt")
        for prefix in ("", "..", "a..b", "foo.lock", "a//b", "/", "CON", "LPT9.x", "a b"):
            with self.assertRaises(west_wt.WtError):
                west_wt.ensure_branch_prefix(prefix)


class MirrorTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="west-wt-test-"))

    def tearDown(self):
        west_wt._remove_path(self.base)

    def test_mirror_copies_files_skips_projects_and_ignored_entries(self):
        src = self.base / "src"
        dst = self.base / "dst"
        (src / "mist").mkdir(parents=True)
        (src / "agent").mkdir()
        (src / ".scratch").mkdir()
        (src / ".dsh-plugins").mkdir()
        (src / "local-repo").mkdir()
        (src / "local-repo" / ".git").mkdir()
        (src / "AGENTS.md").write_text("rules", encoding="utf-8")
        (src / ".mcp.json").write_text("{}", encoding="utf-8")
        (src / ".scratch" / "tmp.txt").write_text("tmp", encoding="utf-8")
        (dst / "agent").mkdir(parents=True)

        copied, warnings = west_wt.mirror_workspace_root(src, dst, ["mist", "agent"])

        self.assertEqual(warnings, [])
        self.assertEqual(sorted(copied), [".mcp.json", "AGENTS.md"])
        self.assertEqual((dst / "AGENTS.md").read_text(encoding="utf-8"), "rules")
        self.assertFalse((dst / "mist").exists())
        self.assertFalse((dst / ".scratch").exists())
        self.assertFalse((dst / ".dsh-plugins").exists())
        self.assertFalse((dst / "local-repo").exists())

    def test_mirror_retargets_links_into_the_new_workspace(self):
        src = self.base / "src"
        dst = self.base / "dst"
        (src / "mist").mkdir(parents=True)
        (src / "agent" / "scripts").mkdir(parents=True)
        (src / "agent" / "scripts" / "tool.txt").write_text("tool", encoding="utf-8")
        (dst / "agent" / "scripts").mkdir(parents=True)
        (dst / "agent" / "scripts" / "tool.txt").write_text("tool", encoding="utf-8")
        make_dir_link(src / "agent", src / ".agents")
        outside = self.base / "external"
        outside.mkdir()
        make_dir_link(outside, src / ".external")

        copied, warnings = west_wt.mirror_workspace_root(src, dst, ["mist", "agent"])

        self.assertEqual(warnings, [])
        self.assertIn(".agents", copied)
        self.assertIn(".external", copied)
        # Inside-workspace link points at the NEW worktree's own agent directory.
        self.assertEqual((dst / ".agents").resolve(), (dst / "agent").resolve())
        # External link keeps its target.
        self.assertEqual((dst / ".external").resolve(), outside.resolve())

    @unittest.skipUnless(os.name == "nt", "Windows case-insensitive path spelling")
    def test_mirror_retargets_links_when_root_spelling_differs_in_case(self):
        src = self.base / "src"
        dst = self.base / "dst"
        (src / "agent").mkdir(parents=True)
        (src / "agent" / "tool.txt").write_text("tool", encoding="utf-8")
        (dst / "agent").mkdir(parents=True)
        make_dir_link(src / "agent", src / ".agents")
        spelled_differently = Path(str(src).upper())

        copied, warnings = west_wt.mirror_workspace_root(spelled_differently, dst, [])

        self.assertEqual(warnings, [])
        self.assertIn(".agents", copied)
        self.assertEqual((dst / ".agents").resolve(), (dst / "agent").resolve())

    def test_mirror_respects_exclude_patterns(self):
        src = self.base / "src"
        dst = self.base / "dst"
        (src / ".west").mkdir(parents=True)
        (src / ".west" / "mirror-exclude").write_text(
            "# skip logs and secrets\n*.log\n.env*\nlocal-?\n", encoding="utf-8"
        )
        (src / "debug.log").write_text("log", encoding="utf-8")
        (src / ".env").write_text("SECRET=1", encoding="utf-8")
        (src / "local-a").write_text("x", encoding="utf-8")
        (src / "keep.txt").write_text("keep", encoding="utf-8")
        dst.mkdir()

        copied, warnings = west_wt.mirror_workspace_root(src, dst, [])

        self.assertEqual(copied, ["keep.txt"])
        self.assertEqual(warnings, [])
        self.assertTrue((dst / "keep.txt").is_file())
        self.assertFalse((dst / "debug.log").exists())
        self.assertFalse((dst / ".env").exists())
        self.assertFalse((dst / "local-a").exists())

    def test_mirror_warns_about_credential_like_entries(self):
        src = self.base / "src"
        dst = self.base / "dst"
        src.mkdir()
        dst.mkdir()
        (src / ".env").write_text("SECRET=1", encoding="utf-8")
        (src / "server.pem").write_text("pem", encoding="utf-8")
        (src / "AGENTS.md").write_text("rules", encoding="utf-8")

        copied, warnings = west_wt.mirror_workspace_root(src, dst, [])

        self.assertIn(".env", copied)
        self.assertIn("server.pem", copied)
        self.assertTrue(
            any(".env" in item and "credentials" in item for item in warnings), warnings
        )


class RemoveTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="west-wt-test-"))

    def tearDown(self):
        west_wt._remove_path(self.base)

    def test_remove_path_never_follows_junctions(self):
        target = self.base / "target"
        target.mkdir()
        (target / "keep.txt").write_text("keep", encoding="utf-8")
        wrapper = self.base / "wrapper"
        wrapper.mkdir()
        make_dir_link(target, wrapper / "link")
        (wrapper / "own.txt").write_text("own", encoding="utf-8")

        west_wt._remove_path(wrapper)

        self.assertFalse(wrapper.exists())
        self.assertTrue((target / "keep.txt").is_file())

    @unittest.skipUnless(os.name == "nt", "read-only attribute only blocks deletion on Windows")
    def test_remove_path_clears_read_only_files(self):
        root = self.base / "readonly"
        root.mkdir()
        item = root / "locked.txt"
        item.write_text("x", encoding="utf-8")
        os.chmod(item, stat.S_IREAD)

        west_wt._remove_path(root)

        self.assertFalse(root.exists())

    def test_leftover_files_ignore_mirrored_entries(self):
        root = self.base / "wt"
        (root / ".west").mkdir(parents=True)
        (root / ".west" / "config").write_text("[manifest]\n", encoding="utf-8")
        (root / "AGENTS.md").write_text("rules", encoding="utf-8")
        target = root / "agent"
        target.mkdir()
        make_dir_link(target, root / ".agents")

        self.assertEqual(west_wt._leftover_files(root, {"AGENTS.md", ".agents"}), [])

        (root / "notes.txt").write_text("mine", encoding="utf-8")
        self.assertEqual(west_wt._leftover_files(root, {"AGENTS.md", ".agents"}), ["notes.txt"])

    def test_leftover_files_ignore_project_worktrees_but_not_neighbours(self):
        root = self.base / "wt"
        (root / ".west").mkdir(parents=True)
        (root / "proj" / "nested").mkdir(parents=True)
        (root / "proj" / "nested" / "file.txt").write_text("x", encoding="utf-8")
        (root / "modules" / "a").mkdir(parents=True)
        (root / "modules" / "a" / "f.txt").write_text("x", encoding="utf-8")
        (root / "modules" / "extra.txt").write_text("x", encoding="utf-8")

        self.assertEqual(
            west_wt._leftover_files(root, set(), ["proj", "modules/a"]),
            ["modules/extra.txt"],
        )


class WorkspaceFlowTests(unittest.TestCase):
    """Integration tests against real temporary git repositories."""

    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="west-wt-flow-"))
        self.ws = self.base / "ws"
        (self.ws / ".west").mkdir(parents=True)
        (self.ws / ".west" / "config").write_text(
            "[manifest]\npath = manifest\nfile = west.yml\n", encoding="utf-8"
        )
        self.proj = self.ws / "proj"
        self.proj.mkdir()
        git_run(self.proj, "init", "-q", "-b", "main")
        git_run(self.proj, "config", "user.email", "test@example.com")
        git_run(self.proj, "config", "user.name", "Test")
        (self.proj / "a.txt").write_text("a", encoding="utf-8")
        git_run(self.proj, "add", ".")
        git_run(self.proj, "commit", "-q", "-m", "init")
        self._patch = mock.patch.object(west_wt, "list_projects", lambda _ws: [("proj", "proj")])
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        remove_tree(self.base)

    def create(
        self,
        slug: str,
        base: str = "current",
        *,
        workspace: Path | None = None,
        mirror: bool = False,
        prefix: str = "wt",
    ) -> dict:
        args = argparse.Namespace(
            workspace=str(workspace or self.ws),
            slug=slug,
            root=None,
            base=base,
            branch_prefix=prefix,
            jobs=1,
            no_mirror=not mirror,
            no_hooks=True,
            json=True,
        )
        return west_wt.cmd_create(args)

    def remove(self, slug: str, force: bool = False) -> dict:
        args = argparse.Namespace(workspace=str(self.ws), slug=slug, force=force, json=True)
        return west_wt.cmd_remove(args)

    def status(self, slug: str | None = None) -> dict:
        args = argparse.Namespace(workspace=str(self.ws), slug=slug, json=True)
        return west_wt.cmd_status(args)

    def branch_exists(self, branch: str) -> bool:
        proc = git_run(
            self.proj, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}", check=False
        )
        return proc.returncode == 0

    def test_refused_remove_leaves_everything_intact(self):
        result = self.create("task")
        target = Path(result["path"])
        (target / "NOTES.txt").write_text("mine", encoding="utf-8")
        registry_before = (self.ws / ".west" / "worktrees.json").read_text(encoding="utf-8")

        with self.assertRaises(west_wt.WtError) as ctx:
            self.remove("task")

        self.assertIn("NOTES.txt", str(ctx.exception))
        self.assertTrue(ctx.exception.forceable)
        self.assertTrue((target / "proj" / "a.txt").is_file())
        self.assertTrue(self.branch_exists("wt/task"))
        self.assertEqual(
            (self.ws / ".west" / "worktrees.json").read_text(encoding="utf-8"), registry_before
        )

        (target / "NOTES.txt").unlink()
        removed = self.remove("task")
        self.assertEqual(removed["branchesKept"], [])
        self.assertFalse(target.exists())
        self.assertFalse(self.branch_exists("wt/task"))

    def test_force_remove_drops_stray_files(self):
        result = self.create("forced")
        target = Path(result["path"])
        (target / "NOTES.txt").write_text("mine", encoding="utf-8")

        removed = self.remove("forced", force=True)

        self.assertEqual(removed["slug"], "forced")
        self.assertFalse(target.exists())
        self.assertFalse(self.branch_exists("wt/forced"))

    def test_refused_dirty_remove_is_forceable_and_keeps_worktree(self):
        result = self.create("dirty")
        target = Path(result["path"])
        (target / "proj" / "a.txt").write_text("changed", encoding="utf-8")

        with self.assertRaises(west_wt.WtError) as ctx:
            self.remove("dirty")

        self.assertTrue(ctx.exception.forceable)
        self.assertTrue((target / "proj" / "a.txt").is_file())
        self.assertTrue(self.branch_exists("wt/dirty"))

        self.remove("dirty", force=True)
        self.assertFalse(target.exists())

    def test_cli_json_marks_forceable_refusal(self):
        result = self.create("jsonforce")
        target = Path(result["path"])
        (target / "NOTES.txt").write_text("mine", encoding="utf-8")
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            code = west_wt.main(["remove", "jsonforce", "--workspace", str(self.ws), "--json"])

        payload = json.loads(out.getvalue().strip().splitlines()[-1])
        self.assertEqual(code, 1)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["forceable"])

    def test_remove_refuses_target_without_matching_marker(self):
        result = self.create("marker")
        target = Path(result["path"])
        marker = target / ".west" / "wt-source.json"
        marker.write_text(json.dumps({"workspace": str(self.base / "elsewhere")}), encoding="utf-8")

        with self.assertRaises(west_wt.WtError) as ctx:
            self.remove("marker", force=True)

        self.assertIn("wt-source.json", str(ctx.exception))
        self.assertTrue((target / "proj" / "a.txt").is_file())
        self.assertTrue(self.branch_exists("wt/marker"))

        marker.unlink()
        with self.assertRaises(west_wt.WtError):
            self.remove("marker", force=True)

        marker.write_text(json.dumps({"workspace": str(self.ws)}), encoding="utf-8")
        self.remove("marker")
        self.assertFalse(target.exists())

    def test_status_reports_clean_dirty_and_missing(self):
        created = self.create("status1")
        target = Path(created["path"])
        clean = self.status("status1")["worktrees"][0]
        self.assertEqual(clean["state"], "ok")
        self.assertEqual(clean["dirtyRepos"], [])
        self.assertEqual(clean["reposPresent"], 1)

        (target / "proj" / "a.txt").write_text("changed", encoding="utf-8")
        dirty = self.status("status1")["worktrees"][0]
        self.assertEqual(dirty["state"], "dirty")
        self.assertEqual(dirty["dirtyRepos"], ["proj"])

        missing_result = self.create("missing1")
        remove_tree(Path(missing_result["path"]))
        missing = self.status("missing1")["worktrees"][0]
        self.assertTrue(missing["missing"])
        self.assertEqual(missing["state"], "missing")

    def test_create_emits_progress_lines(self):
        args = argparse.Namespace(
            workspace=str(self.ws),
            slug="progress",
            root=None,
            base="current",
            jobs=1,
            no_mirror=True,
            no_hooks=True,
            json=True,
            progress=True,
        )
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            result = west_wt.cmd_create(args)

        lines = [
            line for line in err.getvalue().splitlines()
            if line.startswith(west_wt.PROGRESS_PREFIX)
        ]
        payloads = [
            json.loads(line[len(west_wt.PROGRESS_PREFIX):]) for line in lines
        ]
        phases = [item["phase"] for item in payloads]
        self.assertIn("preparing", phases)
        self.assertIn("worktrees", phases)
        self.assertIn("saving", phases)
        worktree_events = [item for item in payloads if item["phase"] == "worktrees"]
        self.assertEqual(worktree_events[-1]["done"], 1)
        self.assertEqual(worktree_events[-1]["total"], 1)
        self.assertEqual(result["slug"], "progress")

    def test_manifest_base_fallback_is_warned(self):
        with mock.patch.object(west_wt, "_manifest_sha", return_value=None):
            result = self.create("fallback", base="manifest")

        self.assertEqual(result["manifestFallbacks"], ["proj"])
        self.assertTrue(
            any("manifest" in item and "proj" in item for item in result["warnings"]),
            result["warnings"],
        )

    def test_manifest_base_uses_resolved_revision(self):
        old = git_run(self.proj, "rev-parse", "HEAD").stdout.strip()
        (self.proj / "a.txt").write_text("b", encoding="utf-8")
        git_run(self.proj, "add", ".")
        git_run(self.proj, "commit", "-q", "-m", "second")

        with mock.patch.object(west_wt, "_manifest_sha", return_value=old):
            result = self.create("pinned", base="manifest")

        self.assertEqual(result["manifestFallbacks"], [])
        self.assertFalse(any("manifest" in item for item in result["warnings"]))
        wt_head = git_run(Path(result["path"]) / "proj", "rev-parse", "HEAD").stdout.strip()
        self.assertEqual(wt_head, old)

    def test_creating_from_derived_worktree_mirrors_owner_root_entries(self):
        first = self.create("first")
        wt1 = Path(first["path"])
        (self.ws / "AGENTS.md").write_text("owner rules", encoding="utf-8")
        (wt1 / "AGENTS.md").write_text("worktree rules", encoding="utf-8")

        second = self.create("second", workspace=wt1, mirror=True)

        self.assertEqual(
            (Path(second["path"]) / "AGENTS.md").read_text(encoding="utf-8"), "owner rules"
        )

    def test_custom_branch_prefix_is_used_and_removed(self):
        result = self.create("custom", prefix="work/wt")
        self.assertEqual(result["branch"], "work/wt/custom")
        self.assertTrue(self.branch_exists("work/wt/custom"))

        removed = self.remove("custom")
        self.assertEqual(removed["branchesKept"], [])
        self.assertFalse(self.branch_exists("work/wt/custom"))


class LockTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix="west-wt-lock-"))
        self.owner = self.base / "ws"
        (self.owner / ".west").mkdir(parents=True)
        self.lock = self.owner / ".west" / west_wt.LOCK_NAME

    def tearDown(self):
        remove_tree(self.base)

    def test_dead_pid_lock_is_taken_over(self):
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        self.lock.write_text(json.dumps({"pid": proc.pid}), encoding="utf-8")

        with west_wt.RegistryLock(self.owner):
            self.assertEqual(json.loads(self.lock.read_text(encoding="utf-8"))["pid"], os.getpid())

        self.assertFalse(self.lock.exists())

    def test_live_pid_lock_blocks_even_when_old(self):
        self.lock.write_text(json.dumps({"pid": os.getpid()}), encoding="utf-8")
        old = time.time() - west_wt.LOCK_STALE_SECONDS - 60
        os.utime(self.lock, (old, old))

        with self.assertRaises(west_wt.WtError):
            with west_wt.RegistryLock(self.owner):
                pass

        self.assertTrue(self.lock.exists())

    def test_legacy_plain_text_pid_is_understood(self):
        self.lock.write_text(f"{os.getpid()}\n", encoding="utf-8")

        with self.assertRaises(west_wt.WtError):
            with west_wt.RegistryLock(self.owner):
                pass

    def test_unreadable_old_lock_is_taken_over(self):
        self.lock.write_text("not a pid", encoding="utf-8")
        old = time.time() - west_wt.LOCK_STALE_SECONDS - 60
        os.utime(self.lock, (old, old))

        with west_wt.RegistryLock(self.owner):
            pass

        self.assertFalse(self.lock.exists())


if __name__ == "__main__":
    unittest.main()
