#!/usr/bin/env bash
set -euo pipefail

# Output is either the eligible version or an empty string. API errors fail the run.
head=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq '.sha')
if [[ "$GITHUB_REF" != refs/heads/main || "$GITHUB_SHA" != "$head" ]]; then
  echo "Skipping a checkout that is no longer current main." >&2
  exit 0
fi

history="$RUNNER_TEMP/nightly-history.json"
gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
  --jq '.[] | {tag_name, target_commitish, draft, prerelease, published_at}' | jq -s . > "$history"
node scripts/nightly.mjs plan "$GITHUB_SHA" "$history"
