"""Build the contributor feed from a complete open-PR census and subsequent GitHub changes."""

import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


FILE_PATH = re.compile(r"(proofs|reductions|statements)/([A-Za-z0-9_.'-]{1,200})\.lean")


def submission_file(file):
    match = FILE_PATH.fullmatch(file["path"])
    if match and (file["changeType"] == "ADDED" or (match[1] == "proofs" and file["changeType"] == "MODIFIED")):
        return match
    return None


def utc(second):
    return datetime.fromtimestamp(second, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Deferred(RuntimeError):
    """A later pass can continue after the API or time budget recovers."""


class GitHub:
    def __init__(self, repo, root):
        self.repo = repo
        self.root = root
        self.remaining = 0

    def request(self, *args, body=None, timeout=95, attempts=2):
        for attempt in range(attempts):
            if (self.root / "budget_low").exists():
                raise Deferred("merger API budget reserved")
            # Use the same shell function and current App token as the merger.
            p = subprocess.run(["bash", "-c", 'gh "$@"', "_", "api", *args], input=body,
                               capture_output=True, text=True, timeout=timeout)
            if p.returncode == 0:
                return json.loads(p.stdout)
            if attempt + 1 == attempts or not any(s in p.stderr.lower() for s in ("http 502", "http 503", "http 504", "timed out")):
                break
            time.sleep(5)
        raise Deferred("incomplete GitHub read")

    def page(self, full, after):
        order = "states:OPEN,orderBy:{field:CREATED_AT,direction:DESC}" if full else "orderBy:{field:UPDATED_AT,direction:DESC}"
        query = """query($owner:String!, $repo:String!, $after:String){
           repository(owner:$owner,name:$repo){pullRequests(first:100,after:$after,ORDER){
             nodes{number fullDatabaseId state title headRefOid createdAt updatedAt author{login __typename}
                   id baseRefName labels(first:100){nodes{name} pageInfo{hasNextPage}}}
             pageInfo{endCursor hasNextPage}}} rateLimit{remaining}}""".replace("ORDER", order, 1)
        owner, name = self.repo.split("/")
        result = self.request("graphql", "--input", "-", body=json.dumps(
            {"query": query, "variables": {"owner": owner, "repo": name, "after": after}}))
        if result.get("errors") or result["data"]["rateLimit"]["remaining"] < 120:
            raise Deferred("partial page or low GraphQL budget")
        self.remaining = result["data"]["rateLimit"]["remaining"]
        return result["data"]["repository"]["pullRequests"]

    def files(self, node_ids, limit=1, after=None):
        query = """query($ids:[ID!]!,$limit:Int!,$after:String){nodes(ids:$ids){... on PullRequest{
          id number state baseRefName headRefOid changedFiles
          files(first:$limit,after:$after){nodes{path changeType} pageInfo{hasNextPage endCursor}}
        }} rateLimit{remaining}}"""
        result = self.request("graphql", "--input", "-", timeout=8, attempts=1, body=json.dumps(
            {"query": query, "variables": {"ids": node_ids, "limit": limit, "after": after}}))
        if result.get("errors"):
            raise Deferred("partial file lookup")
        self.remaining = result["data"]["rateLimit"]["remaining"]
        return result["data"]["nodes"]

    def review_label(self, number):
        return self.request(f"repos/{self.repo}/pulls/{number}", "--jq",
                            'any(.labels[]; .name == "needs-human-review")')


def meta(db, name):
    row = db.execute("SELECT value FROM meta WHERE name=?", (name,)).fetchone()
    return row[0] if row else None


def put(db, name, value):
    db.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (name, value))


def open_index(path, repo):
    db = sqlite3.connect(path)
    with db:
        db.execute("CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY, value TEXT NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS file_titles(pr INTEGER PRIMARY KEY, head TEXT NOT NULL, problem TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS batch_files(pr INTEGER PRIMARY KEY, head TEXT NOT NULL, paths TEXT NOT NULL)")
        for table in ("live", "census"):
            db.execute(f"CREATE TABLE IF NOT EXISTS {table}(pr INTEGER PRIMARY KEY, created TEXT NOT NULL, github_id INTEGER NOT NULL, body TEXT NOT NULL)")
        if meta(db, "repo") not in (None, repo):
            raise ValueError("index belongs to another repository")
        put(db, "repo", repo)
    return db


