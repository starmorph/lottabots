#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
BOOTSTRAP_STAGE=image_check
# Only static stage names and numeric exit status leave the guest on failure.
trap 'code=$?; if [ "$code" -ne 0 ]; then printf "COMPUTER_LAB_BOOTSTRAP_FAILED %s %s\n" "$BOOTSTRAP_STAGE" "$code" >&2; fi; if [ -n "${XVFB_PID:-}" ]; then kill "$XVFB_PID" 2>/dev/null || true; fi' EXIT
if [ -f /opt/render-bots-image.json ]; then
  python3 -c 'import json,websocket; m=json.load(open("/opt/render-bots-image.json")); assert m["contractVersion"] == 1 and m["desktopTransport"] == "vnc-relay" and m["architecture"] == "amd64"'
  for command in Xvfb openbox chromium xdotool xprop scrot convert xclip x11vnc dbus-run-session runuser; do command -v "$command" >/dev/null; done
  test -x /usr/lib/chromium/chrome-sandbox
else
BOOTSTRAP_STAGE=dependencies
apt-get update -qq
apt-get install -y -qq --no-install-recommends xvfb openbox chromium chromium-sandbox xdotool x11-utils scrot imagemagick xclip x11vnc python3 python3-websocket dbus-x11 fonts-liberation ca-certificates
fi
BOOTSTRAP_STAGE=user_setup
id desktop >/dev/null 2>&1 || useradd -m -s /bin/bash desktop
install -d -o desktop -g desktop /home/desktop/Downloads /home/desktop/.config /home/desktop/.config/openbox /home/desktop/.cache
install -m 600 -o desktop -g desktop /tmp/computer-lab-config.json /home/desktop/.computer-lab.json
rm -f /tmp/computer-lab-config.json
install -m 644 /tmp/computer-lab-bridge.py /opt/computer-lab-bridge.py
# Uploads are private to root. Install the shared helper before dropping privileges.
install -m 644 /tmp/computer-lab-startup.sh /opt/computer-lab-startup.sh
install -m 644 /tmp/computer-lab-welcome.html /home/desktop/welcome.html
export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -ac &
XVFB_PID=$!
BOOTSTRAP_STAGE=desktop
# The browser runs unprivileged. Chromium's own sandbox remains enabled.
runuser -u desktop -- env DISPLAY=:99 HOME=/home/desktop dbus-run-session -- bash -c '
  set -euo pipefail
  source /opt/computer-lab-startup.sh
  BOOTSTRAP_STAGE=display
  trap "code=\$?; if [ \"\$code\" -ne 0 ]; then printf \"COMPUTER_LAB_BOOTSTRAP_FAILED %s %s\\n\" \"\$BOOTSTRAP_STAGE\" \"\$code\" >&2; fi; if [ -n \"\${vnc_pid:-}\" ]; then kill \"\$vnc_pid\" 2>/dev/null || true; fi" EXIT
  wait_for_display
  BOOTSTRAP_STAGE=window_manager
  openbox >/tmp/computer-lab-openbox.log 2>&1 &
  wm_pid=$!
  wait_for_window_manager "$wm_pid"
  # Disable both x11vnc and LibVNCServer IPv6 listeners: the latter can
  # block in hostname resolution before accepting IPv4 relay connections.
  BOOTSTRAP_STAGE=vnc
  x11vnc -display :99 -localhost -noipv6 -rfbportv6 -1 -rfbport 5900 -nopw -forever -shared -repeat -quiet >/tmp/computer-lab-vnc.log 2>&1 &
  vnc_pid=$!
  BOOTSTRAP_STAGE=browser
  chromium --disable-dev-shm-usage --no-first-run --no-default-browser-check --password-store=basic --window-position=0,0 --window-size=1280,800 --start-maximized file:///home/desktop/welcome.html >/tmp/computer-lab-chromium.log 2>&1 &
  browser_pid=$!
  browser_ready=false
  for attempt in $(seq 1 100); do
    if ! kill -0 "$browser_pid" 2>/dev/null; then cat /tmp/computer-lab-chromium.log >&2; exit 1; fi
    if xdotool search --onlyvisible --class chromium >/dev/null 2>&1; then browser_ready=true; break; fi
    sleep 0.1
  done
  if [ "$browser_ready" != true ]; then echo "Chromium did not open a visible window" >&2; exit 1; fi
  BOOTSTRAP_STAGE=vnc
  if ! kill -0 "$vnc_pid" 2>/dev/null; then echo "Desktop streaming server failed" >&2; exit 1; fi
  # A live PID/open TCP port does not establish that RFB is accepting clients.
  python3 -c "
import socket,time
deadline=time.monotonic()+10
while True:
    try:
        s=socket.create_connection((\"127.0.0.1\",5900),timeout=1)
        break
    except ConnectionRefusedError:
        if time.monotonic()>=deadline: raise
        time.sleep(.1)
with s:
    s.settimeout(max(.1,deadline-time.monotonic()))
    assert s.makefile(\"rb\").read(12)==b\"RFB 003.008\\n\", \"VNC did not become ready\"
"
  echo COMPUTER_LAB_BOOTSTRAP_READY
  BOOTSTRAP_STAGE=bridge
  exec python3 /opt/computer-lab-bridge.py
'
