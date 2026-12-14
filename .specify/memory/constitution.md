# Fleet Factory Constitution (Repo-Agnostic Core Principles)

These baseline invariants apply across every project run through `/fleet` unless overridden by a target repository's own `CLAUDE.md` or `constitution.md`:

1. **Proof Over Claims:** Never declare work "done and verified" without real command output, behavioral tests, and applicable visual/video/formal proof on the current commit (`headSha`).
2. **Spec & Code Stay in Sync:** Any behavioral change updates `spec.md` (or `Deviations from spec`) in the same PR. Out-of-scope / next-release features must not leak in.
3. **Fresh Unbiased Verification:** Reviewers and verifiers run in fresh contexts, never edit tracked repo files, never receive the builder's summary as fact, and never peer-chat with builders.
4. **Able to Fail:** Every critical behavioral test and formal property must be proven capable of failing on a broken variant of the code it guards.
5. **Deterministic Guardrails First:** Never bypass secrets protection, mock-network isolation, CI checks (`gh pr merge --admin`), or gitignore rules (never `git add -f` gitignored local docs).
6. **Human Gates Stay Human:** Releases (`Version Packages`), production deploys, app store submissions, paid billing, and destructive data deletions always require explicit operator approval.
