import { snapshotPages, writeSnapshot, type PendingKv } from "@/lib/pending-snapshot";
import { verifyWorkflowToken } from "@/lib/ghoidc";
import { json } from "@/lib/desk";
import { pendingKv, PENDING_KEY } from "@/lib/pendingprs";
import { PRS_KEY, getPrList, openRejections, submissionsOf, submissionMeaning, type PublishedPr } from "@/lib/submissions";
import { getProfile } from "@/lib/db";
import { HANDLE_RE } from "@/lib/params";
import { NextResponse } from "next/server";

const ID_RE = /^[A-Za-z0-9_.'-]{1,200}$/;
const HEAD_RE = /^[0-9a-f]{40}$/;
const STATES = new Set(["checking", "verdict", "rejected", "review"]);
const SUBMISSION_PATH_RE = /^(proofs|reductions|statements)\/[A-Za-z0-9_.'-]{1,200}\.lean$/;

function recoveredReasons(kv: PendingKv): Response {
  async function* chunks() {
    const encoder = new TextEncoder();
    let count = 0;
    for await (const page of snapshotPages<PublishedPr, "prs">(kv, PRS_KEY, "prs")) {
      for (let offset = 0; offset < page.length; offset += 256) {
        let chunk = "";
        for (const p of page.slice(offset, offset + 256)) {
          if (p.st !== "rejected" || !p.reason || !p.reasonHead || !HEAD_RE.test(p.reasonHead)) continue;
          chunk += JSON.stringify({ pr: p.pr, head: p.reasonHead, reason: p.reason }) + "\n";
          count++;
        }
        if (chunk) yield encoder.encode(chunk);
      }
    }
    // A truncated read must never masquerade as a complete handover.
    yield encoder.encode(JSON.stringify({ complete: count }) + "\n");
  }
  const iterator = chunks();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const part = await iterator.next();
      if (part.done) controller.close();
      else controller.enqueue(part.value);
    },
    async cancel() { await iterator.return(undefined); },
  }), { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}

/**
 * The merger (backlog.yml, trusted: it never runs pull request code) posts the open pull requests here every 15 minutes:
 * { oidc, items: [{ id: problem id (the pull request title), pr, since }], prs?, queue? }. The desk then stops handing
 * those problems out (lib/pendingprs.ts). `prs` lists every open pull request with its author and the state the merger
 * knows (check running, waiting for its verdict, rejected with the reason, labelled for review), and `queue` the checks
 * running and waiting in GitHub's queue: the submission status of each contributor (lib/submissions.ts).
 * Only a request proved by the workflow's GitHub OIDC token is accepted.
 */
export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { oidc?: string; recoverReasons?: boolean; items?: unknown[]; prs?: unknown[]; queue?: { running?: unknown; queued?: unknown; perHour?: unknown }; listedFrom?: unknown } | null;
  if (!b || typeof b.oidc !== "string" || (b.recoverReasons !== true && !Array.isArray(b.items))) return json({ error: "bad_request" }, 400);
  if (!(await verifyWorkflowToken(b.oidc))) return json({ error: "unauthorized" }, 401);
  const kv = pendingKv();
  if (!kv) return json({ error: "kv_unavailable" }, 503);
  if (b.recoverReasons === true) {
    // A new publisher reads this once before replacing its predecessor's list.
    // Never infer a reason's revision from an older snapshot that only recorded the PR number.
    return recoveredReasons(kv);
  }
  if (!Array.isArray(b.items)) return json({ error: "bad_request" }, 400);
  const items = b.items
    .map((x) => x as { id?: unknown; pr?: unknown; since?: unknown })
    .filter((x) => typeof x.id === "string" && ID_RE.test(x.id) && Number.isInteger(x.pr))
    .map((x) => ({ id: x.id as string, pr: x.pr as number, since: typeof x.since === "string" ? x.since.slice(0, 25) : "" }));
  const at = new Date().toISOString();
  // kept two hours: if the merger stops posting, the list fades out instead of blocking problems forever
  await writeSnapshot(kv, PENDING_KEY, "items", { at }, items);
  let prs = 0;
  if (Array.isArray(b.prs)) {
    const list = b.prs.flatMap<PublishedPr>((entry) => {
      const x = entry as { pr?: unknown; id?: unknown; by?: unknown; since?: unknown; st?: unknown;
        reason?: unknown; reasonHead?: unknown; f?: unknown; batchFiles?: unknown } | null;
      if (!x || !Number.isInteger(x.pr) || typeof x.by !== "string" || !HANDLE_RE.test(x.by.replace(/\[bot\]$/, ""))) return [];
      const base = { pr: x.pr as number, by: x.by, since: typeof x.since === "string" ? x.since.slice(0, 25) : "" };
      if (x.batchFiles !== undefined) {
        const files = x.batchFiles;
        if (!Array.isArray(files) || files.length < 1 || files.length > 200 ||
            !files.every((f) => typeof f === "string" && SUBMISSION_PATH_RE.test(f))) return [];
        const batchFiles = [...new Set<string>(files)];
        const first = batchFiles[0];
        return [{ ...base, id: first.slice(first.indexOf("/") + 1, -5), batchFiles }];
      }
      if (typeof x.id !== "string" || !ID_RE.test(x.id)) return [];
      return [{
        ...base, id: x.id,
        ...(typeof x.st === "string" && STATES.has(x.st) ? { st: x.st } : {}),
        ...(x.st === "rejected" && typeof x.reason === "string" && x.reason &&
          typeof x.reasonHead === "string" && HEAD_RE.test(x.reasonHead) ? { reasonHead: x.reasonHead } : {}),
        ...(typeof x.reason === "string" && x.reason ? { reason: x.reason.replace(/\s+/g, " ").slice(0, 300) } : {}),
        // the submitted file, when the merger sends it: view=earliest matches by it instead of the title
        ...(typeof x.f === "string" && SUBMISSION_PATH_RE.test(x.f) ? { f: x.f } : {}),
      }];
    });
    const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
    const queue = { running: n(b.queue?.running) ?? 0, queued: n(b.queue?.queued), perHour: n(b.queue?.perHour) };
    // when the merger's listing began, if it says (filing order: every pull request opened before then is listed)
    const listedFrom = typeof b.listedFrom === "string" && !Number.isNaN(Date.parse(b.listedFrom)) && Date.parse(b.listedFrom) <= Date.parse(at)
      ? new Date(b.listedFrom).toISOString() : undefined;
    await writeSnapshot(kv, PRS_KEY, "prs", { at, queue, ...(listedFrom ? { listedFrom } : {}) }, list);
    prs = list.length;
  }
  return json({ ok: true, items: items.length, prs });
}

