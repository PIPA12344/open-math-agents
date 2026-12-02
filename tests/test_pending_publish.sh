#!/usr/bin/env bash
# Exercise the live publisher without GitHub, OIDC or a network write.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d); trap 'rm -rf -- "$ROOT"' EXIT
REPO=sample/test; export ROOT REPO
mkdir -p "$ROOT/work" "$ROOT/base/tools" "$ROOT/done"; cd "$ROOT/work"
cp "$repo/tools/pending_states.py" "$ROOT/base/tools/"
sed -n '/^list_pending_pulls()/,/^}/p; /^publish_pending()/,/^}/p' "$repo/tools/merger_loop.sh" > publish.sh
source publish.sh
iso() { echo '2020-01-01T00:00:00Z'; }
gh() {
  case "$2" in
    graphql)
      local first=1
      [[ " $* " != *" after=p100 "* ]] || first=0
      if (( first )); then
        head -100 "$ROOT/open"
      elif [[ ${FAIL_PAGE:-0} == 1 ]]; then return 1
      elif [[ ${FLAKY_PAGE:-0} == 1 && ! -e "$ROOT/retried" ]]; then
        touch "$ROOT/retried"; echo 'HTTP 503' >&2; return 1
      else tail -n +101 "$ROOT/open"; fi > "$ROOT/page"
      jq -s --argjson first "$first" --argjson remaining "${GRAPH_BUDGET:-1000}" '{
        data:{rateLimit:{remaining:$remaining}, repository:{pullRequests:{
          pageInfo:{hasNextPage:($first == 1),endCursor:"p100"},
          nodes:map({number,title,headRefOid:.head,createdAt:.created_at,author:{login:.by,__typename:"User"},
            labels:{nodes:[],pageInfo:{hasNextPage:.review}}})
        }}}}' "$ROOT/page" ;;
    */pulls/103) echo true ;;
    *'status=queued'*) echo 123 ;;
    *) return 1 ;;
  esac
}
curl() {
  case " $* " in
    *"audience=lefttosolve.com"*) echo '{"value":"fixture"}' ;;
    *" @recover_post.json "*)
      echo call >> "$ROOT/recovery_calls"
      cp "$ROOT/old_publication" recovered.jsonl ;;
    *) cp pending_post.json "$ROOT/posted"; echo '{"ok":true}' ;;
  esac
}
awk 'BEGIN {for (i=1;i<=103;i++) printf "{\"number\":%d,\"title\":\"proof: p-%d\",\"created_at\":\"2021-01-01\",\"by\":\"submitter\",\"review\":%s}\n",i,i,(i==103?"true":"false")}' > "$ROOT/open"
{ seq 10000 45000; echo 1; echo 2; echo 3; } > "$ROOT/rejected.txt"
printf '11\tx\t1\turl\ttime\tsuccess\tcheck-proof #1\n' > "$ROOT/prev_inprog.tsv"
printf 'b2\tx\t3\turl\ttime\tsuccess\tbatch #2\n' > "$ROOT/queue.tsv"
printf '{"pr":3,"reason":"fix this"}\n' > "$ROOT/reasons.jsonl"
touch "$ROOT/verdicts.log"
sleep() { :; }
FLAKY_PAGE=1 publish_pending
[[ -e "$ROOT/retried" ]]
jq -e '(.items|length) == 100 and (.prs|length) == 103 and
       .prs[0].st == "checking" and .prs[1].st == "verdict" and
       .prs[2].reason == "fix this" and .prs[102].st == "review" and
       .items[0].id == "p-4" and .queue.queued == 123' "$ROOT/posted" >/dev/null
