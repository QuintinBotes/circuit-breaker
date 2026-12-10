#!/bin/bash
# Real Claude Code hook payloads through the real hooks. Every step states what it expects,
# and one that gets something else fails the script.
set -u
PLUGIN=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
H="$PLUGIN/hooks"
# The developer's own git hooks and settings have no business in here.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset CLAUDE_PROJECT_DIR
D=$(mktemp -d)
trap 'cd / && rm -rf "$D"' EXIT
cd "$D" || exit 1
git init -q && git config user.email a@b.c && git config user.name a
printf 'let cache = new Map()\n' > app.js && git add -A && git commit -qm first || exit 1

failed=0
cb() { node "$PLUGIN/bin/cb" "$@"; }
hook() { printf '%s' "$2" | node "$H/$1"; }

# expect <what> <pattern> <output>: the output has to contain the pattern.
expect() {
  if grep -qE -- "$2" <<< "$3"; then echo "ok    $1"
  else echo "FAIL  $1"; echo "      wanted: $2"; echo "      got:    ${3:-(nothing)}"; failed=1; fi
}
# silent <what> <output>: a hook with nothing to say is a hook that allows.
silent() {
  if [ -z "$2" ]; then echo "ok    $1"
  else echo "FAIL  $1"; echo "      wanted silence, got: $2"; failed=1; fi
}
# must <command...>: setup, which has to work or nothing after it means anything.
must() { "$@" > /dev/null || { echo "FAIL  setup: $*"; failed=1; }; }

tool() { printf '{"tool_name":"%s","tool_input":{"file_path":"app.js"},"cwd":"%s"}' "$1" "$D"; }
REPORT='STATE: PATCH\nOBSERVATIONS: the cache grows\nHYPOTHESES: H1\nDISCONFIRMING TEST: ./bench\nRESULT: supports\nNEXT ACTION: verify\nBLOCKED BY: nothing'
stop_event() { printf '{"hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":"%s","cwd":"%s"}' "$REPORT" "$D"; }

must cb init
out=$(hook pre-tool-use.mjs "$(tool Write)")
expect "an edit, straight away, is denied" '"permissionDecision":"deny"' "$out"
expect "and says which state denied it" 'OBSERVE' "$out"

must cb hypothesis add --claim "the cache is never evicted" --because "memory grows with request count" --falsifier "memory is flat with eviction disabled" --blames self
must cb transition hypothesize
must cb transition experiment
must cb experiment record --hypothesis H1 --command "node bench.js" --exit 0 --classification supports
must cb hypothesis confirm H1
must cb transition patch --hypothesis H1
silent "the same edit, after the discipline, is permitted" "$(hook pre-tool-use.mjs "$(tool Write)")"
printf 'let cache = new Map()\n// evicted\n' > app.js

out=$(hook stop.mjs "$(stop_event)")
expect "finishing without verifying is blocked" '"decision":"block"' "$out"
expect "and says what is missing" 'no verification has been recorded' "$out"

must cb transition verify
must cb gate reproduction --result pass --evidence "./repro exits 0"
must cb gate unit --result pass --evidence "12 passed"
silent "finishing after recording the gates is allowed" "$(hook stop.mjs "$(stop_event)")"

printf 'let cache = new Map()\n// evicted\n// and again\n' > app.js
out=$(hook stop.mjs "$(stop_event)")
expect "one more line after that verification blocks again" '"decision":"block"' "$out"
expect "because it is stale" 'stale' "$out"

must cb hypothesis add --claim "v8 never collects the retained maps" --because "heap grows across gc" \
  --falsifier "a forced gc drops the retained set" --blames external
must cb transition hypothesize
expect "a claim that blames the runtime has to be grounded first" 'H2 blames something outside' "$(cb transition experiment 2>&1)"

must cb hypothesis ground H2 --undocumented "searched the v8 release notes and the bug tracker"
must cb transition experiment
must cb experiment record --hypothesis H2 --command "node --expose-gc bench.js" --exit 0 --classification supports
must cb hypothesis confirm H2
must cb hypothesis verdict H2 --verdict PLAUSIBLE --unresolved "the allocator was never measured"
expect "an uncited one is not patched until a person says so" 'until a person types' "$(cb transition patch --hypothesis H2 2>&1)"

must cb acknowledge H2
expect "and is once they have" 'EXPERIMENT -> PATCH' "$(cb transition patch --hypothesis H2 2>&1)"

expect "somebody else stops the session" 'interrupted in PATCH; H2 is interrupted' "$(cb interrupt)"
out=$(hook pre-tool-use.mjs "$(tool Read)")
expect "and the next tool call is told" 'this session was interrupted in PATCH' "$out"
silent "once" "$(hook pre-tool-use.mjs "$(tool Read)")"

exit "$failed"