def apply_page(db, table, api, page, cutoff=None):
    nodes = page["nodes"]
    info = page["pageInfo"]
    if not isinstance(nodes, list) or not isinstance(info["hasNextPage"], bool):
        raise ValueError("missing GitHub page")
    next_cursor = info["endCursor"] if info["hasNextPage"] else None
    if info["hasNextPage"] and (not nodes or not isinstance(next_cursor, str) or not next_cursor):
        raise ValueError("unfinished GitHub cursor")

    for row in nodes:
        if cutoff and row["updatedAt"] < cutoff:
            # GitHub orders this connection by descending update time. Include all ties.
            return None
        n = row["number"]
        if row["state"] in ("CLOSED", "MERGED"):
            db.execute(f"DELETE FROM {table} WHERE pr=?", (n,))
            continue
        if row["state"] != "OPEN":
            raise ValueError("unknown pull request state")
        author = row["author"] or {}
        by = author.get("login")
        if author.get("__typename") == "Bot" and by and not by.endswith("[bot]"):
            by += "[bot]"
        labels = row["labels"]
        review = any(label["name"] == "needs-human-review" for label in labels["nodes"])
        more = labels["pageInfo"]["hasNextPage"]
        if more and not review:
            review = api.review_label(n)
            if not isinstance(review, bool):
                raise ValueError("incomplete GitHub labels")
        record = {"number": n, "title": row["title"], "created_at": row["createdAt"], "head": row.get("headRefOid"), "by": by,
                  "review": review, "moreLabels": more}
        # The site already understands ordinary titles. Only the others need a file lookup.
        title_id = re.sub(r"^(proof|disproof|statement|reduction|reduce|step|formalize|Proof)\s*:\s*", "", row["title"]).strip()
        if row.get("baseRefName") == "main" and row.get("id") and record["head"] and not re.fullmatch(r"[A-Za-z0-9_.'-]{1,200}", title_id):
            record["file_node"] = row["id"]
        db.execute(f"INSERT OR REPLACE INTO {table} VALUES (?,?,?,?)",
                   (n, row["createdAt"], int(row["fullDatabaseId"]), json.dumps(record, separators=(",", ":"), ensure_ascii=False)))
    return next_cursor


def advance_census(db, api, now, deadline):
    started = meta(db, "census_start")
    if not started or now - int(started) > 7200:
        with db:
            db.execute("DELETE FROM census")
            put(db, "census_start", now)
            put(db, "census_cursor", "")
    cursor = meta(db, "census_cursor")
    seen = {cursor}
    while cursor != "complete" and time.monotonic() < deadline:
        page = api.page(True, cursor or None)
        with db:
            after = apply_page(db, "census", api, page)
            if after is not None and after in seen:
                raise ValueError("repeated GitHub cursor")
            seen.add(after)
            cursor = after or "complete"
            put(db, "census_cursor", cursor)
    return cursor == "complete"


def apply_changes(db, api, table, watermark, seconds):
    cutoff = utc(watermark - 120)
    deadline = time.monotonic() + seconds
    cursor = None
    cursors = set()
    while time.monotonic() < deadline:
        cursor = apply_page(db, table, api, api.page(False, cursor), cutoff)
        if cursor is None:
            return
        if cursor in cursors:
            raise ValueError("repeated GitHub cursor")
        cursors.add(cursor)
    raise Deferred("unfinished update window")