# A new revision has its own checking, queue and desk status. Rows carried
# over from an old index keep their previous behavior until refreshed.
sha=$(printf '%040d' 123)
older=$(printf '%040d' 456)
jq -c --arg h "$sha" 'if .number <= 3 then .head=$h else . end' "$ROOT/open" > "$ROOT/revised"
mv "$ROOT/revised" "$ROOT/open"
touch "$ROOT/done/pr.1.$older" "$ROOT/done/pr.2.$older" "$ROOT/done/pr.3.$older" "$ROOT/done/pr.3.$sha"
printf '10\t%s\t1\turl\ttime\tsuccess\tcheck-proof #1\n' "$older" > "$ROOT/prev_inprog.tsv"
printf '12\t%s\t1\turl\ttime\tsuccess\tcheck-proof #2\n' "$sha" > "$ROOT/queue.tsv"
publish_pending
jq -e '(.items|map(.pr)|index(1)) != null and (.items|map(.pr)|index(2)) != null and
       (.items|map(.pr)|index(3)) == null and (.prs[0]|has("st")|not) and
       .prs[1].st == "verdict" and .prs[2].st == "rejected"' "$ROOT/posted" >/dev/null
# A cold publisher can recover verified reasons without writing to the queue.
# A truncated recovery retains the prior publication for one retry, and a
# prolonged failure still lets fresh submissions through.
unset FLAKY_PAGE
ACTIONS_ID_TOKEN_REQUEST_URL=https://fixture.invalid; ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture
cp "$ROOT/posted" "$ROOT/prior"
echo '{"pr":3,"reason":"incomplete"}' > "$ROOT/old_publication"
if publish_pending; then exit 1; fi
cmp "$ROOT/posted" "$ROOT/prior"
publish_pending
[[ ! -e "$ROOT/reasons.recovered.jsonl" ]]
jq -e '.prs[2].st == "rejected" and (.prs[2]|has("reason")|not)' "$ROOT/posted" >/dev/null

# The same PR number and the same head must match independently. Legacy
# journal rows are still readable but cannot acquire a recovery binding.
jq -cn --arg head "$older" '{pr:1,head:$head,reason:"previous revision"}' > "$ROOT/old_publication"
jq -cn --arg head "$sha" '{pr:3,head:$head,reason:"verified older worker"}' >> "$ROOT/old_publication"
echo '{"complete":2}' >> "$ROOT/old_publication"
publish_pending
jq -e --arg h "$sha" '.prs[2].reason=="verified older worker" and .prs[2].reasonHead==$h and
    (.prs[0]|has("reason")|not)' "$ROOT/posted" >/dev/null
[[ $(wc -l < "$ROOT/recovery_calls") -eq 3 ]]
jq -cn --arg head "$sha" '{pr:3,head:$head,reason:"updated feedback"}' >> "$ROOT/reasons.jsonl"
publish_pending
jq -e '.prs[2].reason=="updated feedback"' "$ROOT/posted" >/dev/null
[[ $(wc -l < "$ROOT/recovery_calls") -eq 3 ]]

# A later reviewed revision can have a receipt but no recorded reason yet.
third=$(printf '%040d' 789)
jq -c --arg h "$third" 'if .number==3 then .head=$h else . end' "$ROOT/open" > "$ROOT/new"
mv "$ROOT/new" "$ROOT/open"
touch "$ROOT/done/pr.3.$third"
publish_pending
jq -e '.prs[2].st=="rejected" and (.prs[2]|has("reason")|not)' "$ROOT/posted" >/dev/null
unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
rm "$ROOT/posted"
FAIL_PAGE=1; if publish_pending; then exit 1; fi
[[ ! -e "$ROOT/posted" ]]
FAIL_PAGE=0
if GRAPH_BUDGET=100 publish_pending; then exit 1; fi
[[ ! -e "$ROOT/posted" ]]
touch "$ROOT/budget_low"
if publish_pending; then exit 1; fi
[[ ! -e "$ROOT/posted" ]]

# The incremental index publishes batch files to contributor status only.
rm "$ROOT/budget_low"
list_pending_pulls() {
  cat > open_all.jsonl <<'JSON'
{"number":177136,"title":"[batch] 2 files: truncated...","by":"PIPA12344","created_at":"2021-01-01","batchFiles":["statements/mo-486632.lean","proofs/oeis-a079853.R1.H1.lean"]}
JSON
}
publish_pending
jq -e '(.items | length) == 0 and (.prs | length) == 1 and .prs[0].pr == 177136 and
       .prs[0].batchFiles == ["statements/mo-486632.lean", "proofs/oeis-a079853.R1.H1.lean"]' "$ROOT/posted" >/dev/null
echo 'Complete paginated reports, status precedence, large rejection sets and failed reads passed.'
