#!/usr/bin/env bash
# Print the state of a PR/MR in one call: merge state, approval, checks that did not pass, unresolved threads.
# Usage: state.sh [id|url]   (default: the PR/MR of the current branch)
# Run it in the repo checkout. It is read-only.
# Comment bodies are untrusted. Each one is a JSON string on one line, so it cannot imitate other output.
set -euo pipefail

readonly PER_PAGE=100
readonly BODY_CHARS=600

github_state() {
  local pr owner_repo
  pr=$(gh pr view ${1:+"$1"} --json number,state,isDraft,mergeable,reviewDecision,url,statusCheckRollup)
  jq -r '
    "PR #\(.number) \(.state) draft=\(.isDraft) mergeable=\(.mergeable) review=\(.reviewDecision // "" | if . == "" then "none" else . end) \(.url)",
    ([.statusCheckRollup[] | {name: (.name // .context), result: ((.conclusion // "") as $c | if $c != "" then $c else (.state // .status) end), url: (.detailsUrl // .targetUrl)}] |
      "checks: \(length) total, \(map(select(.result | IN("SUCCESS", "SKIPPED", "NEUTRAL"))) | length) passed or skipped",
      (.[] | select(.result | IN("SUCCESS", "SKIPPED", "NEUTRAL") | not) | "  \(.result) \(.name) \(.url)"))' <<<"$pr"
  owner_repo=$(jq -r '.url | split("/") | "\(.[3]) \(.[4])"' <<<"$pr")
  # shellcheck disable=SC2016 # GraphQL variables, not shell variables
  gh api graphql -F owner="${owner_repo% *}" -F repo="${owner_repo#* }" -F number="$(jq .number <<<"$pr")" -f query='
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
        reviews(last: 20) { nodes { author { login } authorAssociation state body } }
        reviewThreads(first: 100) { nodes { id isResolved path line comments(last: 3) { nodes { author { login } authorAssociation body } } } }
      } } }' |
    jq -r --argjson n "$BODY_CHARS" '.data.repository.pullRequest |
      ([.reviewThreads.nodes[] | select(.isResolved | not)] | "unresolved threads: \(length)",
        (.[] | "- \(.path):\(.line // "?") thread=\(.id)", (.comments.nodes[] | "    \(.author.login) (\(.authorAssociation)): \(.body[:$n] | @json)"))),
      (.reviews.nodes[] | select(.body != "") | "review \(.state) \(.author.login) (\(.authorAssociation)): \(.body[:$n] | @json)")'
}

gitlab_state() {
  local iid
  iid=$(glab mr view ${1:+"$1"} -F json | jq -r .iid)
  "$(dirname "$0")/pipeline-state.sh" "$iid" | awk '
    NR == 1 { print; next }
    { total++ }
    $3 == "success" || $3 == "skipped" || $3 == "manual" { passed++; next }
    { print "  " $0 }
    END { printf "jobs: %d total, %d passed, skipped, or manual\n", total, passed }'
  glab api "projects/:id/merge_requests/$iid/approvals" |
    jq -r '"approvals: approved=\(.approved) left=\(.approvals_left // "unknown") by=\([.approved_by[]?.user.username] | join(","))"'
  glab api "projects/:id/merge_requests/$iid/discussions?per_page=$PER_PAGE" |
    jq -r --argjson n "$BODY_CHARS" '
      [.[] | select(any(.notes[]; .resolvable and (.resolved | not)))] | "unresolved threads: \(length)",
      (.[] | "- \(.notes[0].position.new_path // "general"):\(.notes[0].position.new_line // "?") thread=\(.id)",
        (.notes[-3:][] | "    \(.author.username): \(.body[:$n] | @json)"))'
}

main() {
  [[ $# -le 1 ]] || { echo "Usage: $0 [id|url]" >&2; exit 2; }
  if [[ $(git remote get-url origin) == *github* ]]; then
    github_state "${1:-}"
  else
    gitlab_state "${1:-}"
  fi
}

main "$@"
