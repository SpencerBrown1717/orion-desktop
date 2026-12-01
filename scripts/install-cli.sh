#!/bin/sh
# Install the Orion CLI on this account. From a checkout or extracted
# download it copies the local files. From a pipe it downloads the
# current public release, then installs that copy.
set -eu

release_url='https://github.com/SpencerBrown1717/orion-desktop/releases/latest/download/orion-cli.tar.gz'

install_tree() {
  src=$1
  dest="$HOME/.local/lib/orion-ai"
  mkdir -p "$HOME/.local/bin"
  rm -rf "$dest"
  mkdir -p "$dest"
  cp -R "$src/bin" "$src/cli" "$src/desktop" "$dest/"
  chmod 755 "$dest/bin/orion"
  ln -sfn "$dest/bin/orion" "$HOME/.local/bin/orion"
  printf '%s\n' "Installed. Run: $HOME/.local/bin/orion status"
  printf '%s\n' 'Add "$HOME/.local/bin" to PATH if your shell does not already include it.'
}

if [ -n "${ORION_CLI_SRC-}" ] && [ -f "$ORION_CLI_SRC/bin/orion" ]; then
  install_tree "$ORION_CLI_SRC"
  exit 0
fi

if [ -f "$0" ]; then
  here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  if [ -f "$here/bin/orion" ]; then
    install_tree "$here"
    exit 0
  fi
  if [ -f "$here/../bin/orion" ]; then
    root=$(CDPATH= cd -- "$here/.." && pwd)
    install_tree "$root"
    exit 0
  fi
fi

if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
  printf '%s\n' 'curl and tar are required to download the Orion CLI.' >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$release_url" | tar -xz -C "$tmp"
install_tree "$tmp/orion-ai"
