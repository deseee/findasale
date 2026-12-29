#!/usr/bin/env bash
# Vercel "Ignored Build Step" — referenced by vercel.json "ignoreCommand".
# Contract (Vercel): exit 1 => BUILD, exit 0 => SKIP the build.
#
# PREVIEWS (2026-12-29): branch previews are SKIPPED unless someone asks for one.
# 48 of 70 finished builds in two days were previews nobody opened, and builds are
# the cost driver. CI checks every pull request without them. To get a
# preview, put "[preview]" in the commit message (an empty commit works) or push to
# a branch whose name starts with "preview/": both always BUILD. This applies only
# when VERCEL_ENV is exactly "preview"; production, and any run where VERCEL_ENV is
# missing, follow the policy below unchanged.
# CI does not run "next build", so a PR touching next.config.js, package.json or the page structure should carry [preview] in its last commit.
#
# Policy: SKIP when a commit changed NOTHING outside documentation
# (claude_docs/** and any *.md anywhere) OR outside paths with zero relation
# to the frontend build (packages/backend/src, packages/backend's production
# Dockerfile/jest config, packages/database/prisma, .github/,
# scripts/, cloudflare/, services/, ai-config/, brand/, root *.sql files,
# railway.toml, railway.staging.toml, push.ps1, .githooks/, .claude/, lighthouserc.json,
# packages/backend/scripts and packages/backend/docs, and ROOT-LEVEL ONLY (glob, no
# recursion) *.ps1/*.docx/*.pdf/*.skill/*.png/*.svg/*.jsx files -- added 2026-10-03,
# Patrick-approved. Root-level only on purpose: packages/frontend/public holds real
# images/PDFs that DO change the build output). NOTE: repo-root extension/ was
# REMOVED from this list 2026-09-18 -- packages/frontend/scripts/zip-extension.mjs
# reads it directly and packages it into public/downloads/ as part of THIS
# frontend's own build output, so an extension-only change is NOT frontend-
# irrelevant and must always trigger a build (confirmed live bug: commit
# fc6291846 was wrongly skipped). Package manifests and
# lockfiles (package.json at any level, pnpm-lock.yaml, pnpm-workspace.yaml)
# are deliberately EXCLUDED from this skip list -- they always BUILD (see
# ADR 2026-07-19). Any other non-doc change, or any uncertainty, BUILDS.
set -uo pipefail

