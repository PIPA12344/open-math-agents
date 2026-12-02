import "server-only";
import { readSnapshot } from "@/lib/pending-snapshot";
import { pendingKv } from "@/lib/pendingprs";
import { readLedger } from "@/lib/ledger";
import type { Profile } from "@/lib/db";
import { REPO, SITE } from "@/lib/site";

/**
 * Where each submission of one contributor stands, from data the site already has (no GitHub call from here):
 *  - the merger's list of open pull requests (tools/merger_loop.sh publish_pending, every 15 minutes, KV PRS_KEY): who
 *    opened each one, whether its check is running, done and waiting for the verdict, or rejected (with the reason);
 *  - the credit ledger (lib/ledger.ts): every merged pull request, that is every accepted submission;
 *  - the desk's own events: "submit" (sent, before the pull request is listed), "rejected" and "fault".
 * The wait is an estimate: checks start roughly in the order the pull requests were opened, at the pace of the last
 * hour (verdicts the merger gave, `perHour`), or else about `running` at a time, each taking about CHECK_MINUTES.
 */
export const PRS_KEY = "pending:prs:v1";
const CHECK_MINUTES = 2;

export type PublishedPr = { pr: number; id: string; by: string; since: string; st?: string; reason?: string; reasonHead?: string; f?: string; batchFiles?: string[] };
/** `listedFrom`: when the merger's listing began (when it sends it): every pull request opened before then is on the list. */
export type PrList = { at: string; listedFrom?: string; queue: { running: number; queued: number | null; perHour?: number | null }; prs: PublishedPr[] };
export type SubmissionState = "sent" | "queued" | "checking" | "verdict" | "review" | "accepted" | "rejected" | "checked" | "fault";
export type Submission = {
  state: SubmissionState;
  id: string;
  pr: number | null;
  url: string | null;
  at: string;
  /** Reason of a rejection, when the merger recorded it. */
  reason?: string;
  /** Queued: checks ahead of it (estimate) and the expected wait in minutes. */
  ahead?: number;
  waitMin?: number;
};

let mem: { at: number; list: PrList | null } | null = null;

/** A list under two hours old: older ones no longer stand for the open pull requests. */
const fresh = (l: PrList | null | undefined): l is PrList => !!l && Date.now() - Date.parse(l.at) < 7200_000;

/** The merger's latest list (cached 5 minutes per isolate, never past its own two hours), or the last good one this
 *  isolate read while that is under two hours old, or null. */
export async function getPrList(): Promise<PrList | null> {
  if (mem && Date.now() - mem.at < 300_000 && fresh(mem.list)) return mem.list;  // 5 min: the parse of ~60k rows dominated CPU
  let list: PrList | null = null;
  try {
    const kv = pendingKv();
    list = kv && await readSnapshot<PublishedPr, "prs", PrList>(kv, PRS_KEY, "prs");
  } catch {
    // Immutable overflow pages can reach a colo after their root: the last good list below, while it is fresh.
  }
  if (!fresh(list)) list = fresh(mem?.list) ? mem!.list : null;
  mem = { at: Date.now(), list };
  return list;
}

const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;
const prOf = (detail: string | null) => Number(/\/pull\/(\d+)/.exec(detail ?? "")?.[1]) || null;

/** Checks per minute: the last hour's pace when it is known, else `running` checks every CHECK_MINUTES. */
const pace = (list: PrList) => ((list.queue.perHour ?? 0) >= 6 ? list.queue.perHour! / 60 : Math.max(1, list.queue.running || 1) / CHECK_MINUTES);

/** How long a submission sent now waits for its check (minutes, estimate), and how many are waiting before it. */
export function waitNow(states: Map<number, Submission>, list: PrList): { waiting: number; minutes: number } {
  const waiting = [...states.values()].filter((s) => s.state === "queued").length;
  return waitEstimate(waiting, list);
}

function waitEstimate(waiting: number, list: PrList) {
  return { waiting, minutes: Math.max(CHECK_MINUTES, Math.round((waiting + 1) / pace(list))) };
}

type QueueIndex = {
  byHandle: Map<string, PublishedPr[]>;
  place: Map<number, number>;
  waiting: number;
};
const indexes = new WeakMap<PrList, QueueIndex>();

