#!/usr/bin/env bash
# Source from bootstrap so dependency-only snapshots always use current readiness checks.
wait_for_display() {
  local attempt
  for ((attempt=0; attempt<${1:-100}; attempt++)); do
    # An X socket can exist before the server accepts clients.
    if xdotool getdisplaygeometry >/dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
  echo 'Virtual display did not become ready' >&2
  return 1
}

wait_for_window_manager() {
  local pid=$1 attempt
  for ((attempt=0; attempt<${2:-100}; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo 'Window manager exited before becoming ready' >&2
      return 1
    fi
    if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id # 0x'; then return 0; fi
    sleep 0.1
  done
  echo 'Window manager did not become ready' >&2
  return 1
}
