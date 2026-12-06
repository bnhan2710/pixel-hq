#!/usr/bin/env python3

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "mods/company-agents/claude-linked-sessions.py"
SPEC = importlib.util.spec_from_file_location("claude_linked_sessions", SCRIPT)
scanner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scanner)

PARENT = "10000000-0000-4000-8000-000000000001"
CHILD = "10000000-0000-4000-8000-000000000002"
OTHER = "10000000-0000-4000-8000-000000000003"


class LinkedSessionsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.desktop = self.root / "desktop"
        self.metadata = self.desktop / "account" / "profile"
        self.metadata.mkdir(parents=True)
        self.config = self.root / "claude"
        self.projects = self.config / "projects"
        self.project = self.root / "Example project"
        self.worktree = self.project / ".claude" / "worktrees" / "example"
        self.worktree.mkdir(parents=True)
        self.other_project = self.root / "Different project"
        self.other_project.mkdir()
        self.record("local_parent", PARENT, self.project)
        self.record("local_child", CHILD, self.worktree, parent="local_parent")

    def record(self, key, cli_id, folder, parent=None, **extra):
        payload = {
            "sessionId": key,
            "cliSessionId": cli_id,
            "title": key,
            "cwd": str(folder),
            **extra,
        }
        if parent:
            payload["spawnedFrom"] = {"sessionId": parent}
        (self.metadata / f"{key}.json").write_text(json.dumps(payload), encoding="utf-8")

    def transcript(self, project_dir, cli_id):
        entry = self.projects / project_dir / f"{cli_id}.jsonl"
        entry.parent.mkdir(parents=True, exist_ok=True)
        entry.touch()

    def families(self, folder, focused=None, live=None):
        return scanner.families_for(
            scanner.records_under(self.desktop), [folder], focused, live or {}, self.projects
        )

    def test_saved_child_resumes_in_its_worktree(self):
        self.transcript("hashed-project", CHILD)
        root, = self.families(self.project)
        child, = root["children"]
        self.assertEqual(child["cliId"], CHILD)
        self.assertEqual(child["folder"], str(self.worktree))
        self.assertTrue(child["available"])

    def test_focused_child_keeps_its_family_and_prefers_the_focused_tab(self):
        sessions = self.config / "sessions"
        sessions.mkdir(parents=True)
        (sessions / "42.json").write_text(json.dumps({"sessionId": CHILD}), encoding="utf-8")
        live = scanner.live_sessions([{"address": "t1", "pid": 42}, {"address": "t2", "pid": 42}], self.config)
        root, = self.families(self.other_project, focused="t1", live=live)
        child, = root["children"]
        self.assertTrue(child["active"])
        self.assertEqual(child["terminal"], "t1")

    def test_unrelated_or_archived_children_are_not_available(self):
        self.record("local_archived", OTHER, self.worktree, parent="local_parent", isArchived=True)
        self.transcript("duplicate-a", CHILD)
        self.transcript("duplicate-b", CHILD)
        self.assertEqual(self.families(self.other_project), [])
        root, = self.families(self.project)
        child, = root["children"]
        self.assertEqual(child["id"], "local_child")
        self.assertFalse(child["available"])


if __name__ == "__main__":
    unittest.main()