function queueIndex(list: PrList): QueueIndex {
  const cached = indexes.get(list);
  if (cached) return cached;
  // The median filing time among running checks estimates the front of the queue. An older submission can
  // still be waiting for its first result. Without running checks, estimate places for the last three hours.
  const running = list.prs.filter((p) => p.st === "checking").map((p) => p.since).sort();
  const head = running.length ? running[Math.floor(running.length / 2)] : new Date(Date.parse(list.at) - 3 * 3600_000).toISOString();
  const waiting = list.prs.filter((p) => !p.batchFiles && !p.st && p.since >= head).sort((a, b) => a.since.localeCompare(b.since) || a.pr - b.pr);
  const place = new Map(waiting.map((p, i) => [p.pr, i]));
  // The last record for a PR wins, as in openStates. Keep references to the
  // published rows so a profile request creates URLs and status objects only for that author.
  const unique = new Map<number, PublishedPr>();
  for (const p of list.prs) unique.set(p.pr, p);
  const byHandle = new Map<string, PublishedPr[]>();
  let queued = 0;
  for (const p of unique.values()) {
    const handle = p.by.toLowerCase();
    const bucket = byHandle.get(handle);
    if (bucket) bucket.push(p);
    else byHandle.set(handle, [p]);
    if (!p.st && place.has(p.pr)) queued++;
  }
  const index = { byHandle, place, waiting: queued };
  indexes.set(list, index);
  return index;
}

function publishedSubmission(p: PublishedPr) {
  return { id: p.id, pr: p.pr, url: prUrl(p.pr), at: p.since, by: p.by };
}

function rejectedSubmission(p: PublishedPr) {
  return { ...publishedSubmission(p), state: "rejected" as const, ...(p.reason ? { reason: p.reason } : {}) };
}

// Each author bucket belongs to one published snapshot. Sort it once on demand.
const rejectedByBucket = new WeakMap<PublishedPr[], PublishedPr[]>();

/** Page through the open PRs the publisher currently reports as rejected for this contributor. */
export function openRejections(list: PrList, handle: string, before: number) {
  const rows = queueIndex(list).byHandle.get(handle.toLowerCase());
  if (!rows) return { total: 0, items: [], nextBefore: null };
  let rejected = rejectedByBucket.get(rows);
  if (!rejected) {
    rejected = rows.filter((p) => p.st === "rejected").sort((a, b) => b.pr - a.pr);
    rejectedByBucket.set(rows, rejected);
  }
  const start = rejected.findIndex((p) => p.pr < before);
  const page = start < 0 ? [] : rejected.slice(start, start + 100);
  const more = start >= 0 && start + page.length < rejected.length;
  return { total: rejected.length, items: page.map(rejectedSubmission), nextBefore: more ? page[page.length - 1].pr : null };
}

/** The open pull requests of the list with their state; queued ones with their global place in the queue. */
export function openStates(list: PrList, handle?: string): Map<number, Submission & { by: string }> {
  const out = new Map<number, Submission & { by: string }>();
  const { place, byHandle } = queueIndex(list);
  const rows = handle === undefined ? list.prs : (byHandle.get(handle.toLowerCase()) ?? []);
  const rate = pace(list);
  for (const p of rows) {
    if (p.batchFiles) continue;
    if (p.st === "rejected") {
      out.set(p.pr, rejectedSubmission(p));
      continue;
    }
    const base = publishedSubmission(p);
    if (p.st === "checking" || p.st === "verdict" || p.st === "review") out.set(p.pr, { ...base, state: p.st });
    else if (place.has(p.pr)) {
      const ahead = place.get(p.pr)!;
      out.set(p.pr, { ...base, state: "queued", ahead, waitMin: Math.max(CHECK_MINUTES, Math.round((ahead + 1) / rate)) });
    } else out.set(p.pr, { ...base, state: "sent" });
  }
  return out;
}

