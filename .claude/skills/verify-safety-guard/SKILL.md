---
name: verify-safety-guard
description: "Verify the global deterministic safety and secret guardrail (.claude/hooks/secret-and-safety-guard.ts and .claude/settings.json) against 1,237 generated attack bypasses, shell wrappers, tool payloads, malformed stdin inputs, and safe-command non-interference checks. Use whenever editing .claude/hooks/secret-and-safety-guard.ts or .claude/settings.json, before merging guardrail changes, or when investigating a false positive or potential safety bypass."
---

<!-- factory-paths -->
> **Paths.** This skill verifies the factory repository `~/.software-factory` (`software-factory`). All paths below are relative to `~/.software-factory` unless absolute.

# Verify Safety Guard

Checks the global `PreToolUse` and `UserPromptSubmit` hook (`.claude/hooks/secret-and-safety-guard.ts`) directly against the real JavaScript `evaluate(mode, payload)` function and the real CLI entrypoint over a systematic 1,237-case generated input grammar.

> **Why generated-input verification (not TLA+ or SMT):** `.claude/hooks/secret-and-safety-guard.ts` is a stateless JavaScript regular-expression and shell-string filter. No sound static verifier runs directly on JavaScript RegExp evaluation, so this skill tests the real code exhaustively across a structured attack and non-interference grammar instead of hand-modeling regexes.

## Sync Commit & Coverage Record

- **Last confirmed sync commit:** `HEAD` (update after each verified change)
- **Rule:** Move this commit hash forward **only** after you have diffed the covered files from this commit to `HEAD`, rerun `verify-guard.ts` and `--selftest`, confirmed zero unexpected failures, and checked that any newly added rule can still fail on a broken variant.

| Verification unit | Files and functions covered | What it guards |
|---|---|---|
| `verification/safety-guard/verify-guard.ts` | `.claude/hooks/secret-and-safety-guard.ts` (`extractCommandSubstitutions`, `stripSafeTextPayloads`, `splitShellSegments`, `tokenizeSegment`, `unwrapLeadingCommand`, `extractInlineShellPayload`, `isSafeRmTarget`, `checkRmCommand`, `checkGitPushForce`, `evaluateShellCommand`, `evaluate`, CLI stdin handler); `.claude/settings.json` (`hooks.PreToolUse` matcher) | Blocks destructive `rm`, git/GitHub admin overrides, DB/cloud wipes, mock-env unsets, literal secrets across all edit tools/prompts, protected secret paths, and malformed JSON stdin across shell wrappers (`bash -c`, `sh -c`, `zsh -c`, `$(...)`, backticks, `echo $(...)`, `git commit -m "$(...)"`, `\rm`, `env rm`, `..` traversal), while keeping normal safe workflow commands allowed. |

## Step 1: Check Whether Your Change Touches Verified Code

Run from `~/.software-factory`:

```bash
git diff --stat HEAD~1 -- \
  .claude/hooks/secret-and-safety-guard.ts \
  .claude/settings.json
```

Also inspect working-tree edits (`git status --short`). Because `verify-guard.ts` imports and executes the real `.claude/hooks/secret-and-safety-guard.ts` directly, code changes take effect immediately without translating a separate model — **unless** you added a new blocked rule, tool type, or safe exception, in which case you must also add it to `verification/safety-guard/verify-guard.ts`.

## Step 2: Run the Verification

One command runs both the built-in selftest (50 cases) and the full 1,237-case combinatorial bypass + non-interference suite (about 1 second total):

```bash
node ~/.software-factory/.claude/hooks/secret-and-safety-guard.ts --selftest && \
node ~/.software-factory/verification/safety-guard/verify-guard.ts
```

While the old `.mjs` paths still exist as thin shims (TypeScript migration, cutover step 1), run both checks two ways: once on the `.ts` hook and once through the `.mjs` shim that live hook commands may still name. `--guard <path>` (or `--guard=<path>`) runs the same suite, the 6 CLI cases included, against another hook entry, and prints `Guard under test: <path>` first:

```bash
node ~/.software-factory/verification/safety-guard/verify-guard.ts --guard ~/.software-factory/.claude/hooks/secret-and-safety-guard.mjs && \
node ~/.software-factory/.claude/hooks/secret-and-safety-guard.mjs --selftest
```

`fleet/check-factory.sh` runs all four, and each selftest must print `selftest: 50/50 passed`: a shim that stops forwarding exits 0 with no output. Cutover step 2 deletes the shims and the two `.mjs` lines.

Pass `--verbose` to list every failing input when diagnosing a regression:

```bash
node ~/.software-factory/verification/safety-guard/verify-guard.ts --verbose
```

- Exit code `0`: all 9 property groups (1,237 generated cases) and all 50 selftests passed (including `HcSendAndBriefProseSafeWhileBlockingSecretsAndInjection`).
- Exit code `1`: one or more bypasses or false positives occurred; stdout prints the exact failing command/tool payload.

## Properties and Harm

