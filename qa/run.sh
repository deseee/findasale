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
node qa/seed.cjs || exit 1
node qa/cities.cjs
if [[ $J == csrf* || $J == returns || $J == touched || $J == late || $J == payouts || $J == haul ]]; then
  # the support chat's assistant and the mail sender are a small server on this machine; both keys are made up here
  node qa/seed-csrf.cjs || exit 1
  node qa/seed-returns.cjs || exit 1
  node qa/standin.cjs >"$OUT/standin.log" 2>&1 &
  export ANTHROPIC_BASE_URL=http://localhost:4020 ANTHROPIC_API_KEY=qa-$(openssl rand -hex 8)
  export RESEND_BASE_URL=http://localhost:4020 RESEND_API_KEY=qa-$(openssl rand -hex 8)
  export QA_CLOCK=$OUT/clock CLOCK_ARG="--require $ROOT/qa/clock.cjs --require $ROOT/qa/square.cjs"
fi
# built against an empty database and kept for six hours: made anew at the first visit here
rm -f packages/frontend/.next/server/pages/leaderboard.html packages/frontend/.next/server/pages/leaderboard.json
(cd packages/backend && NODE_OPTIONS="$NODE_OPTIONS ${CLOCK_ARG:-}" NODE_ENV=development PORT=3001 npx tsx src/index.ts >"$OUT/backend.log" 2>&1) &
(cd packages/frontend && npx next start -p 3000 >"$OUT/frontend.log" 2>&1) &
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
