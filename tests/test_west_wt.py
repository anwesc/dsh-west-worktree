"""Unit tests for the pure parts of west_wt.py (no `west` workspace required)."""
from __future__ import annotations

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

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


class SlugTests(unittest.TestCase):
    def test_valid_slugs(self):
        for slug in ("fix-hfp", "Task_1", "v1.2.3", "a"):
            self.assertEqual(west_wt.ensure_slug(slug), slug)

    def test_invalid_slugs(self):
        for slug in ("", "../x", "-start", "a b", "a" * 65, "a/b"):
            with self.assertRaises(west_wt.WtError):
                west_wt.ensure_slug(slug)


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


if __name__ == "__main__":
    unittest.main()
