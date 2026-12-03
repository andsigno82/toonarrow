#!/usr/bin/env bash
# Guided release: checks, package dry-run, release commit and tag. Stops before any push or publish.
# Usage: scripts/release.sh [major|minor|patch|x.y.z] [--dry-run]     (npm run release -- [..])
#   no version: releases the version already bumped by `npm run bump` (must be greater than the latest tag).
#   --dry-run:  runs every check and the package dry-run, prints what the commit and tag would be, changes nothing.
set -euo pipefail

cd "$(dirname "$0")/.."

TRAILER='Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'   # how this repo's history signs release commits
VERSION_FILES=(package.json package-lock.json src/proxy.ts)

die() { echo "release: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

spec=""
dry=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    -*) die "unknown option $arg (usage: release [major|minor|patch|x.y.z] [--dry-run])" ;;
    *) [ -z "$spec" ] || die "more than one version given ($spec, $arg)"; spec="$arg" ;;
  esac
done

# --- 1. working tree and branch -------------------------------------------------------------------------------
default_branch="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
default_branch="${default_branch#origin/}"
default_branch="${default_branch:-main}"
branch="$(git symbolic-ref --quiet --short HEAD || true)"
[ "$branch" = "$default_branch" ] || die "on '${branch:-detached HEAD}', releases start from '$default_branch'"

dirty="$(git status --porcelain --untracked-files=all)"
other_dirty=""
bump_dirty=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  path="${line:3}"
  is_version_file=0
  for f in "${VERSION_FILES[@]}"; do [ "$path" = "$f" ] && is_version_file=1; done
  if [ "$is_version_file" = 1 ]; then bump_dirty=1; else other_dirty="$other_dirty
  $line"; fi
done <<< "$dirty"
[ -z "$other_dirty" ] || die "working tree is dirty, commit or stash first:$other_dirty"
if [ -n "$spec" ] && [ "$bump_dirty" = 1 ]; then
  die "${VERSION_FILES[*]} already have uncommitted changes: run without a version to release them, or discard them first"
fi

# --- 2. version -----------------------------------------------------------------------------------------------
tags="$(git tag --list 'v[0-9]*' --sort=-v:refname)"
prev_tag="${tags%%$'\n'*}"
node scripts/bump.ts --check >/dev/null || die "version files disagree (see above)"

restore_on_exit=0
cleanup() {
  if [ "$restore_on_exit" = 1 ]; then
    git checkout -- "${VERSION_FILES[@]}"
    echo "release: --dry-run, version files restored"
  fi
}
trap cleanup EXIT

if [ -n "$spec" ]; then
  step "bump $spec"
  node scripts/bump.ts "$spec"
  [ "$dry" = 0 ] || restore_on_exit=1
fi
version="$(node scripts/bump.ts --check)"
tag="v$version"
echo "version $version (tag $tag, previous ${prev_tag:-none})"

if [ -n "$prev_tag" ]; then
  node -e '
    const p = (v) => v.split(".").map(Number);
    const [a, b] = [p(process.argv[1]), p(process.argv[2])];
    const d = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    process.exit(d > 0 ? 0 : 1);
  ' "$version" "${prev_tag#v}" || die "version $version is not greater than the latest tag $prev_tag (pass major|minor|patch|x.y.z)"
fi
git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null && die "tag $tag already exists"

# --- 3. checks ------------------------------------------------------------------------------------------------
for script in typecheck test build; do
  step "npm run $script"
  npm run "$script" || die "npm run $script failed; nothing committed or tagged (fix it and re-run: the version is already bumped)"
done

# --- 4. package dry-run ---------------------------------------------------------------------------------------
step "npm publish --dry-run"
pack_json="$(mktemp)"
npm publish --dry-run --ignore-scripts --json > "$pack_json" || { cat "$pack_json" >&2; rm -f "$pack_json"; die "npm publish --dry-run failed"; }
node -e '
  const out = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (out.error) { console.error(out.error.summary || JSON.stringify(out.error)); process.exit(1); }
  const j = out.name ? out : Object.values(out)[0];   // npm 11 wraps the result under the package name
  const kb = (n) => (n / 1024).toFixed(1) + " kB";
  console.log(`name:      ${j.name}\nversion:   ${j.version}\nfiles:     ${j.entryCount}\npackage:   ${kb(j.size)}\nunpacked:  ${kb(j.unpackedSize)}`);
  if (j.version !== process.argv[2]) { console.error(`package version ${j.version} != ${process.argv[2]}`); process.exit(1); }
' "$pack_json" "$version" || { rm -f "$pack_json"; die "package check failed"; }
rm -f "$pack_json"

# --- 5. commit and tag ----------------------------------------------------------------------------------------
range="${prev_tag:+$prev_tag..}HEAD"
draft="$(git log "$range" --no-merges --format='%s' | grep -E '^(feat|fix)(\(|!|:)' | sed 's/^/- /' || true)"
[ -n "$draft" ] || echo "release: no feat/fix commits since ${prev_tag:-the start}" >&2

if [ "$dry" = 1 ]; then
  step "dry-run: would commit and tag"
  echo "commit: chore: release $version  (files: ${VERSION_FILES[*]})"
  echo "tag:    $tag (lightweight)"
  echo "body draft:"; printf '%s\n' "${draft:-  (none)}" | sed 's/^/  /'
  echo "trailer: $TRAILER"
  echo "nothing changed."
  exit 0
fi

msg_file="$(mktemp)"
printf '%s\n' "$draft" > "$msg_file"
if [ -t 0 ] && [ -t 1 ]; then
  step "release notes (commit body): editing in ${VISUAL:-${EDITOR:-vi}}"
  ${VISUAL:-${EDITOR:-vi}} "$msg_file"
fi
body="$(cat "$msg_file")"; rm -f "$msg_file"
final="$(mktemp)"
{
  echo "chore: release $version"
  [ -z "${body//[[:space:]]/}" ] || printf '\n%s\n' "$body"
  printf '\n%s\n' "$TRAILER"
} > "$final"

step "commit and tag"
git add -- "${VERSION_FILES[@]}"
git commit --quiet -F "$final"
rm -f "$final"
git tag "$tag"
git log -1 --stat --format='%h %s'

# --- 6. stop before push/publish ------------------------------------------------------------------------------
cat <<DONE

Release $version committed and tagged ($tag, local only). Nothing pushed, nothing published.
Final commands (run them yourself):

  git push origin $default_branch --tags
  npm publish

CI (.github/workflows/ci.yml) only tests pushes to $default_branch and PRs; a tag push triggers nothing and nothing publishes automatically.
To undo before pushing: git tag -d $tag && git reset --hard HEAD~1
DONE
