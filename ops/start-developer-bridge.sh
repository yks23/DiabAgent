#!/bin/sh
set -eu
# Docker creates a missing legacy bind source as root during cold start.
# Only initialise the dedicated per-user socket directory, never its contents.
if [ "$(stat -c %u "$CODEX_SOCKET_DIR")" = 0 ]; then
    chmod 700 "$CODEX_SOCKET_DIR"
    chown "$BRIDGE_UID:$BRIDGE_GID" "$CODEX_SOCKET_DIR"
fi
exec setpriv --reuid="$BRIDGE_UID" --regid="$BRIDGE_GID" --clear-groups --no-new-privs \
    /usr/bin/flock --no-fork /bridge/listener.lock /usr/local/bin/node /app/ops/developer-session-bridge.mjs
