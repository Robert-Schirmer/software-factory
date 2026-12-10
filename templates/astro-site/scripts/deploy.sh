#!/usr/bin/env bash
# Deploy this site to AWS: build the Astro site and `cdk deploy` its stack.
#
#   scripts/deploy.sh <git-sha>
#
# Run by the GitLab `deploy` job on main (see .gitlab-ci.yml), from the repo root,
# with AWS credentials and region in the environment (protected CI/CD variables).
# Idempotent: the first run creates the S3 website bucket, later runs update it
# and upload the new build.
set -euo pipefail

SHA="${1:-}"
if [[ -z "$SHA" ]]; then
  echo "usage: scripts/deploy.sh <git-sha>" >&2
  exit 2
fi

cd "$(dirname "$0")/.."

# Deploy exactly the requested commit.
HEAD_SHA="$(git rev-parse HEAD)"
if [[ "$HEAD_SHA" != "$SHA"* ]]; then
  echo "Checked-out commit $HEAD_SHA does not match requested $SHA" >&2
  exit 1
fi
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Working tree has uncommitted changes; refusing to deploy" >&2
  exit 1
fi

SLUG="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(".factory/site.json","utf8")).slug)')"
STACK="sf-site-${SLUG}"
echo "Deploying ${STACK} at ${HEAD_SHA}"

[[ -d node_modules ]] || npm ci
npm run build

npx cdk deploy "$STACK" \
  --require-approval never \
  --progress events \
  --outputs-file cdk-outputs.json

SITE_URL="$(node -e 'const o=JSON.parse(require("fs").readFileSync("cdk-outputs.json","utf8"));process.stdout.write(o[process.argv[1]].WebsiteURL)' "$STACK")"
echo "Site URL: ${SITE_URL}"

# Picked up by GitLab as the production environment URL (dotenv artifact).
echo "SITE_URL=${SITE_URL}" > deploy.env