def refresh(db, api, now, full_seconds=420, delta_seconds=420):
    last_full = meta(db, "full_at")
    if last_full:
        with db:
            apply_changes(db, api, "live", int(meta(db, "watermark")), delta_seconds)
            put(db, "watermark", now)
        if now - int(last_full) < 4 * 3600:
            return

    # A full reconciliation has its own table. If it takes several passes,
    # the complete live index can still be published between them.
    try:
        if not advance_census(db, api, now, time.monotonic() + full_seconds):
            raise Deferred("initial census will resume on the next pass")
        with db:
            apply_changes(db, api, "census", int(meta(db, "census_start")), delta_seconds)
            db.execute("DELETE FROM live")
            db.execute("INSERT INTO live SELECT * FROM census")
            db.execute("DELETE FROM census")
            db.execute("DELETE FROM meta WHERE name IN ('census_cursor','census_start')")
            put(db, "full_at", now)
            put(db, "watermark", now)
    except (Deferred, subprocess.TimeoutExpired) as exc:
        if not last_full:
            raise
        print(f"pending index: full reconciliation will resume ({exc})", file=sys.stderr)


def refresh_file_titles(db, api):
    # Preserve the complete feed when optional reads are slow or rate-limited.
    deadline = time.monotonic() + 25
    with db:
        db.execute("DELETE FROM file_titles WHERE pr NOT IN (SELECT pr FROM live)")
    if api.remaining < 200:
        return
    query = """
        SELECT l.pr, json_extract(l.body, '$.head'), json_extract(l.body, '$.file_node')
        FROM live l LEFT JOIN file_titles f ON f.pr=l.pr AND f.head=json_extract(l.body, '$.head')
        WHERE f.pr IS NULL AND json_extract(l.body, '$.file_node') IS NOT NULL"""
    # Reserve the first group for older filings even during a sustained surge.
    # The other seven groups fill in the newest entries used by the desk.
    oldest = db.execute(query + " ORDER BY l.created, l.github_id LIMIT 35").fetchall()
    pending = oldest
    if len(oldest) == 35:
        newest = db.execute(query + " ORDER BY l.created DESC, l.github_id DESC LIMIT 280").fetchall()
        seen = set(oldest)
        pending += [r for r in newest if r not in seen][:245]
    for start in range(0, len(pending), 35):
        if api.remaining < 200 or time.monotonic() + 8 > deadline:
            break
        group = pending[start:start+35]
        expected = {node: (n, head) for n, head, node in group}
        try:
            with db:
                for row in api.files(list(expected)):
                    if not row or expected.get(row["id"]) != (row["number"], row["headRefOid"]):
                        continue
                    if row["state"] != "OPEN" or row["baseRefName"] != "main" or type(row["changedFiles"]) is not int:
                        continue
                    problem = None
                    if row["changedFiles"] == 1:
                        files = row["files"]["nodes"]
                        if len(files) != 1:
                            continue
                        match = submission_file(files[0])
                        if match:
                            problem = match[2]
                    db.execute("INSERT OR REPLACE INTO file_titles VALUES (?,?,?)", (row["number"], row["headRefOid"], problem))
        except (Deferred, KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as exc:
            print(f"pending index: file lookups will resume ({exc})", file=sys.stderr)
            break


def refresh_batch_files(db, api):
    deadline = time.monotonic() + 25
    with db:
        db.execute("DELETE FROM batch_files WHERE pr NOT IN (SELECT pr FROM live)")
    query = """
        SELECT l.pr, json_extract(l.body, '$.head'), json_extract(l.body, '$.file_node')
        FROM live l LEFT JOIN batch_files b ON b.pr=l.pr AND b.head=json_extract(l.body, '$.head')
        WHERE b.pr IS NULL AND json_extract(l.body, '$.file_node') IS NOT NULL
        AND lower(ltrim(json_extract(l.body, '$.title'))) LIKE '[batch]%'"""
    # Give older outstanding batches a turn even during a continuous surge.
    pending = db.execute(query + " ORDER BY l.created, l.github_id LIMIT 10").fetchall()
    if len(pending) == 10:
        oldest = set(pending)
        newest = db.execute(query + " ORDER BY l.created DESC, l.github_id DESC LIMIT 30").fetchall()
        pending += [row for row in newest if row not in oldest][:20]

    def current(row):
        return (row["state"], row["baseRefName"], row["number"], row["headRefOid"], row["changedFiles"])

    for start in range(0, len(pending), 10):
        if api.remaining < 200 or time.monotonic() + 8 > deadline:
            break
        expected = {node: (number, head) for number, head, node in pending[start:start+10]}
        try:
            for row in api.files(list(expected), 100):
                if not row or expected.get(row["id"]) != (row["number"], row["headRefOid"]):
                    continue
                signature = current(row)
                count = row["changedFiles"]
                if signature[:2] != ("OPEN", "main") or type(count) is not int or not 0 <= count <= 200:
                    continue
                files = row["files"]["nodes"]
                info = row["files"]["pageInfo"]
                if info["hasNextPage"]:
                    cursor = info["endCursor"]
                    if not cursor or api.remaining < 200 or time.monotonic() + 8 > deadline:
                        continue
                    followup = api.files([row["id"]], 100, cursor)
                    if len(followup) != 1 or not followup[0] or current(followup[0]) != signature:
                        continue
                    rest = followup[0]["files"]
                    if rest["pageInfo"]["hasNextPage"]:
                        continue
                    files = files + rest["nodes"]
                if len(files) != count or len({file["path"] for file in files}) != count:
                    continue
                paths = [file["path"] for file in files if submission_file(file)]
                with db:
                    db.execute("INSERT OR REPLACE INTO batch_files VALUES (?,?,?)",
                               (row["number"], row["headRefOid"], json.dumps(paths)))
        except (Deferred, KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as exc:
            print(f"pending index: batch file lookups will resume ({exc})", file=sys.stderr)
            break


def write_rows(db, path):
    temp = path.with_suffix(".part")
    with temp.open("w") as output:
        # GitHub orders equal creation timestamps by the underlying PR database ID.
        # Concurrently opened PRs can receive repository numbers in a different order.
        for body, problem, paths in db.execute("""
                SELECT l.body, f.problem, b.paths FROM live l LEFT JOIN file_titles f
                ON f.pr=l.pr AND json_extract(l.body, '$.file_node') IS NOT NULL AND f.head=json_extract(l.body, '$.head')
                LEFT JOIN batch_files b ON b.pr=l.pr AND b.head=json_extract(l.body, '$.head')
                AND json_extract(l.body, '$.file_node') IS NOT NULL
                AND lower(ltrim(json_extract(l.body, '$.title'))) LIKE '[batch]%'
                ORDER BY l.created DESC, l.github_id DESC"""):
            if problem is not None or paths is not None:
                row = json.loads(body)
                if problem is not None:
                    # For one-file submissions with nonstandard titles, publish the verified ID.
                    row["title"] = problem
                else:
                    row["batchFiles"] = json.loads(paths)
                body = json.dumps(row, separators=(",", ":"), ensure_ascii=False)
            output.write(body + "\n")
    os.replace(temp, path)


def main():
    repo, root, output = sys.argv[1:]
    root = Path(root)
    # A child can outlive its poller briefly during a merger script restart.
    with (root / "pending-index.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Deferred("another publisher owns the index") from None
        path = root / "pending-index-v1.sqlite"
        try:
            db = open_index(path, repo)
            try:
                api = GitHub(repo, root)
                refresh(db, api, int(time.time()))
                refresh_file_titles(db, api)
                refresh_batch_files(db, api)
                write_rows(db, Path(output))
            finally:
                db.close()
        except sqlite3.DatabaseError as exc:
            if getattr(exc, "sqlite_errorname", "").startswith(("SQLITE_CORRUPT", "SQLITE_NOTADB")):
                # This is a rebuildable cache. Preserve the broken file for diagnosis
                # and let the next index pass start a new complete census.
                path.replace(path.with_suffix(".damaged"))
            raise


if __name__ == "__main__":
    try:
        main()
    except (Deferred, subprocess.TimeoutExpired) as exc:
        print(f"pending index: {exc}", file=sys.stderr)
        sys.exit(75)
    except (KeyError, ValueError, TypeError, OSError, sqlite3.Error, subprocess.SubprocessError) as exc:
        print(f"pending index: {exc}", file=sys.stderr)
        sys.exit(1)
