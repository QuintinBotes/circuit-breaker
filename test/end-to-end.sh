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
# On Windows, node needs C:/... where bash says /tmp/...
command -v cygpath > /dev/null && D=$(cygpath -m "$D")
git init -q && git config user.email a@b.c && git config user.name a
printf 'let cache = new Map()\n' > app.js && git add -A && git commit -qm first || exit 1

failed=0
cb() { node "$PLUGIN/bin/cb" "$@"; }
# A hook that crashes says nothing on stdout, which is also how it allows. Claude Code lets
# the tool run either way, so a crash is marked here or it would pass for a decision.
hook() { printf '%s' "$2" | sh "$H/run.sh" "${1%.mjs}" || echo "CRASHED: $1"; }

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
bash_tool() { printf '{"tool_name":"Bash","tool_input":{"command":"%s"},"tool_response":{"stdout":"12 passed","stderr":"","interrupted":false},"cwd":"%s"}' "$1" "$D"; }
prompt() { printf '{"prompt":"%s","cwd":"%s"}' "$1" "$D"; }
REPORT='STATE: PATCH\nOBSERVATIONS: the cache grows\nHYPOTHESES: H1\nDISCONFIRMING TEST: ./bench\nRESULT: supports\nNEXT ACTION: verify\nBLOCKED BY: nothing'
stop_event() { printf '{"hook_event_name":"Stop","stop_hook_active":'"${1:-false}"',"last_assistant_message":"%s","cwd":"%s"}' "$REPORT" "$D"; }

silent "with no session, an edit is permitted" "$(hook pre-tool-use.mjs "$(tool Write)")"
expect "the start of a session says where the CLI is" 'bin/cb' "$(printf '{"cwd":"%s"}' "$D" | node "$H/session-start.mjs")"

must cb init
out=$(hook pre-tool-use.mjs "$(tool Write)")
expect "an edit, straight away, is denied" '"permissionDecision":"deny"' "$out"
expect "and says which state denied it" 'OBSERVE' "$out"

expect "so is a command that writes" '"permissionDecision":"deny"' "$(hook pre-tool-use.mjs "$(bash_tool 'rm app.js')")"
silent "a command that reads is not" "$(hook pre-tool-use.mjs "$(bash_tool 'cat app.js')")"
expect "a protocol word is answered" 'STATE: OBSERVE' "$(hook user-prompt-submit.mjs "$(prompt "STATUS")")"
silent "and a sentence is not" "$(hook user-prompt-submit.mjs "$(prompt "what is the status of this")")"

must cb hypothesis add --claim "the cache is never evicted" --because "memory grows with request count" --falsifier "memory is flat with eviction disabled" --blames self
must cb transition hypothesize
must cb transition experiment
expect "a run in EXPERIMENT is recorded" 'that run is recorded' "$(hook post-tool-use.mjs "$(bash_tool 'npm test')")"
expect "in the ledger" '12 passed' "$(cb status --json)"
failed_run=$(printf '{"hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_input":{"command":"./repro.sh"},"error":"Exit code 3\\nboom","is_interrupt":false,"cwd":"%s"}' "$D")
expect "so is one that fails" 'recorded as R2 \(exit 3\)' "$(hook post-tool-use.mjs "$failed_run")"
must cb experiment record --hypothesis H1 --run R1 --classification supports
must cb reproduce --command ./repro.sh
must cb hypothesis confirm H1
must cb transition patch --hypothesis H1
silent "the same edit, after the discipline, is permitted" "$(hook pre-tool-use.mjs "$(tool Write)")"
printf 'let cache = new Map()\n// evicted\n' > app.js

out=$(hook stop.mjs "$(stop_event)")
expect "finishing without verifying is blocked" '"decision":"block"' "$out"
expect "and says what is missing" 'no verification has been recorded' "$out"

out=$(hook stop.mjs "$(stop_event true)")
expect "the second time running it says so instead of blocking" 'stopping with the verification unmet' "$out"

must cb transition verify
out=$(cb gate unit --result pass 2>&1)
expect "a gate nothing was run for does not pass" 'nothing on record shows unit passing' "$out"
hook post-tool-use.mjs "$(bash_tool 'npm test')" >/dev/null
hook post-tool-use.mjs "$(bash_tool './repro.sh')" >/dev/null
must cb gate reproduction --result pass --evidence "./repro.sh exits 0"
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
hook post-tool-use.mjs "$(bash_tool 'node --expose-gc bench.js')" >/dev/null
must cb experiment record --hypothesis H2 --classification supports
must cb hypothesis confirm H2
must cb hypothesis verdict H2 --verdict PLAUSIBLE --unresolved "the allocator was never measured"
expect "an uncited one is not patched until a person says so" 'until a person types' "$(cb transition patch --hypothesis H2 2>&1)"

must cb acknowledge H2
expect "and is once they have" 'EXPERIMENT -> PATCH' "$(cb transition patch --hypothesis H2 2>&1)"

expect "somebody else stops the session" 'interrupted in PATCH; H2 is interrupted' "$(cb interrupt)"
out=$(hook pre-tool-use.mjs "$(tool Read)")
expect "and the next tool call is told" 'this session was interrupted in PATCH' "$out"
silent "once" "$(hook pre-tool-use.mjs "$(tool Read)")"


# What hooks.json names has to exist, or the hook is a crash Claude Code ignores.
for script in $(sed -nE 's#.*run\.sh\\" ([a-z-]+)".*#hooks/\1.mjs#p; s#.*(hooks/[a-z-]+\.mjs).*#\1#p' "$H/hooks.json" | sort -u); do
  if [ -f "$PLUGIN/$script" ]; then echo "ok    hooks.json: $script exists"
  else echo "FAIL  hooks.json names $script, which does not exist"; failed=1; fi
done
for event in PreToolUse PostToolUse PostToolUseFailure UserPromptSubmit Stop SessionStart; do
  expect "hooks.json registers $event" "\"$event\"" "$(cat "$H/hooks.json")"
done

exit "$failed"
