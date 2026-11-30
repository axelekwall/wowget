#!/bin/sh
# Removes wowget from macOS and Linux: this version and the earlier versions, which were a single
# binary. The addons it installed stay in the game, and the manifest stays unless asked for.
#   curl -fsSL https://github.com/axelekwall/wowget/releases/latest/download/uninstall.sh | sh
# Environment:
#   WOWGET_REMOVE_MANIFEST=1   also delete the manifest (wowget.json, and wowget.toml of earlier versions)
#   WOWGET_INSTALL_DIR, WOWGET_STATE_DIR, WOWGET_CACHE_DIR, WOWGET_MANIFEST and the XDG_* variables
#                              are read as wowget reads them. Without WOWGET_INSTALL_DIR the install
#                              root is read from the launcher.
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
# An install root of this version: its "current" file names an app and a runtime version.
is_root() {
  [ -f "$1/current" ] || return 1
  [ "$(wc -w < "$1/current" | tr -d ' ')" = 2 ]
}
# A leading ~ expanded, as wowget expands the WOWGET_STATE_DIR, WOWGET_CACHE_DIR and WOWGET_MANIFEST
# it is given.
expand_home() {
  case "$1" in
    "~") printf '%s' "$HOME" ;;
    "~/"*) printf '%s' "$HOME/${1#??}" ;;
    *) printf '%s' "$1" ;;
  esac
}
remove() {
  if [ -e "$1" ] || [ -L "$1" ]; then rm -rf "$1" && echo "Removed $1"; fi
}

state_dir=$(expand_home "${WOWGET_STATE_DIR:-}")
cache_dir=$(expand_home "${WOWGET_CACHE_DIR:-}")
manifest_path=$(expand_home "${WOWGET_MANIFEST:-}")

case "$(uname -s)" in
  Darwin) os=osx ;;
  *) os=linux ;;
esac
launcher="$HOME/.local/bin/wowget"

# The install root: WOWGET_INSTALL_DIR as install.sh takes it, else the root the launcher runs, else
# the default. Earlier versions' WOWGET_INSTALL_DIR named the binary's directory instead.
if [ -n "${WOWGET_INSTALL_DIR:-}" ]; then
  root="$WOWGET_INSTALL_DIR"
elif is_launcher "$launcher" && line=$(grep "^root='" "$launcher" | head -n 1) && [ -n "$line" ]; then
  root=$(printf '%s\n' "$line" | sed "s/^root='//; s/'\$//; s/'\\\\''/'/g")
else
  root="${XDG_DATA_HOME:-$HOME/.local/share}/wowget"
fi
case "$root" in /*) ;; *) root="$PWD/$root" ;; esac

if is_binary "$root/wowget"; then remove "$root/wowget"; fi
if is_root "$root"; then
  for item in app runtime previous; do remove "$root/$item"; done
  for tmp in "$root"/.install-* "$root"/.update-*; do remove "$tmp"; done
  # Last, so that a run cut short is still recognised as an install root by the next one.
  remove "$root/current"
  rmdir "$root" 2>/dev/null && echo "Removed $root" || true
fi

# The launcher of this version and the binary of earlier versions live at the same path.
if is_launcher "$launcher" || is_binary "$launcher"; then remove "$launcher"; fi

if [ "$os" = osx ]; then
  state_default="$HOME/Library/Application Support/wowget"
  cache_default="$HOME/Library/Caches/wowget"
  config_dir="$HOME/.config/wowget"
else
  state_default="$(xdg XDG_STATE_HOME .local/state)/wowget"
  cache_default="$(xdg XDG_CACHE_HOME .cache)/wowget"
  config_dir="$(xdg XDG_CONFIG_HOME .config)/wowget"
fi

# A default directory is wowget's alone and goes as a whole, unless the manifest lives in it. A
# directory named by a variable may be shared, so only the files wowget writes there go.
holds_manifest() {
  case "$manifest_path" in "$1"/*) return 0 ;; esac
  return 1
}
if [ -n "$state_dir" ]; then
  for name in state.db state.db-wal state.db-shm contributions.json wowget.lock journal.json migration.json; do
    remove "$state_dir/$name"
  done
  rmdir "$state_dir" 2>/dev/null && echo "Removed $state_dir" || true
elif ! holds_manifest "$state_default"; then
  remove "$state_default"
fi
if [ -n "$cache_dir" ]; then
  if [ -d "$cache_dir" ]; then echo "Left the download cache in $cache_dir (WOWGET_CACHE_DIR); delete it by hand"; fi
elif ! holds_manifest "$cache_default"; then
  remove "$cache_default"
fi

# The manifest. A manifest kept in a dotfiles repository through a symlink loses only the link.
kept=
check_manifest() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    if [ "${WOWGET_REMOVE_MANIFEST:-}" = 1 ]; then remove "$1"; else kept="$kept $1"; fi
  fi
}
if [ -n "$manifest_path" ]; then
  check_manifest "$manifest_path"
else
  check_manifest "$config_dir/wowget.json"
  check_manifest "$config_dir/wowget.toml"
  rmdir "$config_dir" 2>/dev/null && echo "Removed $config_dir" || true
fi
if [ -n "$kept" ]; then
  echo "Kept your manifest:$kept. Delete it, or run the uninstaller again with WOWGET_REMOVE_MANIFEST=1."
fi

echo "wowget is uninstalled. The addons it installed stay in the game; remove them with \"wowget remove\" before uninstalling, or by hand."
