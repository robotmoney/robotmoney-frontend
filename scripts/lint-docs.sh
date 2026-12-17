#!/usr/bin/env bash
# Doc-correctness check (issue #165): the one CI check every docs-only PR can
# still trigger, since every code-check workflow (e2e, integration) carries a
# `paths-ignore: ['**.md','**.txt']` bypass and therefore never runs on a diff
# that touches only Markdown. Per the CI taxonomy, the `doc-correctness` class
# is the sole exception that MUST run on docs-only PRs — this script is that
# check. It stays intentionally lightweight (no prose linter dependency):
#
#   1. every docs/**/*.md filename (docs/, docs/runbooks/, docs/archive/ —
#      excluding docs/code-review/ point-in-time artifacts) is kebab-case
#      (repo convention, decided 2026-07-10 after SCREAMING_SNAKE/Caps-Dash
#      drift).
#   2. no tracked *.md file contains an unresolved git conflict marker.
#   3. no tracked docs/*.md file is empty.
#   4. the IC swarm docs (issue #187) never regress to the legacy
#      /api/ic/submit design: no reference to /api/ic/submit or the
#      x-ic-key header, per that issue's own acceptance criterion.
#   5. no current doc names the retired `rm_migrator` role (issue #1026
#      criterion 3, D47). The only allowed hits are the D46/D47 history in
#      docs/decisions.md and the one "There is no rm_migrator" line in
#      smoke-production-spec.md §3. docs/archive/ is history and is not scanned.
#      scripts/tests/unit/docs-no-rm-migrator.test.ts holds the same rule and
#      its red controls.
#   7. docs/decisions.md records D66 (production data changes only through a
#      migration, owner 2026-10-09), and no current doc says a subject's
#      scheduling columns change "only through the admin API" (issue 1312).
#   8. docs/technical/analyst-sdk-requirements.md section 2 states the tuning
#      principle: clients can tune every analysis (issue 1513).
#   9. every relative Markdown link anchor in docs/**/*.md resolves: a
#      `path.md#frag` or `#frag` link names an explicit id or a GitHub heading
#      slug in its target (scripts/check-doc-anchors.ts). docs/archive/ and
#      docs/code-review/ are history and are not scanned.
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"

fail=0
err() { echo "FAIL: $*" >&2; fail=1; }

