#!/usr/bin/env bash
set -euo pipefail

FACTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "=== Fleet v4 Local Self-Verification ($FACTORY) ==="

TSC="$FACTORY/node_modules/.bin/tsc"
if [ ! -x "$TSC" ]; then
  echo "check-factory: $TSC is missing. Run \`npm ci\` in $FACTORY first (devDependencies: typescript, @types/node)." >&2
  exit 1
fi

echo ""
echo "[1/8] TypeScript strict typecheck (tsc --noEmit)..."
(cd "$FACTORY" && "$TSC" --noEmit -p tsconfig.json)
echo "tsc --noEmit: OK"

echo ""
echo "[2/8] Formal verification (6 TLA+ models + parser, hc contract and fail-closed checks)..."
node "$FACTORY/verification/factory-control-plane/verify.ts"

echo ""
echo "[3/8] Safety guard combinatorial verifier (1,237 cases: .ts hook, then through the .mjs shim)..."
node "$FACTORY/verification/safety-guard/verify-guard.ts"
node "$FACTORY/verification/safety-guard/verify-guard.ts" --guard "$FACTORY/.claude/hooks/secret-and-safety-guard.mjs"

echo ""
echo "[4/8] Safety guard built-in selftest (.ts and .mjs shim)..."
node "$FACTORY/.claude/hooks/secret-and-safety-guard.ts" --selftest
node "$FACTORY/.claude/hooks/secret-and-safety-guard.mjs" --selftest

echo ""
echo "[5/8] Heavy slot-lock selftest..."
node "$FACTORY/fleet/slot-lock.ts" --selftest

echo ""
echo "[6/8] Spec review & next-milestone selftests..."
node "$FACTORY/fleet/spec-review.ts" --selftest
node "$FACTORY/fleet/next-milestone.ts" --selftest

echo ""
echo "[7/8] Workspace auto-discovery & quota smoke..."
node "$FACTORY/fleet/resolve-workspace.ts" --cwd "$FACTORY" >/dev/null
# quota.ts only reads Claude's local usage file and prints "no quota history"
# when it is absent (CI, fresh machines); it needs no hc or credentials.
node "$FACTORY/fleet/quota.ts" --short >/dev/null
echo "workspace + quota smoke: OK"

echo ""
echo "[8/8] .mjs shim proof (every old .mjs path behaves like its .ts file)..."
node "$FACTORY/shims/prove-shims.ts"

echo ""
echo "ALL FLEET v4 SELF-CHECKS PASSED."
