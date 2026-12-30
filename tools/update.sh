#!/bin/bash
# Refreshes Hush's filter lists and reinstalls it if anything changed. Meant to
# run unattended (tools/auto-update.sh schedules it daily), fine by hand too:
#
#   tools/update.sh           rebuild; reinstall only if the result differs
#   tools/update.sh --force   reinstall even if nothing changed
#
# It signs with the same certificate as tools/safari.sh, so Safari keeps Hush
# enabled with the same website access: nothing to redo in Safari. Skipping
# unchanged builds also spares Safari recompiling its rules for nothing. On
# failure the installed app is left as it was and a notification says so.
set -uo pipefail
cd "$(dirname "$0")/.."

notify() {
  /usr/bin/osascript -e "display notification \"$2\" with title \"Hush\" subtitle \"$1\"" >/dev/null 2>&1 || true
}
stamp() { date '+%Y-%m-%d %H:%M:%S'; }
echo "== $(stamp) Hush update"

if ! node tools/build.mjs --target=safari --refresh; then
  echo "== $(stamp) build failed"
  notify "Update failed" "Could not build the filter lists. Hush is unchanged."
  exit 1
fi

# Same files as the installed build, apart from the version and build time?
same_build() {
  node - "$1" "$2" <<'JS'
const fs = require('fs'), path = require('path');
const [a, b] = process.argv.slice(2);
const list = (d, p = '') => fs.readdirSync(path.join(d, p), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? list(d, path.join(p, e.name)) : [path.join(p, e.name)])).sort();
const fa = list(a), fb = list(b);
if (JSON.stringify(fa) !== JSON.stringify(fb)) process.exit(1);
const volatile = { 'manifest.json': 'version', [path.join('data', 'meta.json')]: 'builtAt' };
for (const f of fa) {
  const x = fs.readFileSync(path.join(a, f)), y = fs.readFileSync(path.join(b, f));
  if (volatile[f]) {
    const strip = (buf) => { const j = JSON.parse(buf); delete j[volatile[f]]; return JSON.stringify(j); };
    if (strip(x) !== strip(y)) process.exit(1);
  } else if (!x.equals(y)) process.exit(1);
}
JS
}

INSTALLED="$HOME/Applications/Hush.app/Contents/PlugIns/Hush Extension.appex/Contents/Resources"
if [ "${1:-}" != "--force" ] && [ -d "$INSTALLED" ] && same_build dist/safari "$INSTALLED"; then
  echo "== $(stamp) nothing changed since the installed build; left it alone"
  exit 0
fi

if HUSH_PREBUILT=1 HUSH_QUIET=1 bash tools/safari.sh; then
  echo "== $(stamp) updated"
else
  echo "== $(stamp) install failed"
  notify "Update failed" "Hush is unchanged. Details in ~/Library/Logs/Hush/update.log"
  exit 1
fi
