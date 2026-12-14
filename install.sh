#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FACTORY_LINK="$HOME/.software-factory"

echo "Installing software-factory from: $REPO_DIR"

# 1. Link ~/.software-factory -> this checkout (without clobbering a real directory)
if [ -L "$FACTORY_LINK" ] || [ ! -e "$FACTORY_LINK" ]; then
  ln -sfn "$REPO_DIR" "$FACTORY_LINK"
  echo "  linked $FACTORY_LINK -> $REPO_DIR"
else
  echo "  warning: $FACTORY_LINK exists and is not a symlink; skipping link" >&2
fi

# 2. Expose skills to ~/.claude/skills and ~/.agents/skills
mkdir -p "$HOME/.claude/skills" "$HOME/.agents/skills" "$HOME/.fleet/fleets" "$HOME/.fleet/repos"
linked=0
for skill_dir in "$REPO_DIR/.claude/skills"/*; do
  [ -d "$skill_dir" ] || continue
  [ -f "$skill_dir/SKILL.md" ] || continue
  name="$(basename "$skill_dir")"
  ln -sfn "$FACTORY_LINK/.claude/skills/$name" "$HOME/.claude/skills/$name"
  ln -sfn "$FACTORY_LINK/.claude/skills/$name" "$HOME/.agents/skills/$name"
  linked=$((linked + 1))
done
echo "  linked $linked skills into ~/.claude/skills and ~/.agents/skills"

# 3. Print next-step reminders (never mutates ~/.claude/settings.json automatically)
cat <<'EOF'

Done! Optional next steps:
  1. Wire the global safety hook in ~/.claude/settings.json (see README.md).
  2. Install Pillow for design-diff board.png output:
       python3 -m venv ~/.fleet/venv && ~/.fleet/venv/bin/pip install pillow
  3. Run self-verification:
       bash ~/.software-factory/fleet/check-factory.sh
EOF
