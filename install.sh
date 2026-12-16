#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FACTORY_LINK="$HOME/.software-factory"
HERDR_TEMPLATES_DIR="$HOME/.config/herdr-core/templates"
CLAUDE_SETTINGS="$HOME/.claude/settings.json"
FLEET_HOME="${FLEET_HOME:-$HOME/.fleet}"

MODE="install"
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --check|--doctor) MODE="check" ;;
    --force) FORCE=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--check | --force | --help]

  (default)  Link ~/.software-factory, expose skills to ~/.claude/skills and
             ~/.agents/skills, link Herdr agent templates, prepare ~/.fleet/,
             and link the Herdr fleet-view plugin if herdr is installed.
  --force    Replace existing non-symlink files in ~/.config/herdr-core/templates/
             with symlinks to this repo's templates.
  --check    Read-only preflight check of required tools, symlinks, hooks,
             templates, and optional add-ons. Exits 0 if all required items pass.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (try --help)" >&2
      exit 2
      ;;
  esac
done

run_check() {
  local missing_req=0
  local warn_opt=0

  ok()   { printf '  [OK]      %s\n' "$1"; }
  warn() { printf '  [WARN]    %s\n' "$1"; warn_opt=$((warn_opt + 1)); }
  miss() { printf '  [MISSING] %s\n' "$1"; missing_req=$((missing_req + 1)); }

  echo "Software Factory preflight check"
  echo ""
  echo "Required tools:"

  # Node >= 22.18 runs the .ts files directly (built-in type stripping, no build step).
  # 23.0-23.5 pass the version floor but strip types only with a flag, so also ask Node itself.
  if command -v node >/dev/null 2>&1; then
    local nver nmajor nminor nts
    nver="$(node -v 2>/dev/null || echo v0.0.0)"
    nmajor="${nver#v}"
    nminor="${nmajor#*.}"
    nmajor="${nmajor%%.*}"
    nminor="${nminor%%.*}"
    case "$nmajor" in ''|*[!0-9]*) nmajor=0 ;; esac
    case "$nminor" in ''|*[!0-9]*) nminor=0 ;; esac
    nts="$(node -p 'process.features.typescript' 2>/dev/null || echo false)"
    if ! { [ "$nmajor" -gt 22 ] || { [ "$nmajor" -eq 22 ] && [ "$nminor" -ge 18 ]; }; }; then
      miss "node $nver found (need Node.js >= 22.18)"
    elif [ "$nts" != "strip" ] && [ "$nts" != "transform" ]; then
      miss "node $nver cannot run .ts by default (need Node.js >= 22.18 with type stripping)"
    else
      ok "node $nver"
    fi
  else
    miss "node not found (install Node.js >= 22.18)"
  fi

  if command -v git >/dev/null 2>&1; then
    ok "git $(git --version | awk '{print $3}')"
  else
    miss "git not found"
  fi

  if command -v gh >/dev/null 2>&1; then
    if gh auth status >/dev/null 2>&1; then
      ok "gh CLI authenticated"
    else
      warn "gh CLI installed but not authenticated (run: gh auth login)"
    fi
  else
    miss "gh CLI not found (install from https://cli.github.com)"
  fi

  if command -v claude >/dev/null 2>&1; then
    ok "claude CLI ($(command -v claude))"
  else
    miss "claude CLI not found (install Claude Code)"
  fi

  if command -v hc >/dev/null 2>&1; then
    ok "hc (herdr-core) installed"
  else
    miss "hc not found (install Herdr from https://github.com/herdr-dev/herdr)"
  fi

  echo ""
  echo "Local wiring:"

  if [ -L "$FACTORY_LINK" ] && [ -d "$FACTORY_LINK" ]; then
    ok "$FACTORY_LINK -> $(readlink "$FACTORY_LINK")"
  elif [ -d "$FACTORY_LINK" ]; then
    ok "$FACTORY_LINK (directory)"
  else
    miss "$FACTORY_LINK missing (run: ./install.sh)"
  fi

  local skill_total=0 skill_ok=0
  for skill_dir in "$REPO_DIR/.claude/skills"/*; do
    [ -d "$skill_dir" ] && [ -f "$skill_dir/SKILL.md" ] || continue
    skill_total=$((skill_total + 1))
    local name
    name="$(basename "$skill_dir")"
    if [ -f "$HOME/.claude/skills/$name/SKILL.md" ] && [ -f "$HOME/.agents/skills/$name/SKILL.md" ]; then
      skill_ok=$((skill_ok + 1))
    fi
  done
  if [ "$skill_ok" -eq "$skill_total" ] && [ "$skill_total" -gt 0 ]; then
    ok "skills linked ($skill_ok/$skill_total in ~/.claude/skills and ~/.agents/skills)"
  else
    miss "skills linked ($skill_ok/$skill_total — run: ./install.sh)"
  fi

  local tpl_total=0 tpl_ok=0
  for tpl in "$REPO_DIR/herdr-templates"/*.md; do
    [ -f "$tpl" ] || continue
    tpl_total=$((tpl_total + 1))
    local tname
    tname="$(basename "$tpl")"
    if [ -f "$HERDR_TEMPLATES_DIR/$tname" ]; then
      tpl_ok=$((tpl_ok + 1))
    fi
  done
  if [ "$tpl_ok" -eq "$tpl_total" ] && [ "$tpl_total" -gt 0 ]; then
    ok "Herdr templates present ($tpl_ok/$tpl_total in $HERDR_TEMPLATES_DIR)"
  else
    miss "Herdr templates present ($tpl_ok/$tpl_total — run: ./install.sh)"
  fi

  if [ -d "$REPO_DIR/node_modules" ]; then
    ok "node_modules present in $REPO_DIR"
  else
    warn "node_modules missing in $REPO_DIR (run npm ci; needed only for the tsc step in fleet/check-factory.sh)"
  fi

  if [ -f "$CLAUDE_SETTINGS" ]; then
    # Cutover step 1: the .mjs shim still works. Step 2 deletes the shims and this .mjs branch.
    if grep -qF "secret-and-safety-guard.mjs" "$CLAUDE_SETTINGS"; then
      warn "safety hook uses the legacy .mjs shim path in $CLAUDE_SETTINGS; switch the hook to .ts"
    elif grep -qF "secret-and-safety-guard.ts" "$CLAUDE_SETTINGS"; then
      ok "safety hook wired in $CLAUDE_SETTINGS"
    else
      warn "safety hook not wired in $CLAUDE_SETTINGS (see SETUP.md)"
    fi
    if grep -q "\.software-factory" "$CLAUDE_SETTINGS"; then
      ok "Read(~/.software-factory/**) referenced in $CLAUDE_SETTINGS"
    else
      warn "add Read(~/.software-factory/**) to permissions.allow in $CLAUDE_SETTINGS to avoid read prompts"
    fi
  else
    warn "$CLAUDE_SETTINGS not found (see SETUP.md to wire the safety hook)"
  fi

  echo ""
  echo "Optional add-ons:"

  if command -v herdr >/dev/null 2>&1; then
    if grep -qF "software-factory.fleet-view" <<<"$(herdr plugin list 2>/dev/null)"; then
      ok "Herdr plugin software-factory.fleet-view linked"
    else
      warn "Herdr CLI found, plugin not linked (run: herdr plugin link ~/.software-factory/herdr-plugin)"
    fi
  else
    warn "herdr TUI CLI not installed (optional if using Herdr.app GUI)"
  fi

  if [ -x "$FLEET_HOME/venv/bin/python" ] && "$FLEET_HOME/venv/bin/python" -c "import PIL" >/dev/null 2>&1; then
    ok "Pillow installed in $FLEET_HOME/venv (design-diff board.png ready)"
  else
    warn "Pillow not found in $FLEET_HOME/venv (optional; needed for boxed design-diff board.png)"
  fi

  if [ -f "$FLEET_HOME/workspaces.json" ] || [ -n "$(find "$FLEET_HOME/repos" -maxdepth 1 -name '*.json' 2>/dev/null)" ]; then
    ok "private local configs found under $FLEET_HOME/"
  else
    warn "no private overrides in $FLEET_HOME/ (zero-registration auto-discovery still works)"
  fi

  if command -v java >/dev/null 2>&1; then
    ok "java available (for local TLA+/TLC model checks)"
  else
    warn "java not on PATH (optional; needed only for local TLA+/TLC checks via bash fleet/check-factory.sh)"
  fi

  echo ""
  if [ "$missing_req" -eq 0 ]; then
    echo "Preflight passed (0 required missing, $warn_opt optional notes)."
    exit 0
  else
    echo "Preflight failed ($missing_req required missing, $warn_opt optional notes). See SETUP.md."
    exit 1
  fi
}

if [ "$MODE" = "check" ]; then
  run_check
fi

echo "Installing software-factory from: $REPO_DIR"

# 1. Link ~/.software-factory -> this checkout (without clobbering a real directory)
if [ -L "$FACTORY_LINK" ] || [ ! -e "$FACTORY_LINK" ]; then
  ln -sfn "$REPO_DIR" "$FACTORY_LINK"
  echo "  linked $FACTORY_LINK -> $REPO_DIR"
else
  echo "  warning: $FACTORY_LINK exists and is not a symlink; skipping link" >&2
fi

# 2. Expose skills to ~/.claude/skills and ~/.agents/skills
mkdir -p "$HOME/.claude/skills" "$HOME/.agents/skills" "$FLEET_HOME/fleets" "$FLEET_HOME/repos" "$FLEET_HOME/slots"
linked_skills=0
for skill_dir in "$REPO_DIR/.claude/skills"/*; do
  [ -d "$skill_dir" ] || continue
  [ -f "$skill_dir/SKILL.md" ] || continue
  name="$(basename "$skill_dir")"
  ln -sfn "$FACTORY_LINK/.claude/skills/$name" "$HOME/.claude/skills/$name"
  ln -sfn "$FACTORY_LINK/.claude/skills/$name" "$HOME/.agents/skills/$name"
  linked_skills=$((linked_skills + 1))
done
echo "  linked $linked_skills skills into ~/.claude/skills and ~/.agents/skills"

# 3. Link Herdr agent templates (never clobber custom non-symlink files unless --force)
mkdir -p "$HERDR_TEMPLATES_DIR"
linked_tpls=0
skipped_tpls=0
for tpl in "$REPO_DIR/herdr-templates"/*.md; do
  [ -f "$tpl" ] || continue
  tname="$(basename "$tpl")"
  dest="$HERDR_TEMPLATES_DIR/$tname"
  if [ -e "$dest" ] && [ ! -L "$dest" ] && [ "$FORCE" -ne 1 ]; then
    skipped_tpls=$((skipped_tpls + 1))
    continue
  fi
  ln -sfn "$FACTORY_LINK/herdr-templates/$tname" "$dest"
  linked_tpls=$((linked_tpls + 1))
done
echo "  linked $linked_tpls Herdr templates into $HERDR_TEMPLATES_DIR ($skipped_tpls existing custom file(s) kept)"

# 4. Link Herdr fleet-view plugin when herdr CLI is available
if command -v herdr >/dev/null 2>&1; then
  if herdr plugin link "$FACTORY_LINK/herdr-plugin" >/dev/null 2>&1; then
    echo "  linked Herdr plugin software-factory.fleet-view"
  else
    echo "  note: could not auto-link Herdr plugin (run: herdr plugin link ~/.software-factory/herdr-plugin)"
  fi
fi

# 5. Print next steps (never mutates ~/.claude/settings.json automatically)
cat <<'EOF'

Done! Next steps (see SETUP.md for full examples):
  1. Run preflight check:
       ./install.sh --check
  2. Wire the global safety hook & read permission in ~/.claude/settings.json (see SETUP.md).
  3. Optional: install Pillow for boxed design-diff boards:
       python3 -m venv ~/.fleet/venv && ~/.fleet/venv/bin/pip install pillow
  4. Optional: run the self-verification suite:
       bash ~/.software-factory/fleet/check-factory.sh
EOF
