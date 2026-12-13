"""All home directories and files here are synthetic."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN / "src"))
import folders

CLI = PLUGIN / "src/folder-grants.py"
DENIED = (ValueError, OSError, StopIteration, KeyError, IndexError)


class Folders(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.root = self.home / "Documents/Notes"
        self.sub = self.root / "More"
        self.sub.mkdir(parents=True)
        self.alias = self.home / "Alias"
        self.alias.symlink_to(self.root)
        self.cli("add-folder", self.alias, "--agent", "alpha", "--write")
        self.assertEqual(self.cli("list"), [{"agent": "alpha", "path": str(self.root), "mode": "write"}])
        self.other = self.home / "Other"
        self.other.mkdir()
        (self.other / "test.txt").write_text("other")

    def cli(self, *args):
        return json.loads(subprocess.check_output(
            [sys.executable, "-IB", CLI, *args], env={"HOME": str(self.home)}, stderr=subprocess.PIPE))

    def call(self, tool, path="", confirm=lambda: None, agent="alpha", **args):
        return folders.operate(self.home, agent, "folder_" + tool,
                               dict(args, id=str(self.root), path=path), confirm)

    def test_agent_modes_and_live_updates(self):
        with self.assertRaises(DENIED):
            self.call("list", agent="bravo")
        self.cli("add-folder", self.root, "--agent", "bravo", "--agent", "charlie")
        self.call("create", "More/.hidden.txt", text="data")
        for agent in ("bravo", "charlie"):
            self.assertEqual(self.call("read", "More/.hidden.txt", agent=agent)["text"], "data")
            with self.assertRaises(DENIED):
                self.call("create", "oops", text="data", agent=agent)
        self.cli("remove", self.root, "--agent", "bravo")
        with self.assertRaises(DENIED):
            self.call("list", agent="bravo")
        self.cli("add-folder", self.root, "--agent", "alpha")
        with self.assertRaises(DENIED):
            self.call("create", "oops", text="data")
        with self.assertRaises(subprocess.CalledProcessError):
            self.cli("add-folder", self.sub, "--agent", "alpha")

    def test_wildcard_grants_are_additive_and_live(self):
        self.cli("add-folder", self.root, "--agent", "*")
        self.call("create", "a", text="data")
        self.assertEqual(self.call("read", "a", agent="bravo")["text"], "data")
        with self.assertRaises(DENIED):
            self.call("edit", "a", agent="bravo", text="denied")
        self.cli("add-folder", self.root, "--agent", "alpha")
        self.cli("add-folder", self.root, "--agent", "*", "--write")
        self.call("edit", "a", text="updated")
        self.cli("remove", self.root, "--agent", "*")
        with self.assertRaises(DENIED):
            self.call("read", "a", agent="bravo")
        self.assertEqual(self.call("read", "a")["text"], "updated")
        with self.assertRaises(DENIED):
            self.call("edit", "a", text="denied")

    def test_device_change(self):
        self.call("create", "test", text="data")
        def remount(stat):
            def changed(*args, **kwargs):
                info = list(stat(*args, **kwargs))
                info[2] += 1
                return os.stat_result(info)
            return changed
        with patch.object(os, "stat", remount(os.stat)), patch.object(os, "fstat", remount(os.fstat)):
            self.assertEqual(self.call("read", "test")["text"], "data")
            self.call("edit", "test", text="new")

    def test_exact_bytes_and_saved_edits(self):
        text = "\ufeff[D]Café\r\nSecond\r\n"
        path = "More/Fresh note.txt"
        created = self.call("create", path, text=text)
        original = (self.root / path).read_bytes()
        self.assertEqual(original, text.encode())
        self.assertEqual(self.call("read", path), {"text": text, "sha256": created["sha256"]})
        with self.assertRaises(FileExistsError):
            self.call("create", path, text="again")
        updated = text.replace("Café", "New")
        saved = self.call("edit", path, text=updated)
        backup = self.home / folders.STATE / saved["backup"]
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        self.assertEqual(backup.read_bytes(), original)
        self.assertEqual((self.root / path).read_bytes(), updated.encode())
        self.call("edit", path, text=backup.read_bytes().decode())
        self.assertEqual((self.root / path).read_bytes(), original)
        self.assertEqual(backup.read_bytes(), updated.encode())
        self.assertEqual(len(list(backup.parent.glob("*.bak"))), 1)

    def test_binary_and_outside_denial(self):
        data = b"\x89PNG\x00"
        encoded = base64.b64encode(data).decode()
        self.call("create", "photo.png", base64=encoded)
        self.assertIn("photo.png", self.call("list")["entries"])
        self.assertEqual(self.call("read", "photo.png")["base64"], encoded)
        saved = self.call("edit", "photo.png", base64="AAE=")
        self.assertEqual((self.root / "photo.png").read_bytes(), b"\x00\x01")
        self.assertEqual((self.home / folders.STATE / saved["backup"]).read_bytes(), data)
        (self.root / "link").symlink_to(self.other / "test.txt")
        for path in ("link", "../photo.png", "absent.png"):
            with self.assertRaises(DENIED):
                self.call("edit", path, base64=encoded)
        self.assertEqual((self.other / "test.txt").read_text(), "other")
        with self.assertRaises(DENIED):
            self.call("edit", "photo.png", base64=base64.b64encode(b"x" * (folders.FILE_LIMIT + 1)).decode())

    def test_deny_ambiguous_or_sensitive_paths(self):
        for path in ["../test.txt", "More/../test.txt", "More//test.txt", "/tmp/f.txt", "f.txt/",
                     ".ssh/key", ".OPENCLAW/config", "Keychains/key", ".agent-fs-guard/folders.json",
                     ".env", "secrets/x", "credentials/a", "x\x00", "t\u202e.txt"]:
            with self.subTest(path=path), self.assertRaises(DENIED):
                self.call("create", path, text="no")
        for path in [self.home, self.home / ".agent-fs-guard", self.home / "Library/Keychains",
                     self.home / "agents/alpha", self.home / ".ssh", self.home / ".openclaw"]:
            path.mkdir(exist_ok=True, parents=True)
            with self.assertRaises(subprocess.CalledProcessError):
                self.cli("add-folder", path, "--agent", "alpha")
        self.alias.unlink()
        self.alias.symlink_to(self.home / ".openclaw")
        with self.assertRaises(subprocess.CalledProcessError):
            self.cli("add-folder", self.alias, "--agent", "alpha")
        hidden = self.home / ".photos"
        hidden.mkdir()
        self.cli("add-folder", hidden, "--agent", "alpha")

    def test_links_special_files_and_bad_encoding(self):
        target = self.other / "test.txt"
        (self.root / "jump").symlink_to(self.other)
        (self.root / "link.txt").symlink_to(target)
        (self.root / "missing.txt").symlink_to(self.other / "missing.txt")
        os.link(target, self.root / "shared.txt")
        os.mkfifo(self.root / "pipe.txt")
        (self.root / "large.txt").write_bytes(b"x" * (folders.FILE_LIMIT + 1))
        for name in ["jump/test.txt", "link.txt", "shared.txt", "missing.txt", "pipe.txt", "large.txt"]:
            with self.subTest(name=name), self.assertRaises(DENIED):
                self.call("read", name)
            with self.assertRaises(DENIED):
                self.call("create", name, text="no")
        self.assertEqual(self.call("list"), {"entries": ["More/"]})
        for payload in [b"abc\x00", b"\xff\xfeab", b"\xc0\x80"]:
            (self.root / "bad.txt").write_bytes(payload)
            self.assertEqual(base64.b64decode(self.call("read", "bad.txt")["base64"]), payload)
        self.assertEqual(target.read_text(), "other")
        self.assertFalse((self.other / "missing.txt").exists())

    def test_replacement_and_concurrent_create(self):
        def race():
            (self.root / "race.txt").write_text("other writer")
        with self.assertRaises(FileExistsError):
            self.call("create", "race.txt", confirm=race, text="ours")
        self.assertEqual((self.root / "race.txt").read_text(), "other writer")
        self.root.rename(self.home / "old")
        self.root.mkdir()
        self.assertEqual(self.call("list"), {"entries": []})
        self.root.rmdir()
        self.root.symlink_to(self.other)
        with self.assertRaises(DENIED):
            self.call("read", "test.txt")

    def test_directory_swap_during_authorization(self):
        def swap():
            self.sub.rename(self.other / "moved")
            self.sub.symlink_to(self.other)
        with self.assertRaises(DENIED):
            self.call("create", "More/new.txt", text="ours", confirm=swap)
        self.assertEqual(list(self.other.rglob("new.txt")), [])

    def test_registry_is_private_and_fail_closed(self):
        state = self.home / folders.STATE / folders.REGISTRY
        state.chmod(0o644)
        with self.assertRaises(DENIED):
            self.call("list")
        state.chmod(0o600)
        state.write_text("{}")
        with self.assertRaises(DENIED):
            self.call("list")
        state.rename(self.home / "moved")
        state.symlink_to(self.home / "moved")
        with self.assertRaises(DENIED):
            self.call("list")

    def test_byte_limits(self):
        text = "a" * folders.FILE_LIMIT
        self.call("create", "max", text=text)
        self.assertEqual(self.call("read", "max")["text"], text)
        with self.assertRaises(DENIED):
            self.call("edit", "max", text=text + "a")
        message = json.dumps(dict(tool="folder_grants", agent="alpha", args={})).encode()
        for extra in [0, 1]:
            data = message.ljust(2 * folders.FILE_LIMIT + extra) + b"\n"
            output = subprocess.check_output([sys.executable, "-IB", folders.__file__],
                                             input=data, env={"HOME": str(self.home)})
            self.assertIn("error" if extra else "grants", json.loads(output))

    def test_bad_registry_and_protected_names(self):
        for name in ["tokens.json", "cache.sqlite", "config.db", "auth-profiles.json", "openclaw.json"]:
            with self.assertRaises(DENIED):
                self.call("create", name, text="no")
        state = self.home / folders.STATE
        state.chmod(0o755)
        with self.assertRaises(DENIED):
            self.call("list")
        state.chmod(0o700)
        for invalid in ["[", '[{"agent":"*"}]', json.dumps([{"agent":"*", "path":str(self.root), "mode":"admin"}])]:
            (state / folders.REGISTRY).write_text(invalid)
            with self.assertRaises(DENIED):
                self.call("list")

    def test_edit_rechecks_target_after_authorization(self):
        target = self.root / "page"
        target.write_text("original")

        def swap():
            target.unlink()
            target.symlink_to(self.other / "test.txt")

        with self.assertRaises(DENIED):
            self.call("edit", "page", text="new", confirm=swap)
        self.assertTrue(target.is_symlink())
        self.assertEqual(target.read_text(), "other")
        self.assertEqual(list(self.root.glob(".guard-*")), [])
        self.assertEqual(list((self.home / folders.STATE).iterdir()), [self.home / folders.STATE / folders.REGISTRY])
