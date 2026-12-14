#!/usr/bin/env bash
# Stop hook for coding agents: hold the agent once when the TypeScript it changed does not type-check.
# Wired up in .claude/settings.json, which Claude Code and Copilot CLI both read. Both keep working on
# {"decision": "block", "reason": ...} and set stop_hook_active on the next stop.
input=$(cat)
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 0

# Changes not yet on the upstream branch, committed or not, plus untracked files.
{ git diff --name-only '@{upstream}' 2>/dev/null || git diff --name-only HEAD; git ls-files --others --exclude-standard; } |
  grep -qE '\.(ts|tsx)$' || exit 0

if ! command -v pnpm >/dev/null; then
  echo '{"systemMessage": "Typecheck hook skipped: pnpm is not on PATH."}'
  exit 0
fi

out=$(pnpm typecheck 2>&1) && exit 0

# Second try in a row: let the agent stop so it cannot loop, but tell the user.
if printf '%s' "$input" | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0, "utf8")).stop_hook_active === true ? 0 : 1)' 2>/dev/null; then
  echo '{"systemMessage": "Typecheck is still failing. The agent was allowed to stop to avoid a loop."}'
  exit 0
fi

errors=$(printf '%s\n' "$out" | grep -E 'error TS|ERROR|Failed' | head -30)
{
  echo 'Typecheck failed. Fix these errors before saying the work is done:'
  # A failure that matches none of those words still has to show something.
  printf '%s\n' "${errors:-$(printf '%s\n' "$out" | tail -30)}"
} | node -e 'console.log(JSON.stringify({ decision: "block", reason: require("fs").readFileSync(0, "utf8") }))'
