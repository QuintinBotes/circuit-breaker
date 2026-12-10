#!/bin/sh
# Starts a hook where a session is open, and costs next to nothing everywhere else.
# Without node, this is also what keeps a hook that fails closed from closing every project.
# Claude Code runs it in the directory the tool call is about.
open() {
  dir=$1
  while [ -n "$dir" ]; do
    [ -e "$dir/.claude/circuit-breaker/state.json" ] && return 0
    case $dir in
      *[/\\]*) dir=${dir%[/\\]*} ;;
      *) return 1 ;;
    esac
  done
  return 1
}
open "$PWD" || open "$CLAUDE_PROJECT_DIR" || exit 0
exec node "${0%/*}/$1.mjs"
