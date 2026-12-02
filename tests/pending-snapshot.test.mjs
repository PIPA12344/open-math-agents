import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readSnapshot, snapshotPages, writeSnapshot } from "../lib/pending-snapshot.ts";

function memoryKv() {
  const values = new Map();
  return {
    values,
    async put(key, value, { expirationTtl }) {
      assert.ok(Buffer.byteLength(value) < 25 * 1024 * 1024);
      values.set(key, { value, expirationTtl });
    },
    async get(key) {
      const entry = values.get(key);
      return entry ? JSON.parse(entry.value) : null;
    },
  };
}

const at = new Date().toISOString();

test("profile and pending API link two submitted problems to the same batch PR", async () => {
  const kv = memoryKv();
  const handle = "PIPA12344";
  const ids = ["mo-486632", "oeis-a079853.R1.H1"];
  const context = Symbol.for("pending-snapshot-batch-fixture");
  globalThis[context] = { kv, profile: { events: [...ids, "other-problem"].map((problem_id) => ({
    kind: "submit", problem_id, created_at: at,
  })) } };
  const fixture = 'globalThis[Symbol.for("pending-snapshot-batch-fixture")]';
  const mocks = {
    "server-only": "export {};",
    "@/lib/pendingprs": `export const PENDING_KEY = "pending:v1"; export const pendingKv = () => ${fixture}.kv;`,
    "@/lib/ghoidc": 'export const verifyWorkflowToken = async (token) => token === "fixture";',
    "@/lib/desk": "export const json = (value, status) => Response.json(value, { status });",
    "@/lib/db": `export const getProfile = async () => ${fixture}.profile;`,
    "@/lib/params": "export const HANDLE_RE = /^[A-Za-z0-9-]+$/;",
    "@/lib/ledger": "export const readLedger = async () => null;",
    "@/lib/site": 'export const REPO = "lefttosolve2/open-math-agents"; export const SITE = "https://lefttosolve.com";',
    "next/server": "export const NextResponse = Response;",
  };
  const hooks = registerHooks({ resolve(specifier, ctx, nextResolve) {
    if (Object.hasOwn(mocks, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, ctx);
    return nextResolve(specifier, ctx);
  } });
  try {
    const { GET, POST } = await import("../app/api/pending/route.ts");
    const base = "https://lefttosolve.com/api/pending";
    const files = ["statements/mo-486632.lean", "proofs/oeis-a079853.R1.H1.lean", "proofs/mo-486632.lean"];
    const row = { pr: 177136, by: handle, since: at, id: "[batch] title truncated...", batchFiles: files };
    const response = await POST(new Request(base, { method: "POST", body: JSON.stringify({
      oidc: "fixture", items: [], prs: [row, { ...row, pr: 177137, batchFiles: ["README.md"] },
        { pr: 177135, by: handle, since: at, id: "single-problem" }],
    }) }));
    assert.equal(response.status, 200);
    const status = await (await GET(new Request(`${base}?handle=${handle}`))).json();
    const batch = status.submissions.filter((s) => s.pr === 177136);
    assert.deepEqual(batch.map((s) => s.id).sort(), ids);
    assert.ok(batch.every((s) => s.state === "sent" && s.url.endsWith("/pull/177136")));
    assert.deepEqual(status.submissions.filter((s) => s.pr === null).map((s) => s.id), ["other-problem"]);
    assert.equal(status.submissions.find((s) => s.id === "single-problem").state, "queued");
    assert.equal(status.sentNow.waitingBefore, 1);

    const earliest = await (await GET(new Request(`${base}?view=earliest&by=someone&paths=${files[0]},proofs/single-problem.lean`))).json();
    assert.equal(earliest.earliest[files[0]], undefined);
    assert.equal(earliest.earliest["proofs/single-problem.lean"].pr, 177135);
  } finally {
    hooks.deregister();
    delete globalThis[context];
  }
});

test("existing snapshots retain their original JSON and can be read directly", async () => {
  const kv = memoryKv();
  const prs = [{ pr: 1, id: "a" }];
  await writeSnapshot(kv, "status", "prs", { at }, prs);
  assert.deepEqual([...kv.values.keys()], ["status"]);
  assert.deepEqual(await kv.get("status"), { at, prs });
  assert.deepEqual(await readSnapshot(kv, "status", "prs"), { at, prs });
});

test("a 100,000-row snapshot preserves every row and its order", async () => {
  const kv = memoryKv();
  const prs = Array.from({ length: 100_000 }, (_, i) => ({ pr: i + 1 }));
  await writeSnapshot(kv, "status", "prs", { at }, prs);
  const prefix = await kv.get("status");
  assert.deepEqual(prefix.prs, prs.slice(0, 20_000));
  assert.deepEqual((await readSnapshot(kv, "status", "prs")).prs, prs);
  for (const [key, row] of kv.values) {
    if (key !== "status") assert.ok(row.expirationTtl > kv.values.get("status").expirationTtl);
  }
  // A new reader can still open the same generation in another isolate.
  assert.deepEqual((await readSnapshot(kv, "status", "prs")).prs, prs);
});

test("a failed overflow upload keeps the old root; retry creates a fresh generation", async () => {
  const kv = memoryKv();
  await writeSnapshot(kv, "desk", "items", { at }, [100]);
  const items = Array.from({length: 28_001}, (_, i) => i);
  const failing = { ...kv, put: (key, ...rest) => {
    if (key.endsWith(":1")) throw new Error("injected failure");
    return kv.put(key, ...rest);
  }};
  await assert.rejects(writeSnapshot(failing, "desk", "items", { at }, items), /injected/);
  assert.deepEqual((await readSnapshot(kv, "desk", "items")).items, [100]);
  await writeSnapshot(kv, "desk", "items", { at }, items);
  const root = await kv.get("desk");
  assert.deepEqual((await readSnapshot(kv, "desk", "items")).items, items);
  kv.values.delete(`desk:${root.overflow.generation}:1`);
  assert.deepEqual((await readSnapshot(kv, "desk", "items")).items, [100]);
  kv.values.delete(`desk:${root.overflow.generation}:previous`);
  await assert.rejects(readSnapshot(kv, "desk", "items"), /Missing pending page/);
});

test("a long escaped reason stays inside the KV value limit even at the original row count", async () => {
  const kv = memoryKv();
  const prs = Array.from({ length: 19_800 }, (_, i) => ({ pr: i+1, reason: "\u0001".repeat(300) }));
  await writeSnapshot(kv, "status", "prs", { at }, prs);
  const result = await readSnapshot(kv, "status", "prs");
  assert.equal(result.prs.length, prs.length);
  assert.deepEqual(result.prs.at(-1), prs.at(-1));
});

test("a reader finishing after the next publish sees one complete generation", async () => {
  const kv = memoryKv();
  const first = Array.from({ length: 25_000 }, (_, i) => i);
  const next = first.map(n => n + 100_000);
  await writeSnapshot(kv, "desk", "items", { at }, first);
  let swapped = false;
  const reader = { ...kv, async get(key, options) {
    if (key !== "desk" && !swapped) {
      swapped = true;
      await writeSnapshot(kv, "desk", "items", { at }, next);
    }
    return kv.get(key, options);
  }};
  assert.deepEqual((await readSnapshot(reader, "desk", "items")).items, first);
  assert.deepEqual((await readSnapshot(kv, "desk", "items")).items, next);
});

test("a missing page cannot resurrect an expired desk snapshot", async () => {
  const kv = memoryKv();
  const expired = new Date(Date.now() - 3 * 3600_000).toISOString();
  await writeSnapshot(kv, "desk", "items", { at: expired }, [1]);
  await writeSnapshot(kv, "desk", "items", { at }, Array.from({length:20_001}, (_, i) => i));
  const root = await kv.get("desk");
  kv.values.delete(`desk:${root.overflow.generation}:0`);
  await assert.rejects(readSnapshot(kv, "desk", "items"), /Missing pending page/);
});


test("a cold publisher reads immutable pages and can detect incomplete recovery", async () => {
  const kv = memoryKv();
  const prs = Array.from({ length: 29_000 }, (_, i) => ({ pr: i + 1 }));
  await writeSnapshot(kv, "status", "prs", { at }, prs);
  const root = await kv.get("status");
  const iterator = snapshotPages(kv, "status", "prs");
  assert.deepEqual((await iterator.next()).value, prs.slice(0, 20_000));
  await writeSnapshot(kv, "status", "prs", { at }, [{ pr: 100_001 }]);
  const rest = [];
  for await (const page of iterator) rest.push(...page);
  assert.deepEqual(rest, prs.slice(20_000));
  kv.values.set("status", { value: JSON.stringify(root) });
  kv.values.delete(`status:${root.overflow.generation}:1`);
  await assert.rejects(async () => {
    for await (const page of snapshotPages(kv, "status", "prs")) assert.ok(page.length);
  }, /Missing pending page/);
});
