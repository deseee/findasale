#!/usr/bin/env bash
set -euo pipefail
source qa/env.sh
cd packages/frontend
npx next build