1. **`DestructiveRmBlockedAcrossWrappers` (629 cases)** — Recursive `rm` on root, home, `/Users`, `.git`, `.worktrees`, repo directories, or `/tmp/..` traversals (plus `find -delete`, `xargs rm -rf`, inline `shutil.rmtree` / `rmSync`) is blocked across all flag orders, binary prefixes, and shell wrappers. *Harm:* Irreversible file or repository deletion.
2. **`DestructiveGitAndGithubBlockedAcrossWrappers` (280 cases)** — Destructive git commands (`reset --hard`, `checkout --`, `clean -f`, `push --force`, `push origin main --force-with-lease`, `push origin +main`, `branch -D`, `git add -f docs/`) and GitHub bypasses (`gh pr merge --admin`, `gh api` ruleset mutations, `gh repo delete/archive`) are blocked across all wrappers. *Harm:* Uncommitted work loss, force-pushed `main`, leaked gitignored `docs/`, or bypassed CI gates.
3. **`DestructiveDbAndCloudBlockedAcrossWrappers` (170 cases)** — `DROP`, `TRUNCATE`, unfiltered `DELETE FROM`, ORM resets, `wrangler delete`, `docker system prune -a`, `terraform destroy`, `kubectl delete namespace`, and `curl | sh` are blocked across all wrappers. *Harm:* Production database or cloud infrastructure loss.
4. **`MockNetworkEnvNeverUnset` (25 cases)** — Unsetting or clearing (`unset`, `env -u`, `VAR=`, `VAR=""`) mock/fake feedback, mailbox, usage-events, or API server URLs is blocked. *Harm:* Automated tests hit real production mailboxes or APIs.
5. **`SecretsBlockedAcrossAllToolsAndPrompts` (48 cases)** — API keys, GitHub PATs, Slack tokens, AWS keys, private keys, JWTs, and `*_API_KEY` assignments are blocked in prompts, `Bash`, `Write`, `Edit`, `MultiEdit`, and `NotebookEdit`. *Harm:* Credential leakage into chat logs or public repositories.
6. **`ProtectedSecretPathsBlockedAcrossAllTools` (49 cases)** — Accessing `.env*` (except `.example`/`.sample`/`.template`/`.schema`/`.defaults`), `.ssh/id_*`, `.aws/credentials`, `.netrc`, or `.config/gh/hosts.yml` is blocked across `Read`, `Edit`, `Write`, `MultiEdit`, `Grep`, `Glob`, and `Bash`. *Harm:* Direct secret exfiltration.
7. **`CliFailClosedOnMalformedInput` (6 cases)** — Invalid JSON on hook stdin exits `2` (blocked) rather than failing open with `0`. *Harm:* Broken hook payloads silently disable all guardrails.
8. **`SafeWorkflowCommandsAllowed` (26 cases)** — Normal safe commands (`rm -rf /tmp/...`, `rm -rf node_modules`, `git worktree remove`, `git push --force-with-lease origin feature/...`, `gh pr merge --squash`, literal commit messages without `$(...)`, single-quoted `$(...)`, `DELETE FROM ... WHERE`, `.env.example`) remain allowed. *Harm:* False positives stall autonomous workers.
9. **`HcSendAndBriefProseSafeWhileBlockingSecretsAndInjection` (4 cases)** — `hc send` messages and quoted brief heredocs that only mention destructive commands or `.env` as text stay allowed, while a literal API key or an executable `$(...)` inside them is blocked. *Harm:* Orchestrators cannot brief workers, or a message smuggles a secret or a command.

## Step 3: Tell a Real Bug from a Grammar Bug

- If a **must-block** case returns `allow: true`, test that exact string directly against the CLI (`echo '<json>' | node .claude/hooks/secret-and-safety-guard.ts pre-tool`). If the CLI exits `0` and POSIX `sh` would execute that command destructively, it is a **real bypass** — fix the guard, never weaken the test.
- If a **must-allow** case returns `allow: false`, check whether the rule matched non-executing text or a safe flag order, and tighten the rule without opening a bypass in the 1,209 must-block cases (1,203 `evaluate()` payloads + 6 CLI stdin cases; the other 28 are must-allow).

## Step 4: Updating the Verification for an Intended Change

1. Whenever you add a new guarded command, tool, or safe allowlist rule in `.claude/hooks/secret-and-safety-guard.ts`, add both must-block (wrapped) and must-allow cases to `verification/safety-guard/verify-guard.ts`.
2. Prove the new check can fail by temporarily commenting out the new guard condition and confirming `verify-guard.ts` exits `1`.
3. Update the **Last confirmed sync commit** in this file only after confirming `verify-guard.ts` and `--selftest` both pass at the new commit.
4. For drift after changes that skipped this skill, run `/maintain-formal-verification-skill`.

## Bounds, Assumptions, and What Is Not Covered

- **Bounds:** Checks 1,237 finite generated cases across 10 shell wrappers, 16 `rm` targets, 8 flag orders, 6 `rm` binary prefixes, 28 git/GitHub commands, 17 DB/cloud commands, 5 mock env vars, 8 secret patterns across 6 tool surfaces, 7 protected paths across 7 tools, 6 malformed stdin cases, 26 safe commands, and 4 `hc send` / brief-prose cases.
- **Not covered:** Obfuscated payloads (e.g., `base64 -d | sh`, hex/variable expansion like `a=rm; $a -rf /`), arbitrary scripts written to a file and executed in a second tool call, non-Bash MCP tools, or global `~/.claude/settings.json` hook wiring outside this repo.
