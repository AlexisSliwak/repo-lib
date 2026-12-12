#!/usr/bin/env bash
set -euo pipefail

api="repos/$GITHUB_REPOSITORY"
tag="v$NIGHTLY_VERSION"
site="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"
files="$RUNNER_TEMP/release"
metadata="$RUNNER_TEMP/nightly-release.json"
notes="$RUNNER_TEMP/nightly-notes.md"

# A slower build may finish after main moves. Never substitute a different
# commit, publish an older revision or relabel another run's files.
eligible=$(bash scripts/check-nightly.sh)
if [[ -z "$eligible" ]]; then exit 0; fi
node --input-type=module -e '
  import {isNightly} from "./scripts/nightly.mjs";
  if (!isNightly(process.env.NIGHTLY_VERSION, process.env.GITHUB_SHA)) throw new Error("Unexpected nightly version");
'
check_unused_tag() {
  gh api "$api/git/matching-refs/tags/$tag" | jq -e 'length == 0' >/dev/null
}
check_unused_tag

{
  echo "Prerelease built from [${GITHUB_SHA:0:10}]($site/commit/$GITHUB_SHA) · [Verification run]($site/actions/runs/$GITHUB_RUN_ID) · [Latest stable release]($site/releases/latest)"
  echo
  cat docs/nightly.md
  echo
  echo "## Downloads"
  echo
  echo "| Platform | x64 | ARM64 |"
  echo "| --- | --- | --- |"
  base="$site/releases/download/$tag/repo-lib-$NIGHTLY_VERSION"
  echo "| Windows | [ZIP]($base-windows-x64.zip) | [ZIP]($base-windows-arm64.zip) |"
  echo "| macOS | [Intel]($base-macos-x64.zip) | [Apple silicon]($base-macos-arm64.zip) |"
  echo "| Linux | [tar.gz]($base-linux-x64.tar.gz) | [tar.gz]($base-linux-arm64.tar.gz) |"
  echo
  echo "[CLI tarball]($base-cli.tgz) · [SHA-256 checksums]($site/releases/download/$tag/SHA256SUMS) · [Setup and usage]($site/blob/$tag/README.md#desktop-app)"
} > "$notes"

id=$(gh api --method POST "$api/releases" -f tag_name="$tag" -f target_commitish="$GITHUB_SHA" \
  -f name="Repo Lib Nightly $NIGHTLY_VERSION" -F draft=true -F prerelease=true \
  -f make_latest=false -F body="@$notes" --jq '.id')
[[ "$id" =~ ^[0-9]+$ ]] || exit 1
gh release upload "$tag" "$files/"*
gh api "$api/releases/$id" > "$metadata"
node scripts/nightly.mjs draft "$GITHUB_SHA" "$NIGHTLY_VERSION" "$files" "$metadata"

eligible=$(bash scripts/check-nightly.sh)
if [[ -z "$eligible" ]]; then
  echo "::warning::The nightly is no longer eligible. The verified upload is still a draft."
  exit 0
fi
check_unused_tag
gh api --method PATCH "$api/releases/$id" -F draft=false -F prerelease=true -f make_latest=false > "$metadata"
node scripts/nightly.mjs published "$GITHUB_SHA" "$NIGHTLY_VERSION" "$files" "$metadata"
gh api "$api/git/ref/tags/$tag" | jq -e --arg sha "$GITHUB_SHA" '.object.type == "commit" and .object.sha == $sha'
echo "[Published $tag]($site/releases/tag/$tag)" >> "$GITHUB_STEP_SUMMARY"
