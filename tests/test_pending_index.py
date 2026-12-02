import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock


tool = Path(__file__).resolve().parents[1] / "tools/pending_index.py"
spec = importlib.util.spec_from_file_location("pending_index", tool)
index = importlib.util.module_from_spec(spec)
spec.loader.exec_module(index)
NOW = 1795934400


def pr(n, *, at=NOW, state="OPEN", by="solver", kind="User", labels=(), more=False):
    return {"number": n, "fullDatabaseId": 5000000000+n, "state": state, "title": f"proof: p-{n}", "createdAt": index.utc(NOW - 300),
            "updatedAt": index.utc(at), "headRefOid": f"{n:040x}", "author": {"login": by, "__typename": kind} if by else None,
            "labels": {"nodes": [{"name": name} for name in labels], "pageInfo": {"hasNextPage": more}}}


def page(nodes, after=None):
    return {"nodes": nodes, "pageInfo": {"hasNextPage": after is not None, "endCursor": after}}


class Pages:
    def __init__(self, *expected):
        self.expected = list(expected)
        self.label_reads = []

    def page(self, full, after):
        want, cursor, reply = self.expected.pop(0)
        if (want, cursor) != (full, after):
            raise AssertionError((want, cursor, full, after))
        if isinstance(reply, Exception):
            raise reply
        return reply

    def review_label(self, number):
        self.label_reads.append(number)
        return True


class PendingIndexTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db_path = Path(self.temp.name) / "cache"
        self.output = Path(self.temp.name) / "open_all.jsonl"
        self.db = index.open_index(self.db_path, "example/test")

    def tearDown(self):
        self.db.close()

    def rows(self):
        index.write_rows(self.db, self.output)
        return [json.loads(s) for s in self.output.read_text().splitlines()]

    def test_resume_and_catch_up(self):
        api = Pages((True, None, page([pr(1), pr(2), pr(3)], "p2")),
                    (True, "p2", index.Deferred("budget reserved")))
        with self.assertRaises(index.Deferred):
            index.refresh(self.db, api, NOW)
        self.assertIsNone(index.meta(self.db, "watermark"))
        self.assertEqual(self.rows(), [])
        self.db.close()
        self.db = index.open_index(self.db_path, "example/test")
        api = Pages((True, "p2", page([pr(4, by=None)])),
                    (False, None, page([pr(2, at=NOW+10, state="MERGED"), pr(5, at=NOW+5, kind="Bot", more=True)])))
        index.refresh(self.db, api, NOW+15)
        self.assertFalse(api.expected)
        self.assertEqual(api.label_reads, [5])
        rows = self.rows()
        self.assertEqual([r["number"] for r in rows], [5, 4, 3, 1])
        self.assertEqual(rows[0]["by"], "solver[bot]")
        self.assertEqual(rows[0]["head"], f"{5:040x}")
        self.assertTrue(rows[0]["review"])
        self.assertIsNone(rows[1]["by"])

    def test_changes_at_the_boundary_and_failed_window(self):
        index.refresh(self.db, Pages((True, None, page([pr(1), pr(2)])), (False, None, page([]))), NOW)
        original = self.rows()
        changes = [pr(3, at=NOW-120, by="helper[bot]", kind="Bot", labels=["needs-human-review"], more=True)]
        api = Pages((False, None, page(changes, "p2")), (False, "p2", index.Deferred("503")))
        with self.assertRaises(index.Deferred):
            index.refresh(self.db, api, NOW+900)
        self.assertEqual(index.meta(self.db, "watermark"), str(NOW))
        self.assertEqual(self.rows(), original)

        updated = dict(pr(1, at=NOW-120), title="revised title")
        api = Pages((False, None, page(changes,"p2")),
                    (False, "p2", page([updated, pr(2, at=NOW-120, state="CLOSED"), pr(7, at=NOW-121)], "older")))
        index.refresh(self.db, api, NOW+900)
        self.assertFalse(api.expected)
        self.assertFalse(api.label_reads)
        rows = self.rows()
        self.assertEqual([r["number"] for r in rows], [3, 1])
        self.assertEqual(rows[0]["by"], "helper[bot]")
        self.assertEqual(rows[1]["title"], "revised title")

        api = Pages((False, None, page([pr(2, at=NOW+900), pr(3, at=NOW+900, state="MERGED")])))
        index.refresh(self.db, api, NOW+1800)
        self.assertEqual([r["number"] for r in self.rows()], [2, 1])

    def test_periodic_census_keeps_the_live_feed_during_reconciliation(self):
        index.refresh(self.db, Pages((True, None, page([pr(1), pr(99)])), (False, None, page([]))), NOW)
        later = NOW + 4*3600
        api = Pages((False, None, page([pr(2, at=later)])),
                    (True, None, page([pr(2), pr(1)], "p2")),
                    (True, "p2", index.Deferred("paused")))
        with contextlib.redirect_stderr(io.StringIO()):
            index.refresh(self.db, api, later)
        self.assertEqual([r["number"] for r in self.rows()], [99, 2, 1])
        api = Pages((False, None, page([pr(3, at=later+30)])),
                    (True, "p2", page([])),
                    (False, None, page([pr(3, at=later+30)])))
        index.refresh(self.db, api, later+60)
        self.assertEqual([r["number"] for r in self.rows()], [3, 2, 1])
        self.assertFalse(api.expected)

    def test_simultaneous_openings_keep_github_order(self):
        first = dict(pr(1), fullDatabaseId=5000000002)
        second = dict(pr(2), fullDatabaseId=5000000001)
        index.refresh(self.db, Pages((True, None, page([first, second])), (False, None, page([]))), NOW)
        self.assertEqual([r["number"] for r in self.rows()], [1, 2])

    def test_unfinished_cursor_does_not_advance(self):
        index.refresh(self.db, Pages((True, None, page([pr(1)])), (False, None, page([]))), NOW)
        for malformed in (page([], "more"), {"nodes":[pr(2)],"pageInfo":{"hasNextPage":True,"endCursor":None}}):
            with self.assertRaises(ValueError):
                index.refresh(self.db, Pages((False, None, malformed)), NOW+900)
            self.assertEqual(self.rows()[0]["number"],1)
            self.assertEqual(index.meta(self.db,"watermark"),str(NOW))

    def test_nonstandard_titles_follow_verified_single_file_revisions(self):
        rows = [dict(pr(n), id=str(n), baseRefName="main", title="A new submission") for n in range(1, 9)]
        rows[0]["title"] = "Proof: problem-1"
        rows[1]["baseRefName"] = "other"
        index.refresh(self.db, Pages((True, None, page(rows)), (False, None, page([]))), NOW)
        api = Mock(remaining=1000)
        def files(node_ids):
            reply = []
            for node in node_ids:
                row = rows[int(node)-1]
                path = "statements/id.lean" if node == "4" else "proofs/id.lean"
                if node == "6":
                    path = "notes/id.lean"
                reply.append(dict(row, headRefOid="0"*40 if node == "8" else row["headRefOid"],
                                  changedFiles=2 if node == "5" else 1,
                                  files={"nodes": [{"path":path, "changeType":"MODIFIED" if node in ("3","4") else "ADDED"}]}))
            return reply
        api.files.side_effect = files
        index.refresh_file_titles(self.db, api)
        self.assertEqual(set(api.files.call_args.args[0]), {"3","4","5","6","7","8"})
        self.assertEqual([r["number"] for r in self.rows() if r["title"] == "id"], [7,3])
        api.files.reset_mock()
        index.refresh_file_titles(self.db, api)
        api.files.assert_called_once_with(["8"])

        # Edit the title on one head, revise another and close a third. A stale
        # cached path or an unavailable GitHub lookup must never overwrite these.
        changes = [dict(rows[2], title="proof: renamed"), dict(rows[6], headRefOid="a"*40), dict(rows[3], state="CLOSED")]
        index.refresh(self.db, Pages((False, None, page(changes))), NOW+10)
        api.remaining = 119
        api.files.reset_mock()
        index.refresh_file_titles(self.db, api)
        api.files.assert_not_called()
        api.remaining = 1000
        api.files.side_effect = index.Deferred("file lookup unavailable")
        with contextlib.redirect_stderr(io.StringIO()):
            index.refresh_file_titles(self.db, api)
        published = {r["number"]: r["title"] for r in self.rows()}
        self.assertNotIn(4, published)
        self.assertEqual(published[3], "proof: renamed")
        self.assertEqual(published[7], "A new submission")

    def test_batch_files_follow_the_actual_open_revision(self):
        one = dict(pr(177136), id="first", baseRefName="main", title="[batch] 2 files: title can be truncated")
        two = dict(pr(177480), id="second", baseRefName="main", title="[batch] more files")
        index.refresh(self.db, Pages((True, None, page([one, two])), (False, None, page([]))), NOW)
        actual = [{"path": "statements/mo-486632.lean", "changeType": "ADDED"},
                  {"path": "proofs/oeis-a079853.R1.H1.lean", "changeType": "MODIFIED"}]
        large = [{"path": f"proofs/p-{n}.lean", "changeType": "ADDED"} for n in range(100)]
        excluded = [{"path": "proofs/deleted.lean", "changeType": "DELETED"},
                    {"path": "README.md", "changeType": "MODIFIED"}]
        api = Mock(remaining=1000)
        api.files.side_effect = [
            [dict(one, changedFiles=2, files=page(actual)), dict(two, changedFiles=102, files=page(large, "p2"))],
            [dict(two, changedFiles=102, files=page(excluded))],
        ]
        index.refresh_batch_files(self.db, api)
        records = {row["number"]: row for row in self.rows()}
        self.assertEqual(records[177136]["batchFiles"], [f["path"] for f in actual])
        self.assertEqual(records[177480]["batchFiles"], [f["path"] for f in large])
        api.files.assert_called_with(["second"], 100, "p2")

        # A force-push invalidates the old paths even if the next file lookup is incomplete.
        newer = dict(one, headRefOid="f" * 40)
        index.refresh(self.db, Pages((False, None, page([newer, dict(two, state="CLOSED")]))), NOW+10)
        api.files.side_effect = None
        api.files.return_value = [dict(one, changedFiles=2, files=page(actual))]
        index.refresh_batch_files(self.db, api)
        self.assertEqual([row["number"] for row in self.rows()], [177136])
        self.assertNotIn("batchFiles", self.rows()[0])


if __name__ == "__main__":
    unittest.main()
