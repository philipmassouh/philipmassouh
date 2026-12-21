#!/bin/sh
# Run a command with the Alchemy state passphrase from the macOS Keychain.
# The first run creates it. Losing it means losing the secrets in
# infra/.alchemy/ (the R2 token would have to be replaced).
set -eu

SERVICE=philipmassouh-alchemy-state

if ! security find-generic-password -a "$USER" -s "$SERVICE" >/dev/null 2>&1; then
  # Through stdin, so the passphrase never shows up in the process list.
  printf 'add-generic-password -a "%s" -s "%s" -w "%s"\n' "$USER" "$SERVICE" "$(openssl rand -hex 32)" |
    security -i >/dev/null
fi

ALCHEMY_STATE_PASSPHRASE=$(security find-generic-password -a "$USER" -s "$SERVICE" -w)
export ALCHEMY_STATE_PASSPHRASE
PATH="$(dirname "$0")/node_modules/.bin:$PATH"
exec "$@"
