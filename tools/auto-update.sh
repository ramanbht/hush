#!/bin/bash
# Runs tools/update.sh every day as a LaunchAgent, so Hush's filter lists stay
# fresh without you re-running anything. uBlock changes its YouTube fixes
# several times a day; a build a few weeks old is easy for YouTube to spot.
#
#   tools/auto-update.sh install [HH:MM]   daily at HH:MM (default 05:17)
#   tools/auto-update.sh run               run it now, as the scheduled job
#   tools/auto-update.sh status            schedule, last result, end of the log
#   tools/auto-update.sh uninstall         stop and remove it
#
# If the Mac is asleep at that time, macOS runs it once when it wakes. The job
# builds whatever is checked out in this folder; it never pulls code.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=$PWD
LABEL=local.hush.update
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/Hush/update.log"
DOMAIN="gui/$(id -u)"

case "${1:-}" in
  install)
    AT=${2:-05:17}
    [[ "$AT" =~ ^([01]?[0-9]|2[0-3]):([0-5][0-9])$ ]] || { echo "Give the time as HH:MM" >&2; exit 1; }
    HOUR=$((10#${BASH_REMATCH[1]})); MINUTE=$((10#${BASH_REMATCH[2]}))
    command -v node >/dev/null || { echo "node not found; install Node 18+ first" >&2; exit 1; }
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
    # launchd's default PATH has neither /usr/local/bin nor /opt/homebrew/bin.
    NODE_DIR=$(dirname "$(command -v node)")
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$REPO/tools/update.sh</string></array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>$HOUR</integer><key>Minute</key><integer>$MINUTE</integer></dict>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$NODE_DIR:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict>
</plist>
EOF
    plutil -lint "$PLIST" >/dev/null
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    printf 'Hush will refresh its lists daily at %02d:%02d.\nLog: %s\n' "$HOUR" "$MINUTE" "$LOG"
    ;;
  run)
    launchctl kickstart "$DOMAIN/$LABEL"
    echo "Started. Follow it with: tail -f \"$LOG\""
    ;;
  status)
    if launchctl print "$DOMAIN/$LABEL" >/tmp/.hush-status 2>/dev/null; then
      /usr/libexec/PlistBuddy -c 'Print :StartCalendarInterval' "$PLIST" 2>/dev/null \
        | awk '/Hour/{h=$3} /Minute/{m=$3} END{printf "Scheduled daily at %02d:%02d\n", h, m}'
      grep -E '^\s*(state|last exit code|runs) =' /tmp/.hush-status | sed 's/^\s*/  /'
    else
      echo "Not installed."
    fi
    rm -f /tmp/.hush-status
    [ -f "$LOG" ] && { echo "--- end of $LOG"; tail -n 6 "$LOG"; }
    ;;
  uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Removed. (The log stays at $LOG.)"
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
