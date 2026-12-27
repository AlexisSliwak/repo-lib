#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

node verification/vault-protocol.mjs
# SAT cases require concrete witnesses. Fail on errors, missing results or unknown.
check_proof() {
  local model=$1 actual expected
  shift
  actual=$(z3 "verification/$model.smt2")
  expected=$(printf '%s\n' "$@")
  if [[ "$actual" != "$expected" ]]; then
    printf 'Unexpected %s proof results\n%s\n' "$model" "$actual" >&2
    exit 1
  fi
}

check_proof vault unsat unsat sat unsat sat
check_proof profile-activation unsat unsat sat sat
check_proof blob-lifetime unsat unsat sat sat
check_proof linked-sync unsat unsat unsat sat sat sat sat sat
printf 'Verified vault safety and non-vacuity checks.\n'
