#!/bin/sh
# Build and test the catalog: validate catalog/ into dist/catalog.json, check
# the validator rejects what it should, then run the matching tests against
# the fixtures. Exits nonzero on any failure. Pass --release to require what
# a deploy needs (photos, published builds).
set -e
cd "$(dirname "$0")"
python3 tools/build_catalog.py "$@"
python3 tests/test_build.py
if command -v node >/dev/null 2>&1; then
    node tests/run.js
else
    gjs -m tests/run.js
fi
