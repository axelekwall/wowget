#!/bin/sh
# Removes wowget from macOS and Linux: this version and the earlier versions, which were a single
# binary. The addons it installed stay in the game, and the manifest stays unless asked for.
#   curl -fsSL https://github.com/axelekwall/wowget/releases/latest/download/uninstall.sh | sh
# Environment:
#   WOWGET_REMOVE_MANIFEST=1   also delete the manifest (wowget.json, and wowget.toml of earlier versions)
#   WOWGET_INSTALL_DIR, WOWGET_STATE_DIR, WOWGET_CACHE_DIR, WOWGET_MANIFEST and the XDG_* variables
#                              are read as wowget reads them, so set them as they were for wowget
set -eu

# An XDG base directory: the variable when it holds an absolute path, else ~/<fallback>.
xdg() {
  eval "value=\${$1:-}"
  case "$value" in /*) printf '%s' "$value" ;; *) printf '%s' "$HOME/$2" ;; esac
}
is_binary() {
  [ -f "$1" ] || return 1
  case "$(head -c 4 "$1" | od -An -tx1 | tr -d ' \n')" in
    7f454c46 | cffaedfe | cefaedfe | feedfacf | feedface | cafebabe) return 0 ;;
  esac
  return 1
}
is_launcher() { [ -f "$1" ] && head -n 2 "$1" | grep -q '^# The wowget launcher'; }
remove() {
  if [ -e "$1" ] || [ -L "$1" ]; then rm -rf "$1" && echo "Removed $1"; fi
}
# A state or cache directory goes as a whole only when it is named wowget, so a variable that names a
# shared directory never empties it.
remove_dir() {
  [ -d "$1" ] || return 0
  case "${1%/}" in
    */wowget) remove "$1" ;;
    *) echo "Left $1, since it is not named wowget; delete what wowget put there by hand" ;;
  esac
}

case "$(uname -s)" in
  Darwin) os=osx ;;
  *) os=linux ;;
esac

# The install root of this version. Earlier versions' WOWGET_INSTALL_DIR named the binary's directory.
root="${WOWGET_INSTALL_DIR:-$(xdg XDG_DATA_HOME .local/share)/wowget}"
if [ -f "$root/current" ]; then
  for item in app runtime current previous; do remove "$root/$item"; done
  for tmp in "$root"/.install-*; do remove "$tmp"; done
fi
if is_binary "$root/wowget"; then remove "$root/wowget"; fi
rmdir "$root" 2>/dev/null && echo "Removed $root" || true

# The launcher of this version and the binary of earlier versions live at the same path.
launcher="$HOME/.local/bin/wowget"
if is_launcher "$launcher" || is_binary "$launcher"; then remove "$launcher"; fi

# State and cache: markers, the lock and the contribution opt-out now; state.db before.
if [ "$os" = osx ]; then
  state_default="$HOME/Library/Application Support/wowget"
  cache_default="$HOME/Library/Caches/wowget"
  config_dir="$HOME/.config/wowget"
else
  state_default="$(xdg XDG_STATE_HOME .local/state)/wowget"
  cache_default="$(xdg XDG_CACHE_HOME .cache)/wowget"
  config_dir="$(xdg XDG_CONFIG_HOME .config)/wowget"
fi
remove_dir "${WOWGET_STATE_DIR:-$state_default}"
remove_dir "${WOWGET_CACHE_DIR:-$cache_default}"

# The manifest. A manifest kept in a dotfiles repository through a symlink loses only the link.
kept=
check_manifest() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    if [ "${WOWGET_REMOVE_MANIFEST:-}" = 1 ]; then remove "$1"; else kept="$kept $1"; fi
  fi
}
if [ -n "${WOWGET_MANIFEST:-}" ]; then
  check_manifest "$WOWGET_MANIFEST"
else
  check_manifest "$config_dir/wowget.json"
  check_manifest "$config_dir/wowget.toml"
fi
if [ -z "${WOWGET_MANIFEST:-}" ]; then rmdir "$config_dir" 2>/dev/null && echo "Removed $config_dir" || true; fi
if [ -n "$kept" ]; then
  echo "Kept your manifest:$kept. Delete it, or run the uninstaller again with WOWGET_REMOVE_MANIFEST=1."
fi

echo "wowget is uninstalled. The addons it installed stay in the game; remove them with \"wowget remove\" before uninstalling, or by hand."