/** Every recent submission of `handle`, newest first. */
export async function submissionsOf(handle: string, profile: Profile | null, limit = 40): Promise<{ list: PrList | null; items: Submission[]; now: { waiting: number; minutes: number } | null }> {
  const h = handle.toLowerCase();
  const [list, ledger] = await Promise.all([getPrList(), readLedger().catch(() => null)]);
  const items: Submission[] = [];
  const seenPr = new Set<string>();
  const seenId = new Set<string>();
  const add = (s: Submission) => {
    if (s.pr) {
      const key = `${s.pr}:${s.id}`;
      if (seenPr.has(key)) return;
      seenPr.add(key);
    }
    seenId.add(s.id);
    items.push(s);
  };
  if (list) {
    for (const s of openStates(list, h).values()) add(s);
    for (const p of queueIndex(list).byHandle.get(h) ?? []) {
      for (const path of p.batchFiles ?? []) {
        const id = path.slice(path.indexOf("/") + 1, -5);
        add({ ...publishedSubmission(p), state: "sent", id });
      }
    }
  }
  // Accepted: merged pull requests, from the ledger (the latest ones; older ones are on the profile's proof list).
  const merged = (ledger?.list ?? []).filter((e) => e.handle.toLowerCase() === h).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, limit);
  for (const e of merged) add({ state: "accepted", id: e.id, pr: e.pr, url: prUrl(e.pr), at: e.merged_at });
  // The desk's events: verdicts it recorded, and proofs sent whose pull request is not listed yet.
  const recent = Date.now() - 12 * 3600_000;
  for (const e of profile?.events ?? []) {
    if (e.kind === "rejected" || e.kind === "fault") {
      const pr = prOf(e.detail);
      add({ state: e.kind, id: e.problem_id, pr, url: pr ? prUrl(pr) : null, at: e.created_at });
    } else if (e.kind === "submit" && Date.parse(e.created_at) >= recent && !seenId.has(e.problem_id)) {
      add({ state: "sent", id: e.problem_id, pr: null, url: null, at: e.created_at });
    }
  }
  items.sort((a, b) => b.at.localeCompare(a.at));
  return { list, items: items.slice(0, limit), now: list ? waitEstimate(queueIndex(list).waiting, list) : null };
}

export const STATE_TEXT: Record<SubmissionState, string> = {
  sent: "Sent from the desk: no open pull request for it in the checker's latest list (refreshed every 15 minutes)",
  queued: "Queued: waiting for a GitHub runner to check it",
  checking: "Being checked by Lean now",
  verdict: "Checked: waiting for the merger to write its verdict (merge or rejection), oldest pull requests first",
  review: "Accepted by Lean, waiting to be merged (older submissions labelled needs-human-review are merged in batches)",
  accepted: "Accepted: merged and credited",
  rejected: "Rejected: push a fixed file to the same pull request, or close it if you will not fix it",
  checked: "Checked: the verdict is in a comment on the pull request",
  fault: "Checker fault (our side): re-run automatically",
};

const CLIENT_UPDATE_HINT = `If your agent is using an older copy of tools/oma.sh, sync its checkout with upstream main before filing again. See ${SITE}/join.txt.`;

export function submissionMeaning(s: Submission): string {
  if (s.state === "sent" && s.pr != null) return "Submission recorded. Check the existing pull request for updates";
  if (s.state === "rejected" && !s.reason) return "Check the pull request and its check logs for the rejection reason before pushing a correction";
  if (s.state === "rejected" && s.reason?.startsWith("already proved: "))
    return `This submission did not meet the shortest-proof threshold against upstream main. ${CLIENT_UPDATE_HINT} If you have a qualifying replacement, update this pull request.`;
  if (s.state === "rejected" && s.reason?.includes("has no Lean statement yet: send statements/"))
    return `Wait for the Lean statement to merge into main before updating this pull request. ${CLIENT_UPDATE_HINT}`;
  if (s.state === "rejected" && s.reason?.includes("a step needs its reduction merged first: wait for reductions/"))
    return `Wait for the named reduction to merge into upstream main. Once it has merged, update this PR's branch from main and run the checker again before pushing. ${CLIENT_UPDATE_HINT}`;
  if (s.state === "rejected" && s.reason?.includes("(a step needs its reduction merged first)"))
    return "Check the step ID. If its reduction is still open, wait for it to merge into main before updating this pull request";
  // Published reasons are capped at 300 characters. Only name the parent when the step ID is complete.
  if (s.state === "rejected" && s.reason && s.reason.length < 300) {
    const step = /^lint(?: \(trusted re-check\))?: unknown reduction target ([A-Za-z0-9_.'-]+\.R[0-9]{1,2})\.H([1-4])(?:;|$)/.exec(s.reason);
    if (step) {
      const [, parent, hypothesis] = step;
      return `Look for H${hypothesis} in reductions/${parent}.lean on upstream main. If the parent reduction is pending, wait for it to merge. Once you have verified the step, update this PR from main and rerun the checker before pushing`;
    }
  }
  return STATE_TEXT[s.state];
}
