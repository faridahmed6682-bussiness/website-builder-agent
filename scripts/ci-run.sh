#!/usr/bin/env bash
# CI step wrapper (owner order 2026-12-14): when a build/test step
# fails, the GitHub Actions job summary must show the exact failing
# error lines, so the fix can be made by reading the summary alone
# (job logs need admin rights; the summary does not).
#
# Usage in ci.yml:
#   run: |
#     bash scripts/ci-run.sh "Step name" <<'EOS'
#     <exact step commands>
#     EOS
#
# The inner script runs with `bash -eo pipefail`, matching the
# GitHub default shell for run: steps, and its output is tee'd to a
# temp log (live log unchanged). On failure: an ::error:: annotation
# plus, in $GITHUB_STEP_SUMMARY, the step name, exit code and the
# last 120 output lines verbatim. If the inner command already
# wrote its own structured summary (scripts/run-all-tests.mts does),
# the tail is not duplicated. Exit code is the inner script's.
set -uo pipefail

name="${1:-CI step}"
script="$(mktemp)"
log="$(mktemp)"
trap 'rm -f "$script" "$log"' EXIT
cat > "$script"

summary="${GITHUB_STEP_SUMMARY:-}"
before=0
if [ -n "$summary" ] && [ -f "$summary" ]; then
  before="$(wc -c < "$summary")"
fi

bash -eo pipefail "$script" 2>&1 | tee "$log"
rc="${PIPESTATUS[0]}"

if [ "$rc" -ne 0 ]; then
  # Annotation carries the exact tail too (readable via public API
  # without admin rights, unlike job logs). Workflow-command
  # escaping: % first, then CR; newlines become %0A.
  tail_enc="$(tail -n 30 "$log" | sed 's/%/%25/g; s/\r/%0D/g' | awk '{printf "%s%%0A", $0}')"
  echo "::error title=CI step failed: ${name}::exit ${rc} — exact failing lines are in the job summary%0A${tail_enc}"
  if [ -n "$summary" ]; then
    after=0
    if [ -f "$summary" ]; then
      after="$(wc -c < "$summary")"
    fi
    if [ "$after" = "$before" ]; then
      {
        echo "## ❌ ${name} — exit ${rc}"
        echo ""
        echo "Exact failing output (last 120 lines):"
        echo ""
        echo '````text'
        tail -n 120 "$log"
        echo '````'
        echo ""
      } >> "$summary"
    fi
  fi
fi

exit "$rc"
