#!/bin/sh
# Serve the repository on http://localhost:8765/ -- localhost is a secure
# context, so Web Serial works without TLS. Loopback only.
#
#   http://localhost:8765/web/     the installer (run ./check.sh first: it
#                                  loads dist/catalog.json)
#   http://localhost:8765/spike/   the detection spike
cd "$(dirname "$0")" && exec python3 -m http.server "${1:-8765}" --bind 127.0.0.1
