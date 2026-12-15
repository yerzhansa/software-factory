---
name: spec-pr
description: Takes an accepted ADR to a spec that is ready for a human to read. Writes the spec, opens a draft spec PR, runs fresh /review-spec rounds in herdr, fixes the serious findings, then tells the human. /grill-me starts it by itself. Also use when the user asks to open, review or finish a spec PR. It never merges and never builds.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory`.
> - Paths here that start with `.specify/`, `fleet/`, `.github/` or `.claude/skills/` are in the factory, not in the current project. Use their absolute path (`~/.software-factory/...`).
> - In public repos with gitignored `docs/` (`docsGitignored: true`), ADRs stay local in `docs/adr/`.
> - If `specsGitignored: true` (auto-detected from `.gitignore` or set in `~/.fleet/repos/<id>.json`), specs also stay local on disk in `<repo>/specs/<NNN-slug>/` with **no git branch, no commit, and no GitHub PR** (never `git add -f specs/`). Otherwise (`specsGitignored: false`), specs ship via a draft Spec PR.

# `/spec-pr`: from ADR to "ready for you"

`/grill-me` → **`/spec-pr`** → the human reads and approves (merges PR, or says "go" when `specsGitignored: true`) → `/fleet` builds.

You are the author. A separate fresh agent reviews. Do not review your own spec, and do not stop between steps unless the human is needed.

## 1. Write the spec

1. Resolve the target repo and its rules via `node ~/.software-factory/fleet/resolve-workspace.mjs --cwd "$(pwd)"`. Check `specsGitignored` and `docsGitignored`. If the spec exists, go to step 2.
2. **Choose workspace location based on `specsGitignored`:**
   - **If `specsGitignored: false` (tracked Spec PR):** Create a worktree in the target repo at `<worktreeDir>/docs/<slug>-spec`, on branch `docs/<slug>-spec` from the latest `origin/main`.
   - **If `specsGitignored: true` (local spec mode):** Do **NOT** create a branch or worktree. Write the spec directly in the main repo checkout at `<repo>/specs/<NNN>-<slug>/` (never commit `specs/` and never `git add -f specs/`).
3. Read the whole ADR first. `speckit-specify` does not look for an ADR: it uses only the text it is given. Follow `.claude/skills/speckit-specify/SKILL.md` with the ADR's full text as the feature description. **One milestone per Spec PR:** if the ADR defines multiple milestones (`M1`, `M2`, ...), write this spec for the single active milestone only (`specs/<NNN>-<slug>-m<k>/`) and list later milestones under "Out of scope for this milestone". The ADR wins over its "make informed guesses" step. Mark every guess *(Assumed)*.
4. The spec needs: a short table of the ADR decisions, the flags `target_workspace`, `ui_change` and `stateful_arch` in the frontmatter, explicit cross-repo release dependencies (e.g., `backend` Worker event deployment or website privacy page) if any exist, and a Mermaid diagram of the parts that talk to each other.
5. Make the text easy for a human to read. Read `.claude/skills/humanizer/SKILL.md` and `.claude/skills/asd-ste100/SKILL.md` in full, and apply both to the prose. Change wording only. Then run the checker and fix every finding except text that a user said or typed:

```bash
python3 ~/.software-factory/.claude/skills/asd-ste100/scripts/ste-lint.py --disable synonym-rotation,passive-voice <absolute feature folder>/*.md
```

6. Check that no decision was lost. Every `D-NNN` and `B<n>` in the ADR must be named in the spec:

```bash
node ~/.software-factory/fleet/spec-review.mjs coverage --adr <absolute ADR path> --spec <absolute feature folder>
```

   Exit code 10 lists what is missing. Add each one where it belongs, or say in the spec why it is left out.

## 2. Open the PR *(skip entirely if `specsGitignored: true`)*

- **If `specsGitignored: true`:** Skip step 2 and go straight to step 3 (keep `specs/` local on disk; never commit, push, or open a PR for gitignored `specs/`).
- **If `specsGitignored: false`:**
  1. If the repo is public, take out local paths, key names, private links and personal details. A private ADR must not be linked. Read the whole diff before you push.
  2. Run the repo's own document checks, then commit and push.
  3. Write the PR description in a file, with the repo's template. Say which parts the human should read. Apply `/humanizer` and `/asd-ste100` to it as in step 1.5, and run the same checker on the file. Do this again each time you change the description.
  4. Open a **draft** PR with that file.
  5. Change only spec files in this PR. No app code.

## 3. Review rounds

For each round, starting at 1, run this in the background. It opens a fresh `spec-reviewer` agent via `hc` (`herdr-core`), waits reactively (`hc wait`), and prints the result:

- **Tracked Spec PR (`specsGitignored: false`):**
  ```bash
  node ~/.software-factory/fleet/spec-review.mjs review --spec <absolute feature folder> --pr <PR URL> --round <n> --context <absolute ADR path> [--fleet <fleet-id>]
  ```
- **Local spec mode (`specsGitignored: true`):**
  ```bash
  node ~/.software-factory/fleet/spec-review.mjs review --spec <absolute feature folder> --local --round <n> --context <absolute ADR path> [--fleet <fleet-id>]
  ```

| Exit code | What to do |
| --- | --- |
| 0 | Passed. Go to step 4. |
| 10 | Serious findings. Fix them as below, then run the next round. |
| 3 | The reviewer has a question. Answer it via `hc send <terminal> "<answer>"` (or directly in its Herdr tab) if the ADR answers it; otherwise ask the human. Then re-run the **same** `--round <n>` command so `spec-review.mjs` resumes waiting on that terminal, parses `round-<n>.md`, cleans up the terminal, and clears the blocked alert. |
| 2 | The run failed. Read the message. Start the same round once more. If it fails again, tell the human. |

After a round:
1. Read the report. Check each P0 and P1 against the spec and the code. A reviewer can be wrong.
2. Fix the real P0 and P1 findings, and leave P2 and P3 unless the fix is one line. Update every place that the change touches. Run the checker from step 1.5 again, because fixes bring long sentences back.
3. Never change a decision that the human made in the ADR. Collect those findings as questions, with a recommended answer. Ask them together, one at a time.
4. **If `specsGitignored: false`:** Commit and push. Post one short PR comment: the round, the verdict, what you fixed, and what you did not fix and why. Check it for private details first. **If `specsGitignored: true`:** Keep edits on disk and record a 1-line summary of the round in your final handoff.
5. **Report to Coordinator (if running under `/coordinator`):** After **every** review round — especially on `BLOCK`, any `P0`/`P1` finding, or any fix that touches a cross-milestone contract — send a 1-line `hc send <coordinator>` update (`<fleet>: round <n> <verdict> | P0=<n> P1=<n> | <key blocker & fix / cross-milestone impact> | starting round <n+1> or ready`) so the Coordinator can keep sibling milestones in sync.

Once a round passes, stop. If you still fix small findings after it, note them as edits that no reviewer has read.

Stop after 4 rounds. If serious findings remain, tell the human what they are and what you recommend.

## 4. Tell the human

1. Run this as soon as the review passes:

- **Tracked Spec PR (`specsGitignored: false`):**
  ```bash
  node ~/.software-factory/fleet/spec-review.mjs ready --pr <PR URL> --title "<feature name>"
  ```
- **Local spec mode (`specsGitignored: true`):**
  ```bash
  node ~/.software-factory/fleet/spec-review.mjs ready --local --spec <absolute feature folder> --title "<feature name>"
  ```

2. Tell the human in a few lines: the PR link (or local `spec.md` path when `specsGitignored: true`), how many rounds it took, what to read (goal, decisions, user stories, diagram), each new default that a review added, and any open question.
3. **If `specsGitignored: false`:** Run `gh pr ready <n>` when the required checks pass on the last commit. In the desktop app, turn on Auto-fix and do not poll CI. Elsewhere, use `gh pr checks --watch`. Never merge — the human's merge is the go-ahead for `/fleet`. After merge, run `spec-review.mjs clear --pr <PR URL>`, remove the worktree, and offer to start `/fleet`.
4. **If `specsGitignored: true`:** Wait for the human's `"go"` in chat. Once approved, run `spec-review.mjs clear --local --spec <absolute feature folder>` and offer to start `/fleet` with the absolute `<repo>/specs/<NNN-slug>/spec.md` path.
