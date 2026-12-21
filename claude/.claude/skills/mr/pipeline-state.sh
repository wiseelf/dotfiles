#!/usr/bin/env bash
# Print the state of the head pipeline of a GitLab MR, with the jobs of all child pipelines.
# Run it in the repo checkout: glab resolves :id from the git remote.
# Usage: pipeline-state.sh <mr-iid>
# Output: one line per job: <pipeline-id> <stage> <status> <job-id> <name>.
# Read the log of a failed job with: glab ci trace <job-id>
set -euo pipefail

readonly PER_PAGE=100

usage() {
  echo "Usage: $0 <mr-iid>" >&2
  exit 2
}

# Print the jobs of pipeline $2 in project $1, then the jobs of each child pipeline.
print_pipeline() {
  local project=$1 pipeline_id=$2 child
  glab api "projects/$project/pipelines/$pipeline_id/jobs?per_page=$PER_PAGE" \
    | jq -r --arg p "$pipeline_id" '.[] | [$p, .stage, .status, (.id | tostring), .name] | join(" ")'
  # Bridges are trigger jobs. Each one can have a downstream (child) pipeline.
  glab api "projects/$project/pipelines/$pipeline_id/bridges?per_page=$PER_PAGE" \
    | jq -r '.[] | select(.downstream_pipeline != null) | "\(.downstream_pipeline.project_id) \(.downstream_pipeline.id)"' \
    | while read -r child_project child; do
        print_pipeline "$child_project" "$child"
      done
}

main() {
  [[ $# -eq 1 && $1 =~ ^[0-9]+$ ]] || usage
  command -v glab >/dev/null || { echo "Error: glab is not installed" >&2; exit 1; }
  command -v jq >/dev/null || { echo "Error: jq is not installed" >&2; exit 1; }

  local mr pipeline_id project_id
  mr=$(glab api "projects/:id/merge_requests/$1")
  pipeline_id=$(jq -r '.head_pipeline.id // empty' <<<"$mr")
  project_id=$(jq -r '.project_id' <<<"$mr")
  jq -r '"MR !\(.iid) \(.state) merge_status=\(.detailed_merge_status) pipeline=\(.head_pipeline.status // "none") \(.web_url)"' <<<"$mr"
  [[ -n $pipeline_id ]] || exit 0
  print_pipeline "$project_id" "$pipeline_id"
}

main "$@"
