#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

LOGIN=$(gh api user --jq .login)
echo "Authenticated GitHub account: ${LOGIN}"

if [ ! -d .git ]; then
  git init -b main
fi

git add -A
if ! git diff --cached --quiet; then
  git commit -m "Deploy Branchstate SOTA 3-game launcher (HF Bucket direct streaming)"
fi

if ! gh repo view "${LOGIN}/network_s3test" >/dev/null 2>&1; then
  gh repo create "${LOGIN}/network_s3test" --public --source=. --remote=origin --push
else
  git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/${LOGIN}/network_s3test.git"
  git push -u origin main
fi

# Enable GitHub Pages from main /
gh api -X POST "repos/${LOGIN}/network_s3test/pages" \
  -f source[branch]=main -f source[path]=/ >/dev/null 2>&1 || \
gh api -X PUT "repos/${LOGIN}/network_s3test/pages" \
  -f source[branch]=main -f source[path]=/ >/dev/null 2>&1 || true

echo ""
echo "GitHub Pages URL: https://${LOGIN}.github.io/network_s3test/"
echo "Check build status: gh api repos/${LOGIN}/network_s3test/pages --jq '{status, html_url, cname}'"