# 1. kebab-case filenames under docs/ (including docs/runbooks/ and
#    docs/archive/; docs/code-review/ is excluded — its files are dated
#    point-in-time review artifacts)
for f in docs/*.md docs/runbooks/*.md docs/archive/*.md; do
  [ -e "$f" ] || continue
  base="$(basename "$f")"
  if ! [[ "$base" =~ ^[a-z0-9]+(-[a-z0-9]+)*\.md$ ]]; then
    err "$f is not kebab-case (expected lowercase-with-hyphens.md)"
  fi
done

# 2. no unresolved conflict markers in any tracked markdown file
conflict_files="$(git grep -lE '^(<<<<<<<|=======|>>>>>>>)( |$)' -- '*.md' 2>/dev/null || true)"
if [ -n "$conflict_files" ]; then
  while IFS= read -r f; do
    err "$f contains an unresolved git conflict marker"
  done <<<"$conflict_files"
fi

# 3. no empty docs/*.md files
for f in docs/*.md docs/runbooks/*.md docs/archive/*.md; do
  [ -e "$f" ] || continue
  if [ ! -s "$f" ]; then
    err "$f is empty"
  fi
done

# 4. IC swarm docs (issue #187) must never reference the legacy
#    /api/ic/submit endpoint or its x-ic-key header.
ic_docs=(
  "frontend/public/views/docs/investment-swarm/participation.html"
  "frontend/public/views/docs/investment-swarm/api-reference.html"
)
for f in "${ic_docs[@]}"; do
  [ -e "$f" ] || continue
  if grep -qE '/api/ic/submit|x-ic-key' "$f"; then
    err "$f still references the legacy /api/ic/submit endpoint or x-ic-key header (issue #187 AC1)"
  fi
done

# 4b. Every in-document anchor link in docs/decisions.md resolves: `(#x)` must
#     name an `<a id="x">` anchor or a heading whose slug is `x`. An amendment
#     that links to a decision or another amendment fails loudly when the anchor
#     it names is missing (issue 1272).
decisions_doc="docs/decisions.md"
if [ -f "$decisions_doc" ]; then
  anchors="$(grep -o '<a id="[^"]*"></a>' "$decisions_doc" | sed 's/<a id="\([^"]*\)"><\/a>/\1/')"
  headings="$(grep -E '^#{1,6} ' "$decisions_doc" | sed -E 's/^#+ //' | tr 'A-Z' 'a-z' | sed -E 's/[^a-z0-9 _-]//g; s/ /-/g')"
  for ref in $(grep -o '](#[^)]*)' "$decisions_doc" | sed 's/](#\(.*\))/\1/' | sort -u); do
    # grep -q may close its input early. Here-strings avoid a printf SIGPIPE
    # being mistaken for a missing anchor under the script's pipefail setting.
    if ! grep -qx "$ref" <<<"$anchors" && ! grep -q "^$ref" <<<"$headings"; then
      err "$decisions_doc links to #$ref, which no anchor or heading provides"
    fi
  done
fi

# 5. `rm_migrator` appears only in D46/D47 history and smoke-production-spec §3.
#    The allowed ranges are found by anchor and heading, not by line number, so
#    an edit above them does not move the goalposts. A missing anchor or heading
#    allows nothing, which fails loudly instead of passing quietly. In §3 only
#    one line may name the role, and that line must still say "There is no
#    rm_migrator": a §3 line rewritten to use the role gets no exemption.
decisions="docs/decisions.md"
smoke_spec="docs/technical/smoke-production-spec.md"
d46="$(grep -n '<a id="d46"></a>' "$decisions" 2>/dev/null | head -1 | cut -d: -f1)"
d48="$(grep -n '<a id="d48"></a>' "$decisions" 2>/dev/null | head -1 | cut -d: -f1)"
s3="$(grep -n '^## 3\. ' "$smoke_spec" 2>/dev/null | head -1 | cut -d: -f1)"
s4="$(grep -n '^## 4\. ' "$smoke_spec" 2>/dev/null | head -1 | cut -d: -f1)"
spec_hits=0
migrator_hits="$(git grep -n rm_migrator -- docs ':!docs/archive' 2>/dev/null || true)"
if [ -n "$migrator_hits" ]; then
  while IFS=: read -r f line text; do
    if [ "$f" = "$decisions" ] && [ -n "$d46" ] && [ -n "$d48" ] \
      && [ "$line" -gt "$d46" ] && [ "$line" -lt "$d48" ]; then
      continue
    fi
    if [ "$f" = "$smoke_spec" ] && [ -n "$s3" ] && [ -n "$s4" ] \
      && [ "$line" -gt "$s3" ] && [ "$line" -lt "$s4" ] && [ "$spec_hits" -eq 0 ] \
      && printf '%s\n' "$text" | grep -qE 'There is no `?rm_migrator`?'; then
      spec_hits=1
      continue
    fi
    err "$f:$line names rm_migrator; only D46/D47 history and smoke-production-spec §3 may (issue #1026)"
  done <<<"$migrator_hits"
fi

# 7. The 2026-10-09 rule "production data changes only through a migration" is
#    a recorded decision (D66, issue 1312), and no current doc still says a
#    subject's scheduling columns change "only through the admin API": that
#    phrasing predates the rule and was contradicted by migrations 0117 and
#    0121. docs/archive/ and docs/post-mortems/ are history and are not
#    scanned. scripts/tests/unit/docs-migration-rule-decision.test.ts holds the
#    same rule and its red controls.
if ! grep -qE '^## D66 — Production data changes only through a migration \(owner, 2026-10-09\)' docs/decisions.md 2>/dev/null; then
  err "docs/decisions.md lacks the D66 entry recording the 2026-10-09 migration rule (issue 1312)"
fi
#    The phrase is matched across a line wrap: each file is read with
#    newlines folded to spaces before the grep, so "only through the admin\n
#    API" is caught too.
while IFS= read -r f; do
  [ -n "$f" ] || continue
  if tr '\n' ' ' <"$f" | grep -q -i -E 'only (through|via|by) the +\*{0,2}admin +API'; then
    err "$f says scheduling columns change only through the admin API; on a deployed stack they change by migration (D66, issue 1312)"
  fi
done <<<"$(git ls-files -- 'docs/*.md' 'docs/**/*.md' ':!docs/archive' ':!docs/post-mortems' 2>/dev/null || true)"

# 8. The analyst SDK requirements state the tuning principle (issue 1513,
#    owner 2026-10-29): clients can tune every analysis, constants are options
#    with defaults, strategy steps are callbacks, building blocks are exported.
#    Each of the four phrases must appear in section 2 (Principles).
sdk_req="docs/technical/analyst-sdk-requirements.md"
if [ -f "$sdk_req" ]; then
  principles="$(awk '/^## 2\. Principles/{on=1; next} /^## /{on=0} on' "$sdk_req" | tr '\n' ' ')"
  for phrase in "Clients can tune every analysis" "Constants are options with defaults" "Strategy steps are callbacks" "Building blocks are exported"; do
    if ! grep -qF "$phrase" <<<"$principles"; then
      err "$sdk_req section 2 lacks the tuning principle phrase \"$phrase\" (issue 1513)"
    fi
  done
fi

# 9. Every relative link anchor in docs/**/*.md resolves to an explicit id or a
#    GitHub heading slug in its target file. The rules and a planted broken
#    link live in scripts/tests/unit/check-doc-anchors.test.ts.
#    LINT_DOCS_SKIP_ANCHORS=1 is for the throwaway partial trees the
#    check 5 and 7 unit tests build, whose cross-doc links cannot resolve.
if [ "${LINT_DOCS_SKIP_ANCHORS:-}" != "1" ]; then
  if ! bun "$ROOT/scripts/check-doc-anchors.ts"; then
    err "docs/**/*.md links to anchors that do not exist (see the list above)"
  fi
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi

echo "docs lint OK"
