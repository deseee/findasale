#!/usr/bin/env bash
# Starts the backend and the frontend, seeds the data and runs one journey.
set -uo pipefail
J=$1
ROOT=$PWD
OUT=$ROOT/qa/out
mkdir -p "$OUT/shots"
source qa/env.sh
export QA_OUT=$OUT QA_JOURNEY=$J
# proof that this group cannot reach the internet
curl -sS -m 5 https://example.com >/dev/null 2>"$OUT/egress.txt" && { echo "egress is open, stopping"; exit 1; }
mkdir -p "$OUT/uploads"
node qa/photohost.cjs >"$OUT/photohost.log" 2>&1 &
# the journeys of the one-day sale release have a data set of their own
case $J in dates|photos|storefront|ordinary) SEED=qa/seed130.cjs ;; *) SEED=qa/seed.cjs ;; esac
node $SEED || exit 1
node qa/cities.cjs
# built against an empty database and kept for six hours: made anew at the first visit here
rm -f packages/frontend/.next/server/pages/leaderboard.html packages/frontend/.next/server/pages/leaderboard.json
export QA_ROOT=$ROOT
case $J in walk*|proof|last|refunds) export QA_RATE_LIMIT_BYPASS_SECRET=qa-throwaway-bypass; export RATE_LIMIT_WHITELIST_IPS=127.0.0.1,::1,::ffff:127.0.0.1,$(seq -s, -f '198.51.100.%g' 0 250) ;; esac
if [ "$J" = camera ]; then
  # the picture service is a stand-in on the server side (qa/outside.cjs), and visitors get ten photo searches a day
  (cd packages/backend && NODE_OPTIONS="$NODE_OPTIONS --require $ROOT/qa/outside.cjs" GOOGLE_VISION_API_KEY=qa-no-key VISITOR_AI_DAILY_CAP=10 NODE_ENV=development PORT=3001 npx tsx src/index.ts >"$OUT/backend.log" 2>&1) &
elif [ "$J" = pr135 ]; then
  # Square is the stand-in of qa/outside.cjs and the answer service of the support chat is one inside the journey
  (cd packages/backend && NODE_OPTIONS="$NODE_OPTIONS --require $ROOT/qa/outside.cjs" ANTHROPIC_API_KEY=qa-no-key ANTHROPIC_BASE_URL=http://localhost:4011 NODE_ENV=development PORT=3001 npx tsx src/index.ts >"$OUT/backend.log" 2>&1) &
else
  (cd packages/backend && NODE_ENV=development PORT=3001 npx tsx src/index.ts >"$OUT/backend.log" 2>&1) &
fi
if [ "$J" = content ]; then
  (cd packages/frontend && QA_CLOCK_DAYS=60 NODE_OPTIONS="--require $ROOT/qa/clock.cjs" npx next start -p 3000 >"$OUT/frontend.log" 2>&1) &
else
  (cd packages/frontend && npx next start -p 3000 >"$OUT/frontend.log" 2>&1) &
fi
for i in $(seq 1 90); do
  curl -sf -m 5 http://localhost:3001/api/sales?limit=1 >/dev/null && curl -s -m 5 -o /dev/null http://localhost:3000/login && break
  sleep 2
done
curl -s -m 5 -o /dev/null -w 'backend %{http_code}\n' "http://localhost:3001/api/sales?limit=1" || { tail -60 "$OUT/backend.log"; exit 1; }
timeout 1080 node qa/journeys/$J.cjs 2>&1 | tee "$OUT/run.log"
CODE=${PIPESTATUS[0]}
grep -aE ' 5[0-9][0-9] |rror' "$OUT/backend.log" | sort | uniq -c | sort -rn | head -60 >"$OUT/backend-errors.txt"
echo "BACKEND ERRORS"; cut -c1-260 "$OUT/backend-errors.txt"
echo "FRONTEND LOG"; grep -aiE "error|⨯" "$OUT/frontend.log" | sort | uniq -c | sort -rn | head -30 | cut -c1-260
echo "PHOTO HOST"; tail -5 "$OUT/photohost.log"
exit "$CODE"
