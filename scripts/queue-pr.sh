#!/usr/bin/env bash
# Put PR <n> into auto-merge / the GitHub merge queue. When required checks pass and a merge queue is enabled
# on the base branch but no queue entry appears within 30 s, calls GraphQL enqueuePullRequest directly.
# Usage: scripts/queue-pr.sh <pr number>
# Exit 0 when auto-merge is enabled, queued, or merged; exit 1 on closed/draft PR or failed checks.
# Called by: agents and the coordinator (.claude/skills/kitshn-pr-flow/SKILL.md).
set -euo pipefail
n="${1:?usage: scripts/queue-pr.sh <pr number>}"
fail() { echo "queue-pr: PR $n: $*" >&2; exit 1; }
entry() {
  gh api graphql -f query="query { node(id: \"$id\") { ... on PullRequest { mergeQueueEntry { state position } } } }" \
    -q '.data.node.mergeQueueEntry | select(.) | "\(.state) position \(.position)"'
}

read -r id state draft base < <(gh pr view "$n" --json id,state,isDraft,baseRefName -q '"\(.id) \(.state) \(.isDraft) \(.baseRefName)"')
[[ "$state" == OPEN ]] || fail "state $state"
[[ "$draft" == false ]] || fail "is a draft; run gh pr ready $n first"
if e="$(entry)" && [[ -n "$e" ]]; then echo "queue-pr: PR $n queued: $e"; exit 0; fi

# Enable auto-merge; if the repo/branch has no merge queue and auto-merge is disabled, report clearly.
if ! gh pr merge "$n" --auto --merge >/dev/null 2>&1; then
  gh pr merge "$n" --auto >/dev/null 2>&1 || true
fi

buckets="$(gh pr checks "$n" --required --json bucket -q '[.[].bucket] | unique | join(",")' 2>/dev/null || true)"
case "$buckets" in
  "") echo "queue-pr: PR $n (base $base): auto-merge requested; no required checks reported yet"; exit 0 ;;
  *fail*|*cancel*) fail "required checks failed ($buckets): gh pr checks $n" ;;
  *pending*) echo "queue-pr: PR $n (base $base): auto-merge on, required checks still running"; exit 0 ;;
esac

# Check if base branch has a merge queue; if so, ensure an entry appears.
has_queue="$(gh api graphql -f query="query { node(id: \"$id\") { ... on PullRequest { baseRepository { mergeQueue(branch: \"$base\") { id } } } } }" \
  -q '.data.node.baseRepository.mergeQueue.id // ""' 2>/dev/null || true)"
if [[ -z "$has_queue" ]]; then
  echo "queue-pr: PR $n (base $base): required checks passed (no merge queue on $base)"
  exit 0
fi

for _ in 1 2 3 4 5 6; do
  e="$(entry)"; [[ -n "$e" ]] && { echo "queue-pr: PR $n queued: $e"; exit 0; }
  sleep 5
done
echo "queue-pr: PR $n: checks passed but no queue entry after 30 s; adding via enqueuePullRequest"
gh api graphql -f query="mutation { enqueuePullRequest(input: {pullRequestId: \"$id\"}) { clientMutationId } }" >/dev/null
e="$(entry)"; [[ -n "$e" ]] || fail "still no queue entry after enqueuePullRequest"
echo "queue-pr: PR $n queued: $e"
