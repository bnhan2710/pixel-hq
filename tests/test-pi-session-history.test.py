#!/usr/bin/env python3

import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "mods/company-agents/session-history.py"
SPEC = importlib.util.spec_from_file_location("session_history", SCRIPT)
scanner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(scanner)

SESSION = "10000000-0000-4000-8000-000000000009"
WRITE_LOCK = "lock:\t1: FLOCK  ADVISORY  WRITE 42 08:01:123 0 EOF\n"


class PiSessionHistoryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.project = self.home / "source code"
        self.project.mkdir()
        self.sessions = self.home / ".pi/agent/sessions"

    def write(self, filename, *records):
        path = self.sessions / "encoded-project" / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")
        return path

    def header(self, **fields):
        return {"type": "session", "version": 3, "id": SESSION, "cwd": str(self.project), **fields}

    def test_latest_name_at_tail_and_exact_transcript(self):
        path = self.write("with spaces.jsonl", self.header(),
                          {"type": "session_info", "name": "First name"},
                          {"type": "message", "message": {"role": "assistant", "content": "x" * scanner.READ_BYTES}},
                          {"type": "session_info", "name": "Final name"})
        row, = scanner.pi_rows(self.sessions, {self.project})
        self.assertEqual((row["id"], row["cliId"], row["folder"], row["title"]),
                         (f"pi:{SESSION}", SESSION, str(self.project), "Final name"))
        self.assertEqual((row["piCommand"], row["sessionPath"], row["available"]), ("pi", str(path), True))

    def test_user_prompt_and_project_filter_use_header(self):
        subdir = self.project / "service"
        subdir.mkdir()
        self.write("session.jsonl", self.header(cwd=str(subdir), id="custom-id"),
                   {"type": "message", "message": {"role": "assistant", "content": "Do not use"}},
                   {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "A prompt"}]}})
        self.write("outside.jsonl", self.header(cwd=str(self.home)))
        self.write("relative.jsonl", self.header(cwd="relative"))
        self.write("invalid.jsonl", self.header(id=[]))
        self.write("non-session.jsonl", {"type": "custom", "id": SESSION, "cwd": str(self.project)})
        row, = scanner.pi_rows(self.sessions, {self.project})
        self.assertEqual((row["cliId"], row["title"], row["folder"]), ("custom-id", "A prompt", str(subdir)))

    def test_omp_title_slot_and_legacy_header_title(self):
        path = self.write("recent.jsonl", {"type": "title", "v": 1, "title": "Current name", "pad": "",
                                          "updatedAt": "2026-12-01T12:00:00Z"},
                          self.header(title="Old name", piCommand="from-file"))
        self.write("older.jsonl", self.header(id="legacy", title="Stored title"))
        rows = {row["cliId"]: row for row in scanner.pi_rows(self.sessions, {self.project}, "omp")}
        row = rows[SESSION]
        self.assertEqual((row["provider"], row["id"], row["title"], row["piCommand"], row["sessionPath"]),
                         ("pi", f"pi:omp:{SESSION}", "Current name", "omp", str(path)))
        self.assertEqual(rows["legacy"]["title"], "Stored title")

    def test_invalid_cwd_does_not_hide_valid_siblings(self):
        loop = self.project / "loop"
        loop.symlink_to(loop)
        self.write("broken.jsonl", self.header(cwd=str(loop)))
        self.write("null.jsonl", self.header(cwd=str(self.project) + "\0broken"))
        self.write("valid.jsonl", self.header())
        row, = scanner.pi_rows(self.sessions, {self.project})
        self.assertEqual(row["cliId"], SESSION)

    def test_deleted_cwd_under_symlinked_parent_is_unavailable(self):
        alias = self.home / "alias"
        alias.symlink_to(self.project, target_is_directory=True)
        deleted = alias / "deleted"
        self.write("deleted.jsonl", self.header(cwd=str(deleted)))
        row, = scanner.pi_rows(self.sessions, {self.project})
        self.assertEqual(row["folder"], str(deleted))
        self.assertFalse(row["available"])

    def test_xdg_omp_history(self):
        data = self.home / "xdg-data"
        self.sessions = data / "omp/sessions"
        self.write("omp.jsonl", self.header())
        with patch.dict("os.environ", {"XDG_DATA_HOME": str(data)}, clear=True):
            row, = scanner.load_sessions({"folders": [str(self.project)]}, self.home)
        self.assertEqual((row["piCommand"], row["id"]), ("omp", f"pi:omp:{SESSION}"))

    @patch.object(scanner.sys, "platform", "darwin")
    def test_plain_terminal_requires_writable_transcript_or_held_omp_lock(self):
        transcript = self.write("session.jsonl", self.header())
        lock_dir = self.home / ".omp/run/session-owners"
        lock = lock_dir / SESSION
        # lsof's NUL-terminated field format separates file records with newlines.
        def fd(path, access="u", lock_mode=" "):
            return f"f3\0a{access}\0l{lock_mode}\0n{path}\0\n"

        for command, records, visible in (
            ("pi", fd(transcript, "w"), True), ("pi", fd(transcript, "r"), False),
            ("omp", fd(lock, lock_mode="W"), True), ("omp", fd(lock), False),
            ("omp", fd(lock, lock_mode="W") + fd(lock_dir / "other", lock_mode="W"), False),
            ("omp", fd(self.project / "session-owners" / SESSION, lock_mode="W"), False),
        ):
            with self.subTest(command=command, records=records):
                row, = scanner.pi_rows(self.sessions, {self.project}, command)
                terminal = {"address": "t1", "provider": command, "pid": 42, "argv": [command]}
                with patch("subprocess.run") as run, patch.dict("os.environ", {}, clear=True):
                    run.return_value.stdout = f"p42\0\n{records}"
                    run.return_value.returncode = 0
                    live = scanner.running_sessions([terminal], [row], self.home, None, self.home, self.home)
                self.assertEqual(live, {row["id"]: "t1"} if visible else {})

    def running(self, command, pid, home):
        row, = scanner.pi_rows(self.sessions, {self.project}, command)
        terminal = {"address": "t1", "provider": command, "pid": pid, "argv": [command]}
        with patch.object(scanner.subprocess, "run") as run:
            live = scanner.running_sessions([terminal], [row], home, None, home, home)
            run.assert_not_called()
        return live.get(row["id"])

    def proc_fds(self, pid, files):
        folder = self.home / "proc" / str(pid)
        (folder / "fd").mkdir(parents=True)
        (folder / "fdinfo").mkdir()
        for fd, (target, info) in enumerate(files):
            (folder / "fd" / str(fd)).symlink_to(target)
            if info is not None:
                (folder / "fdinfo" / str(fd)).write_bytes(info if isinstance(info, bytes) else info.encode())
        return folder

    @patch.object(scanner.sys, "platform", "linux")
    @patch.dict(os.environ, {"XDG_STATE_HOME": ""})
    def test_linux_writable_transcripts_and_whole_file_owner_locks(self):
        transcript = self.write("pi session.jsonl", self.header())
        alias = self.home / "alias"
        alias.symlink_to(self.home, target_is_directory=True)
        owners = self.home / ".omp/run/session-owners"
        lock = owners / SESSION
        read = "flags:\t0100000\n"
        write = "flags:\t0100001\n"
        held = read + WRITE_LOCK
        cases = [
            ("pi", [(transcript, write)], True),
            ("pi", [(transcript, "flags:\t0100002")], True),
            ("pi", [(transcript, "flags:\t0100012\n")], True),
            ("pi", [(transcript, read)], False),
            ("pi", [(transcript, "flags: 0100003")], False),
            ("pi", [(transcript, "flags: 0081")], False),
            ("pi", [(transcript, None), (transcript, write)], True),
            ("pi", [(transcript, b"\xff"), (transcript, write)], True),
            ("omp", [(transcript, write)], True),
            ("omp", [(lock, held)], True),
            ("omp", [(lock, held.replace("FLOCK", "POSIX"))], True),
            ("omp", [(lock, held.replace("FLOCK", "OFDLCK"))], True),
            ("omp", [(lock, held.replace("WRITE", "READ") + WRITE_LOCK)], True),
            ("omp", [(lock, held.replace("WRITE", "READ"))], False),
            ("omp", [(lock, write)], False),
            ("omp", [(lock, held.replace("0 EOF", "0 3"))], False),
            ("omp", [(lock, held.replace("0 EOF", "1 EOF"))], False),
            ("omp", [(lock, held.replace("FLOCK", "LEASE"))], False),
            ("omp", [(lock, held.replace("FLOCK", "-> FLOCK"))], False),
            ("omp", [(lock, held), (owners / "unknown", held)], False),
            ("omp", [(lock, held), (owners / "old (deleted)", held)], True),
            ("omp", [(self.project / SESSION, held)], False),
            ("omp", [(lock, "lock: 1: POSIX")], False),
            ("omp", [(lock, held.replace(" EOF", ""))], False),
            ("omp", [(lock, None)], False),
        ]
        for pid, (command, files, visible) in enumerate(cases, 1):
            with self.subTest(command=command, files=files), patch.object(scanner, "PROC_ROOT", self.home / "proc"):
                self.proc_fds(pid, files)
                self.assertEqual(self.running(command, pid, alias), "t1" if visible else None)

    @patch.object(scanner.sys, "platform", "linux")
    @patch.dict(os.environ, {"XDG_STATE_HOME": ""})
    def test_linux_skips_closed_fds_and_rechecks_the_target_after_reading_fdinfo(self):
        transcript = self.write("session.jsonl", self.header())
        lock = self.home / ".omp/run/session-owners" / SESSION
        modes = scanner.proc_fd_modes
        readlink = os.readlink

        def close_first_fd(path, *args, **kwargs):
            nonlocal closed
            if not closed and Path(path).parent == fd_dir:
                closed = True
                raise FileNotFoundError(path)
            return readlink(path, *args, **kwargs)

        def reuse(path):
            fd = path.parent.parent / "fd" / path.name
            fd.unlink()
            if path.name == "0":
                fd.symlink_to(self.home / "other.log")
            return modes(path)

        for pid, command, target, info in ((42, "pi", transcript, "flags: 01"), (43, "omp", lock, WRITE_LOCK)):
            with self.subTest(command=command), patch.object(scanner, "PROC_ROOT", self.home / "proc"):
                fd_dir = self.proc_fds(pid, [(target, info), (target, info)]) / "fd"
                closed = False
                with patch.object(os, "readlink", close_first_fd):
                    self.assertEqual(self.running(command, pid, self.home), "t1")
                self.assertTrue(closed)
                with patch.object(scanner, "proc_fd_modes", reuse):
                    self.assertIsNone(self.running(command, pid, self.home))

    @patch.object(scanner.sys, "platform", "linux")
    @patch.dict(os.environ, {"XDG_STATE_HOME": ""})
    def test_linux_ignores_modes_from_another_inode_at_the_same_fd(self):
        transcript = self.write("session.jsonl", self.header())
        lock = self.home / ".omp/run/session-owners" / SESSION
        lock.parent.mkdir(parents=True)
        lock.touch()
        other = self.home / "other.log"
        other.touch()
        for pid, command, target, mode in ((42, "pi", transcript, "flags: 01\n"), (43, "omp", lock, WRITE_LOCK)):
            folder = self.proc_fds(pid, [(target, None)])
            for inode, expected in ((target.stat().st_ino, "t1"), (other.stat().st_ino, None), ("bad", None)):
                with self.subTest(command=command, inode=inode), patch.object(scanner, "PROC_ROOT", folder.parent):
                    (folder / "fdinfo/0").write_text(f"{mode}ino: {inode}\n")
                    self.assertEqual(self.running(command, pid, self.home), expected)

    @patch.object(scanner.sys, "platform", "linux")
    def test_linux_omp_reads_fdinfo_only_for_candidates_under_symlinked_state_home(self):
        self.write("session.jsonl", self.header())
        owners = self.home / "state/omp/run/session-owners"
        owners.mkdir(parents=True)
        alias = self.home / "alias"
        alias.symlink_to(self.home / "state", target_is_directory=True)
        folder = self.proc_fds(42, [(owners / SESSION, WRITE_LOCK), (self.project / SESSION, WRITE_LOCK),
                                    (owners / "old (deleted)", WRITE_LOCK)])
        with patch.object(scanner, "PROC_ROOT", folder.parent), patch.dict(os.environ, {"XDG_STATE_HOME": str(alias)}):
            self.assertEqual(self.running("omp", 42, self.home), "t1")
            with patch.object(Path, "read_text", autospec=True, side_effect=PermissionError) as read_info:
                self.assertIsNone(self.running("omp", 42, self.home))
                self.assertEqual([call.args[0] for call in read_info.call_args_list], [folder / "fdinfo/0"])

    if sys.platform.startswith("linux"):
        @patch.dict(os.environ, {"XDG_STATE_HOME": ""})
        def test_linux_proc_reports_real_access_modes_and_flocks(self):
            import fcntl

            transcript = self.write("session.jsonl", self.header())
            with transcript.open("r"):
                self.assertIsNone(self.running("pi", os.getpid(), self.home))
            with transcript.open("a"):
                self.assertEqual(self.running("pi", os.getpid(), self.home), "t1")

            lock = self.home / ".omp/run/session-owners" / SESSION
            lock.parent.mkdir(parents=True)
            lock.touch()
            with lock.open("r") as file:
                fcntl.flock(file, fcntl.LOCK_EX)
                self.assertEqual(self.running("omp", os.getpid(), self.home), "t1")
                fcntl.flock(file, fcntl.LOCK_SH)
                self.assertIsNone(self.running("omp", os.getpid(), self.home))


if __name__ == "__main__":
    unittest.main()
