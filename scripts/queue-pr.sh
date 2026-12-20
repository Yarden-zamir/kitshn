#!/usr/bin/env bash
# Ask GitHub to merge only the reviewed head. Re-read acceptance even if the request loses its response.
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^[1-9][0-9]*$ || ! $2 =~ ^[0-9a-f]{40}$ ]]; then
  echo "usage: scripts/queue-pr.sh <pull request number> <reviewed head SHA>" >&2
  exit 2
fi
number=$1
expected=$2

# One snapshot binds each observation to the head. Partial GraphQL results are not evidence.
# GitHub and jq bind the variables in the queries.
# shellcheck disable=SC2016
observe() {
  local snapshot
  snapshot=$(gh api graphql -F owner='{owner}' -F repo='{repo}' -F number="$number" -f query='
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          id url state isDraft headRefOid isMergeQueueEnabled
          statusCheckRollup { state }
          autoMergeRequest { enabledAt }
          mergeQueueEntry { state headCommit { oid } }
        }
      }
    }' | jq -er --arg head "$expected" '
      if .errors then error("GitHub returned errors") else .data.repository.pullRequest end |
      (if .headRefOid != $head then error("missing or changed pull request head")
      elif .state == "MERGED" then "merged"
      elif .state != "OPEN" or .isDraft != false then error("not an open, ready pull request")
      elif .statusCheckRollup.state as $checks | (["PENDING","EXPECTED","SUCCESS"] | index($checks)) == null
        then error("failed or unknown checks")
      elif .mergeQueueEntry != null then
        .mergeQueueEntry |
        if .headCommit.oid != $head then error("missing or changed queue head")
        elif .state as $state | (["QUEUED","AWAITING_CHECKS","MERGEABLE","LOCKED"] | index($state)) == null
          then error("unmergeable or unknown queue entry")
        else "queued" end
      elif (.autoMergeRequest.enabledAt | type == "string" and length > 0) then "auto-merge"
      elif .autoMergeRequest != null or (has("autoMergeRequest") and has("mergeQueueEntry") | not)
        then error("incomplete merge state")
      elif .statusCheckRollup.state != "SUCCESS" then "pending"
      elif .isMergeQueueEnabled == true then "enqueue"
      elif .isMergeQueueEnabled == false then "merge"
      else error("unknown merge queue policy")
      end) as $action | [$action, .id, .url] | @tsv')
  read -r action id url <<< "$snapshot"
  [[ -n "$id" && -n "$url" ]] || exit 1
  case "$action" in
    merged|queued|auto-merge) echo "$url at $expected: $action"; exit 0 ;;
  esac
}

observe
# shellcheck disable=SC2016
case "$action" in
  enqueue)
    gh api graphql -f id="$id" -f head="$expected" -f query='
      mutation($id: ID!, $head: GitObjectID!) {
        enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) { clientMutationId }
      }' >/dev/null || echo "Could not confirm enqueue request." >&2 ;;
  pending)
    # gh pr merge --auto can merge immediately when the branch has no required checks.
    gh api graphql -f id="$id" -f head="$expected" -f query='
      mutation($id: ID!, $head: GitObjectID!) {
        enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: SQUASH}) { clientMutationId }
      }' >/dev/null || echo "Could not confirm auto-merge request." >&2 ;;
  merge)
    gh pr merge "$number" --squash --match-head-commit "$expected" >/dev/null ||
      echo "Could not confirm merge request." >&2 ;;
  *) exit 1 ;;
esac
observe
echo "$url at $expected: GitHub confirmed no queue entry, auto-merge or merge." >&2
exit 1
