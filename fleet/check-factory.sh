#!/usr/bin/env bash
set -euo pipefail

FACTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "=== Fleet v4 Local Self-Verification ($FACTORY) ==="

echo ""
echo "[1/6] Formal verification (6 TLA+ models + JS parser properties)..."
node "$FACTORY/verification/factory-control-plane/verify.mjs"

echo ""
echo "[2/6] Safety guard combinatorial verifier (1,200+ cases)..."
node "$FACTORY/verification/safety-guard/verify-guard.mjs"

echo ""
echo "[3/6] Safety guard built-in selftest..."
node "$FACTORY/.claude/hooks/secret-and-safety-guard.mjs" --selftest

echo ""
echo "[4/6] Heavy slot-lock selftest..."
node "$FACTORY/fleet/slot-lock.mjs" --selftest

echo ""
echo "[5/6] Spec review & next-milestone selftests..."
node "$FACTORY/fleet/spec-review.mjs" --selftest
node "$FACTORY/fleet/next-milestone.mjs" --selftest

echo ""
echo "[6/6] Workspace auto-discovery & quota smoke..."
node "$FACTORY/fleet/resolve-workspace.mjs" --cwd "$FACTORY" >/dev/null
node "$FACTORY/fleet/quota.mjs" --short >/dev/null
echo "workspace + quota smoke: OK"

echo ""
echo "ALL FLEET v4 SELF-CHECKS PASSED."
