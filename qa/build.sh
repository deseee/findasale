#!/usr/bin/env bash
# The page build asks the backend for its lists and stops when it cannot, so an empty local one runs next to it.
set -euo pipefail
source qa/env.sh
(cd packages/backend && NODE_ENV=development PORT=3001 npx tsx src/index.ts >/tmp/backend.log 2>&1) &
for i in $(seq 1 60); do curl -sf -m 5 "http://localhost:3001/api/sales?limit=1" >/dev/null && break; sleep 2; done
curl -sf -m 5 "http://localhost:3001/api/sales?limit=1" >/dev/null || { tail -60 /tmp/backend.log; exit 1; }
node qa/cities.cjs
cd packages/frontend
npx next build