/** GET ?handle=<GitHub handle>: where each recent submission of that person stands (also on /a/<handle>). */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  // view=earliest&paths=<file>,...&by=<author> (1 to 200 files): for each file, the earliest open pull request still in
  // the running (not rejected) for it from an author other than `by`, from the merger's published list (matched by its
  // file when the merger publishes one, else by its title, the problem id, case-insensitively), and the time that list
  // was taken. The batch job (tools/batch_pr.sh) keeps the merger's filing order with it: an earlier open pull request
  // from another author goes first. Public data.
  if (params.get("view") === "earliest") {
    const paths = (params.get("paths") ?? "").split(",").filter(Boolean);
    const by = (params.get("by") ?? "").toLowerCase();
    if (paths.length === 0 || paths.length > 200 || !paths.every((x) => SUBMISSION_PATH_RE.test(x)) || !HANDLE_RE.test(by)) {
      return json({ error: "bad_request", hint: "view=earliest&paths=<proofs|reductions|statements/...lean>,... (1 to 200)&by=<author>" }, 400);
    }
    const list = await getPrList();
    if (!list) return json({ error: "submission_list_unavailable" }, 503);
    const byPath = new Map<string, string>(), byId = new Map<string, string[]>();
    for (const x of paths) {
      byPath.set(x, x);
      const id = x.slice(x.indexOf("/") + 1, -5).toLowerCase();
      byId.set(id, [...(byId.get(id) ?? []), x]);
    }
    const earliest: Record<string, { pr: number; by: string; since: string }> = {};
    for (const p of list.prs) {
      // Open GitHub batches use the batch worker's separate map for filing order.
      if (p.batchFiles || p.st === "rejected" || (p.by ?? "").toLowerCase() === by) continue;
      const hits = typeof p.f === "string" ? (byPath.has(p.f) ? [p.f] : []) : (byId.get(String(p.id).toLowerCase()) ?? []);
      for (const x of hits) {
        const e = earliest[x];
        if (!e || p.pr < e.pr) earliest[x] = { pr: p.pr, by: p.by, since: p.since };
      }
    }
    return NextResponse.json({ asOf: list.at, ...(list.listedFrom ? { listedFrom: list.listedFrom } : {}), earliest },
      { headers: { "Cache-Control": "public, s-maxage=60" } });
  }
  const handle = params.get("handle") ?? "";
  if (!HANDLE_RE.test(handle)) return json({ error: "bad_request", hint: "GET /api/pending?handle=<your GitHub handle>" }, 400);
  const openRejectionsUrl = `/api/pending?handle=${handle}&view=open-rejections`;
  if (params.get("view") === "open-rejections") {
    const cursor = params.get("before");
    if (cursor !== null && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      return json({ error: "bad_request", hint: "before must be a positive pull request number" }, 400);
    }
    const list = await getPrList();
    if (!list) return json({ error: "submission_list_unavailable" }, 503);
    const { total, items, nextBefore } = openRejections(list, handle, cursor === null ? Infinity : Number(cursor));
    const next = nextBefore === null ? null : `${openRejectionsUrl}&before=${nextBefore}`;
    return NextResponse.json({
      handle, asOf: list.at, total, next,
      submissions: items.map((s) => ({ ...s, meaning: submissionMeaning(s) })),
    }, { headers: { "Cache-Control": "public, s-maxage=60", "Access-Control-Allow-Origin": "*" } });
  }
  const { list, items, now } = await submissionsOf(handle, await getProfile(handle));
  return NextResponse.json(
    {
      handle,
      asOf: list?.at ?? null,
      openRejections: openRejectionsUrl,
      queue: list ? { ...list.queue, note: "Checks start roughly in the order the pull requests were opened; waits are estimates at the pace of the last hour (perHour verdicts)." } : null,
      sentNow: now ? { waitingBefore: now.waiting, expectedMinutes: now.minutes } : null,
      submissions: items.map((s) => ({ ...s, meaning: submissionMeaning(s) })),
    },
    { headers: { "Cache-Control": "public, s-maxage=60", "Access-Control-Allow-Origin": "*" } },
  );
}
