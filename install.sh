#!/bin/sh
# Make TestLens visible to VS Code. Nothing is built: VS Code reads this folder as it is, so a link is the whole
# install. It goes in the extensions folder of the user running this script, in ~/vscode-ext if that exists (the
# folder run-vscode.sh points VS Code at), and in ~/.vscode-server/extensions: the VS Code server's, which a Remote
# Tunnel (vscode.dev in a browser, a phone's included), SSH or a dev container uses, made here if missing so that
# the server finds it when it first starts. Then restart VS Code, or run "Developer: Reload Window".
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
for DIR in "$HOME/.vscode/extensions" "$HOME/vscode-ext" "$HOME/.vscode-server/extensions"; do
  [ "$DIR" = "$HOME/vscode-ext" ] && [ ! -d "$DIR" ] && continue
  mkdir -p "$DIR"
  rm -rf "$DIR/testlens"
  ln -s "$SRC" "$DIR/testlens"
  # VS Code loads the extensions its extensions.json lists: add ours (replacing an older entry)
  python3 - "$DIR" <<'PY'
import json, os, sys
d = sys.argv[1]; p = os.path.join(d, "extensions.json")
data = json.load(open(p)) if os.path.exists(p) else []
data = [e for e in data if e["identifier"]["id"] != "local.testlens"]
data.append({"identifier": {"id": "local.testlens"}, "version": json.load(open(os.path.join(d, "testlens", "package.json")))["version"],
             "location": {"$mid": 1, "path": os.path.join(d, "testlens"), "scheme": "file"}, "relativeLocation": "testlens"})
json.dump(data, open(p, "w"))
PY
  echo "linked $DIR/testlens -> $SRC, and listed it in $DIR/extensions.json"
done
echo
echo "If VS Code runs as another user than $(id -un), that user runs:"
echo "  mkdir -p ~/.vscode/extensions && ln -s $SRC ~/.vscode/extensions/testlens"
echo "(they need read permission on $SRC and every folder above it), or for one window:"
echo "  code --extensionDevelopmentPath=$SRC <folder>"
