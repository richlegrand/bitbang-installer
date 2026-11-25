#!/bin/bash
# Serve the detection spike on http://localhost:8765/ -- localhost is a secure
# context, so Web Serial works without TLS. Loopback only.
cd "$(dirname "$0")" && exec python3 -m http.server 8765 --bind 127.0.0.1
