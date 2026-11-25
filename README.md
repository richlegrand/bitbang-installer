# bitbang-installer

The BitBang web installer: a page on bitba.ng that takes an ESP32 board from a
drawer to its BitBang link, over Web Serial, with nothing installed on the
computer. Private for now.

The design is `web-installer.md` in bitbang-docs.

## Layout

- `spike/` -- the detection spike (design, *Order of work*, 1): reads a board
  into a facts record and writes nothing. `spike/serve.sh` serves it on
  `http://localhost:8765` (localhost is a secure context, which Web Serial
  needs).
- `spike/vendor/esptool-js-0.7.1/` -- esptool-js from npm, Apache-2.0, with its
  LICENSE. Vendored at a pinned version, not loaded from a CDN, since it writes
  to people's hardware.
- `catalog/` -- the boards and programs (design, *The catalog*); see its
  README.
- `src/match.js` -- matching: facts record and catalog in, what the page
  offers out. No DOM, no I/O; the page and the tests share it.
- `fixtures/` -- facts records read from real boards, and `expect.json`, what
  each should be offered.
- `tools/build_catalog.py` -- validates `catalog/` and writes
  `dist/catalog.json`.
- `tests/` -- `run.js`, the matching tests (gjs or Node), and
  `test_build.py`, which breaks the catalog one way at a time and expects the
  build to refuse it.

## Checking

    ./check.sh            # validate, build dist/catalog.json, run the tests
    ./check.sh --release  # also require photos and published builds

Needs Python 3 with `jsonschema`, and `gjs` or Node for `tests/run.js`.

## Deploying

Not deployed yet. When it is, the signaling server's deploy scripts
(bitbang-server `deploy/upload_test`, `upload_production`) will copy the built
page from a checkout of this repo beside bitbang-server into their tarball, so
bitbang-server itself never holds this code.
