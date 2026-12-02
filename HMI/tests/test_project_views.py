"""File and Git previews exercised through their public request dispatcher."""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from urllib.parse import urlencode

MODULE = Path(__file__).resolve().parents[1] / "prototype" / "project_views.py"
spec = importlib.util.spec_from_file_location("project_views", MODULE)
views = importlib.util.module_from_spec(spec)
spec.loader.exec_module(views)


class Handler:
    def send_json(self, status, payload):
        self.status, self.payload = status, payload


class ProjectViews(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "project"
        self.root.mkdir()
        self.workspace = self.root

    def request(self, route, path=None, status=200, query=None):
        handler = Handler()
        if query is None:
            query = "" if path is None else urlencode({"path": path})
        self.assertTrue(views.handle_project_get(handler, "/api/project/" + route, query, self.workspace))
        self.assertEqual(handler.status, status, repr(handler.payload)[:220])
        return handler.payload

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
                              cwd=self.root, check=True, capture_output=True).stdout

    def init_git(self):
        self.git("init", "-q", "-b", "main")

    def test_tree_and_file_boundaries(self):
        (self.root / "Zdir").mkdir()
        (self.root / "Zdir/温度.txt").write_text("剖面\n")
        (self.root / "a.txt").write_bytes(b"\xef\xbb\xbfhello\n")
        for name in (".env", "private.pem", "credentials.json"):
            (self.root / name).write_text("private")
        (self.root / ".codex").mkdir()
        (self.root / ".codex/history").write_text("private")
        outside = self.root.parent / "outside"
        outside.mkdir()
        (outside / "file").write_text("outside private value")
        (self.root / "out").symlink_to(outside)
        (self.root / "shortcut").symlink_to(outside / "file")
        result = self.request("tree")
        self.assertEqual(result["entries"], [{"name":"Zdir", "path":"Zdir", "type":"directory"},
                                             {"name":"a.txt", "path":"a.txt", "type":"file"}])
        self.assertFalse(result["truncated"])
        self.assertEqual(self.request("tree", "Zdir")["entries"][0]["path"], "Zdir/温度.txt")
        self.assertEqual(self.request("file", "a.txt"), {"path":"a.txt", "text":"hello\n", "truncated":False})
        self.assertEqual(self.request("file", "Zdir/温度.txt")["text"], "剖面\n")
        for path, code in [("../outside/file",400), ("/tmp",400), ("Zdir/./温度.txt",400), ("",400),
                           ("z\\win",403), ("a\n",403), (".git/config",403), (".env",403), ("private.pem",403),
                           ("credentials.json",403), (".codex/history",403), ("shortcut",403), ("out/file",404)]:
            with self.subTest(path=path):
                self.assertIn("error", self.request("file", path, status=code))
        self.request("file", query="path=a&path=b", status=400)
        self.request("tree", query="path=abc%FF", status=400)
        self.request("changes", query="path=a", status=400)
        self.assertFalse(views.handle_project_get(Handler(), "/api/project/missing", "", self.workspace))

    def test_limits_and_nonrepo(self):
        (self.root / "data.bin").write_bytes(b"abc\x00def")
        (self.root / "large.txt").write_bytes(b"A" * (views.MAX_TEXT - 2) + "水".encode() * 2)
        self.request("file", "data.bin", status=415)
        item = self.request("file", "large.txt")
        self.assertTrue(item["truncated"])
        self.assertEqual(item["text"], "A" * (views.MAX_TEXT - 2))
        for index in range(views.MAX_ENTRIES):
            (self.root / str(index)).touch()
        tree = self.request("tree")
        self.assertTrue(tree["truncated"])
        self.assertEqual(len(tree["entries"]), views.MAX_ENTRIES)
        self.assertEqual(self.request("changes"), {"branch":None, "entries":[], "truncated":False})
        self.request("diff", "large.txt", status=409)

    def test_git_staged_unstaged_added_and_deleted(self):
        self.init_git()
        for name in ("model.py", "old.txt", ".env"):
            (self.root / name).write_text("original\n")
        self.git("add", ".")
        first = self.request("changes")
        self.assertEqual(first["branch"], "main")
        self.assertEqual({e["path"] for e in first["entries"]}, {"model.py", "old.txt"})
        self.assertIn("+original", self.request("diff", "model.py")["text"])
        self.git("commit", "-qm", "initial")
        (self.root / "model.py").write_text("indexed\n")
        self.git("add", "model.py")
        (self.root / "model.py").write_text("original\n")
        (self.root / "old.txt").unlink()
        (self.root / "新.csv").write_text("one\ntwo")
        (self.root / "empty").touch(mode=0o755)
        result = self.request("changes")
        self.assertEqual({e["path"]:e["status"] for e in result["entries"]},
                         {"model.py":"MM", "old.txt":" D", "新.csv":"??", "empty":"??"})
        patch = self.request("diff", "model.py")["text"]
        self.assertLess(patch.index("暂存区"), patch.index("工作区"))
        self.assertIn("+indexed", patch)
        self.assertIn("-indexed", patch)
        self.assertIn("-original", self.request("diff", "old.txt")["text"])
        new = self.request("diff", "新.csv")["text"]
        self.assertIn("+one\n+two\n", new)
        self.assertIn("No newline", new)
        self.assertIn("new file mode 100755", self.request("diff", "empty")["text"])
        self.request("diff", "nonexistent", status=404)
        self.git("checkout", "--detach", "-q")
        self.assertEqual(self.request("changes")["branch"], self.git("rev-parse", "--short", "HEAD").decode().strip())

    def test_git_scoped_to_nested_workspace_binary_and_links(self):
        self.init_git()
        (self.root / "area").mkdir()
        (self.root / "sibling.txt").write_text("sibling\n")
        (self.root / "area" / "-α.txt").write_text("local\n")
        (self.root / "area" / "binary").write_bytes(b"one\0")
        (self.root / "area" / "link").symlink_to(self.root / "sibling.txt")
        (self.root / "area" / ".gitignore").write_text("ignored\n")
        self.git("add", ".")
        self.git("commit", "-qm", "initial")
        self.workspace = self.root / "area"
        (self.root / "sibling.txt").write_text("private sibling change\n")
        (self.workspace / "-α.txt").write_text("after\n")
        (self.workspace / "binary").write_bytes(b"two\0")
        (self.workspace / "link").unlink()
        (self.workspace / "ignored").write_text("ignored change\n")
        changes = self.request("changes")["entries"]
        self.assertEqual({e["path"] for e in changes}, {"-α.txt", "binary"})
        patch = self.request("diff", "-α.txt")
        self.assertIn("+after", patch["text"])
        self.assertNotIn("sibling", patch["text"])
        self.assertNotIn("area/", patch["text"])
        self.request("diff", "binary", status=415)
        self.request("diff", "link", status=403)
        self.request("diff", "../sibling.txt", status=400)
        self.assertEqual(self.request("diff", "ignored")["text"], "")

    def test_git_previews_run_without_repository_clean_filter(self):
        self.init_git()
        (self.root / ".gitattributes").write_text("*.txt filter=hmi\n")
        (self.root / "item.txt").write_text("first\n")
        self.git("add", ".")
        self.git("commit", "-qm", "initial")
        self.git("config", "filter.hmi.clean", "false")
        self.git("config", "filter.hmi.required", "true")
        (self.root / "item.txt").write_text("second\n")
        self.assertIn({"path":"item.txt", "status":" M"}, self.request("changes")["entries"])
        self.assertIn("+second", self.request("diff", "item.txt")["text"])

    def test_untracked_large_and_binary(self):
        self.init_git()
        (self.root / "new.txt").write_text("A" * (2 * views.MAX_TEXT))
        (self.root / "img").write_bytes(b"BO\x01")
        patch = self.request("diff", "new.txt")
        self.assertTrue(patch["truncated"])
        self.assertLessEqual(len(patch["text"].encode()), views.MAX_TEXT)
        self.request("diff", "img", status=415)


if __name__ == "__main__":
    unittest.main()
