#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
trap 'playwright-cli close >/dev/null 2>&1 || true' EXIT

playwright-cli open "$BASE_URL/" >/dev/null
playwright-cli run-code --filename=tests/e2e/clauseguard.pw.js >/dev/null
playwright-cli eval "window.__e2eResults"