if [ "${VERCEL_ENV:-}" = "preview" ]; then
  if [[ "${VERCEL_GIT_COMMIT_MESSAGE:-}" == *"[preview]"* || "${VERCEL_GIT_COMMIT_REF:-}" == preview/* ]]; then
    echo "vercel-ignore: preview requested -> BUILD"
    exit 1
  fi
  echo "vercel-ignore: preview build not requested (add [preview] to the commit message) -> SKIP build"
  exit 0
fi

# Anchor to the repo root so pathspecs are evaluated repo-wide, not from the
# Vercel root dir (packages/frontend). Without this, backend/schema changes
# would be invisible and a real deploy could be skipped.
ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "vercel-ignore: no git root -> BUILD"; exit 1; }
cd "$ROOT"

# S1148: HEAD-is-a-merge-commit guard. Confirmed live bug 2026-07-22: commit
# d3a4aede (a merge of origin/main into a local branch that already had
# 3bee5133, the Vercel Option B SSR-routing change) was silently SKIPPED.
# VERCEL_GIT_PREVIOUS_SHA was not usable and the HEAD^ fallback resolved to
# the merge commit's FIRST PARENT (3bee5133 itself) -- which already
# contained the real frontend changes, so the diff against it showed only
# the second parent's doc/workflow commits and the script wrongly concluded
# "docs only". A merge commit can smuggle real changes past a single-parent
# diff this way. Never trust single-parent diffing for merge commits --
# always BUILD instead. Merge commits are rare on this repo (most "pushes"
# are single commits or fast-forwards); the extra build minutes this costs
# are negligible next to silently never deploying a real change.
if git rev-parse -q --verify HEAD^2 >/dev/null 2>&1; then
  echo "vercel-ignore: HEAD is a merge commit -> BUILD (S1148 guard)"
  exit 1
fi

# Compare against the last DEPLOYED commit, not just HEAD^. A multi-commit
# push (e.g. a code commit followed by a docs-only wrap commit) means HEAD^
# is NOT "the last deploy" -- it's whatever commit happens to sit directly
# below HEAD in this push. Diffing HEAD^..HEAD alone silently loses every
# non-doc change from earlier commits in the same push (confirmed bug,
# S1066 2026-07-03: a 20-workflow + 3-component fix landed in one commit
# immediately followed by a STATE.md-only commit; Vercel built HEAD^..HEAD,
# saw only STATE.md, and skipped the real deploy).
PREV="${VERCEL_GIT_PREVIOUS_SHA:-}"
if [ -n "$PREV" ] && ! git cat-file -e "${PREV}^{commit}" >/dev/null 2>&1; then
  # S1148 (cont., 2026-07-22): Vercel's build environment does a SHALLOW
  # clone. VERCEL_GIT_PREVIOUS_SHA can be correctly set to the real
  # last-deployed commit and still fail `git cat-file -e` simply because
  # that commit's history isn't present in the shallow clone -- NOT because
  # there's no previous deployment. Confirmed live bug: a normal 3-commit
  # push (one of the commits a real change to THIS script) got silently
  # SKIPPED because the shallow-clone check fell straight through to the
  # HEAD^ fallback below, which re-introduces the exact S1066 multi-commit
  # under-counting bug this PREV logic exists to prevent. Before giving up,
  # try to deepen the clone just enough to reach $PREV. Bound the fetch and
  # guard it so a network hiccup at this build stage can't hang or crash the
  # step -- on any failure we fall through to the HEAD^ fallback exactly as
  # before, preserving the "uncertain -> BUILD" philosophy.
  timeout 20 git fetch --quiet --deepen=50 origin "$PREV" >/dev/null 2>&1 || true
  if ! git cat-file -e "${PREV}^{commit}" >/dev/null 2>&1; then
    timeout 20 git fetch --quiet --unshallow origin >/dev/null 2>&1 || true
  fi
fi
if [ -z "$PREV" ] || ! git cat-file -e "${PREV}^{commit}" >/dev/null 2>&1; then
  # No previous-deployment SHA available (first deploy, or Vercel didn't set
  # it), or still unreachable even after attempting to deepen the clone ->
  # fall back to HEAD^, but only if it's reachable.
  if git rev-parse HEAD^ >/dev/null 2>&1; then
    PREV="HEAD^"
  else
    echo "vercel-ignore: no previous commit reachable -> BUILD"
    exit 1
  fi
fi

# NOTE (ADR 2026-07-19, Option A): package manifests/lockfiles must NEVER be
# added to this exclude list. pnpm workspaces run a single
# `pnpm install --frozen-lockfile` across the whole monorepo before building
# any one package, so a manifest/lockfile change anywhere can affect the
# frontend's install step even when no frontend source changed. Keep
# package.json (root or any package), pnpm-lock.yaml, and pnpm-workspace.yaml
# OUT of this exclude list -- they must always trigger a build.
changed_non_doc=$(git diff --name-only "$PREV" HEAD -- . \
  ":(exclude,top)claude_docs" \
  ":(exclude,top)*.md" \
  ":(exclude,top)**/*.md" \
  ":(exclude,top)packages/backend/src" \
  ":(exclude,top)packages/backend/Dockerfile.production" \
  ":(exclude,top)packages/backend/jest.config*" \
  ":(exclude,top)packages/database/prisma" \
  ":(exclude,top).github" \
  ":(exclude,top)scripts" \
  ":(exclude,top)cloudflare" \
  ":(exclude,top)services" \
  ":(exclude,top)ai-config" \
  ":(exclude,top)brand" \
  ":(exclude,top)*.sql" \
  ":(exclude,top)railway.toml" \
  ":(exclude,top)railway.staging.toml" \
  ":(exclude,top)push.ps1" \
  ":(exclude,top).githooks" \
  ":(exclude,top).claude" \
  ":(exclude,top)lighthouserc.json" \
  ":(exclude,top)packages/backend/scripts" \
  ":(exclude,top)packages/backend/docs" \
  ":(exclude,top,glob)*.ps1" \
  ":(exclude,top,glob)*.docx" \
  ":(exclude,top,glob)*.pdf" \
  ":(exclude,top,glob)*.skill" \
  ":(exclude,top,glob)*.png" \
  ":(exclude,top,glob)*.svg" \
  ":(exclude,top,glob)*.jsx")

if [ -z "$changed_non_doc" ]; then
  echo "vercel-ignore: only docs/markdown changed -> SKIP build"
  exit 0
fi

echo "vercel-ignore: non-doc changes detected -> BUILD"
echo "$changed_non_doc" | head -20
exit 1
