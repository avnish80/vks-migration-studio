#!/usr/bin/env bash
# One version everywhere: engine, UI, manifest image tag, and (for a release) the git tag.
# Usage: scripts/check-version.sh [git-tag]      e.g. scripts/check-version.sh v1.5.0-alpha.14
set -euo pipefail
cd "$(dirname "$0")/.."
engine=$(node -p "require('./engine/package.json').version")
ui=$(node -p "require('./ui/package.json').version")
src=$(sed -n "s/.*VERSION *= *'\([^']*\)'.*/\1/p" engine/src/version.ts)
image=$(sed -n 's#.*image: ghcr.io/avnish80/vks-migration-studio:\([^ ]*\).*#\1#p' deploy/kubernetes/vks-migration-studio.yaml)
fail=0
for pair in "ui/package.json:$ui" "engine/src/version.ts:$src" "deploy/kubernetes/vks-migration-studio.yaml:$image"; do
  [ "${pair#*:}" = "$engine" ] || { echo "Version mismatch: ${pair%%:*} has ${pair#*:}, engine/package.json has $engine"; fail=1; }
done
if [ -n "${1:-}" ]; then
  [ "$1" = "v$engine" ] || { echo "Release tag $1 does not match version $engine: tag v$engine, or bump the version and manifest first"; fail=1; }
fi
[ $fail = 0 ] && echo "Version $engine consistent${1:+ with tag $1}"
exit $fail
