#!/usr/bin/env bash
# Removes worktrees whose branch is merged into origin/<base> (default: main), and deletes their local branch.
# Keeps main/v3 worktrees, detached checkouts, dirty/untracked worktrees, busy cwd worktrees, and fresh branches.
# Usage: scripts/prune-worktrees.sh [--dry-run] [base-branch]
# Called by: the coordinator (.claude/skills/kitshn-coordinate/SKILL.md).
set -euo pipefail
cd "$(dirname "$0")/../.."
dry=""
base="main"
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry="--dry-run" ;;
    *) base="$arg" ;;
  esac
done

git --git-dir .bare fetch -q origin "$base"
first_parent="$(git --git-dir .bare rev-list --first-parent "origin/$base")"
busy="$(lsof -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | sort -u)"
removed=0
while IFS= read -r line; do
  case "$line" in
    "worktree "*) path="${line#worktree }" branch="" ;;
    "branch refs/heads/"*) branch="${line#branch refs/heads/}" ;;
    "")
      [[ -n "${path:-}" && -n "$branch" && "$branch" != main && "$branch" != v3 ]] || { path=""; continue; }
      tip="$(git --git-dir .bare rev-parse "refs/heads/$branch")"
      if git --git-dir .bare merge-base --is-ancestor "$tip" "origin/$base" && ! grep -qx "$tip" <<<"$first_parent" \
        && [[ -z "$(git -C "$path" status --porcelain 2>/dev/null)" ]] \
        && ! grep -qxF "$path" <<<"$busy" && ! grep -qF "$path/" <<<"$busy"; then
        echo "remove $(basename "$path") ($branch)"
        if [[ "$dry" != --dry-run ]]; then
          git --git-dir .bare worktree remove "$path" && git --git-dir .bare branch -q -d "$branch"
        fi
        removed=$((removed + 1))
      fi
      path="" ;;
  esac
done < <(git --git-dir .bare worktree list --porcelain; echo)
echo "prune-worktrees ($base): $removed worktrees $([[ "$dry" == --dry-run ]] && echo "would go" || echo removed)"
