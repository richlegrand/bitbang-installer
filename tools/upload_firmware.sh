#!/bin/bash
# Upload firmware/ to a BitBang server's FIRMWARE_DIR, served at /firmware/.
#
#   tools/upload_firmware.sh test|production
#
# SSH settings come from bitbang-server's deploy/<env>.deploy (SERVER_SSH,
# SERVER_SSH_KEY, SERVER_SSH_DIR), in the checkout beside this one; the images
# land in <SERVER_SSH_DIR>/firmware, the server's default FIRMWARE_DIR.
#
# An image is never replaced: it lives at a path with its version in it and
# browsers cache it for good, so a file already on the server is left alone
# (and a different file under the same name is reported). Partition tables,
# named only by their layout, are kept in step.
set -euo pipefail

ENV=${1:?test or production}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SERVER=${SERVER_DIR:-$ROOT/../bitbang-server/bitbang-server}
DEPLOY="$SERVER/deploy/$ENV.deploy"
[ -f "$DEPLOY" ] || { echo "no $DEPLOY" >&2; exit 1; }
# shellcheck source=/dev/null
source "$DEPLOY"
[ -d "$ROOT/firmware" ] || { echo "nothing in $ROOT/firmware" >&2; exit 1; }

SSH="ssh -i $SERVER_SSH_KEY"
DEST="$SERVER_SSH:$SERVER_SSH_DIR/firmware/"

# Same name, different bytes: an image changed after it was published.
CHANGED=$(rsync -rcn --existing --out-format='%n' -e "$SSH" \
              --exclude='tables/' "$ROOT/firmware/" "$DEST" | grep -v '/$' || true)
if [ -n "$CHANGED" ]; then
    echo "these differ from what the server has, and won't be replaced:" >&2
    echo "$CHANGED" >&2
    echo "publish a new version instead" >&2
    exit 1
fi

rsync -rtv --ignore-existing -e "$SSH" --exclude='tables/' "$ROOT/firmware/" "$DEST"
rsync -rtv --checksum -e "$SSH" "$ROOT/firmware/tables/" "${DEST}tables/"
echo "uploaded to $DEST"
