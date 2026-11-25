# bitbang-installer

The BitBang web installer: a page on bitba.ng that takes an ESP32 board from a
drawer to its BitBang link, over Web Serial, with nothing installed on the
computer. Private for now.

The design is `web-installer.md` in bitbang-docs.

## Layout

- `web/` -- the installer page: the flow (`app.js`), reading the board
  (`device.js`), setting it up over its serial port (`provision.js`, the
  protocol bitbang-esp32's `bb_serial.c` speaks), and stand-ins (`sim.js`):
  the write, until there are published builds, and a device for a simulated
  board. Reading the board and Wi-Fi setup are real; the write is simulated,
  so the board keeps the program it had. On localhost (or with `?dev`) a Developer panel
  starts the flow from a fixture or a pasted facts record instead of a board,
  picks which failure the simulation reports, and shows the facts and the
  plan -- the design's preview page.
- `spike/` -- the detection spike (design, *Order of work*, 1): reads a board
  into a facts record and writes nothing.
- `vendor/` -- third-party code, vendored at pinned versions, not loaded from a
  CDN, since the page writes to people's hardware: esptool-js 0.7.1 from npm
  (Apache-2.0, with its LICENSE) and qrcode-generator 2.0.4 (`qrcode.mjs`,
  MIT, license in its header).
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

## Running

    ./check.sh            # builds dist/catalog.json, which the page loads
    ./serve.sh            # http://localhost:8765/web/ (and /spike/)

localhost is a secure context, which Web Serial needs.

## Checking

    ./check.sh            # validate, build dist/catalog.json, run the tests
    ./check.sh --release  # also require photos and published builds

Needs Python 3 with `jsonschema`, and `gjs` or Node for `tests/run.js`.

## Deploying

Not deployed yet. When it is, the signaling server's deploy scripts
(bitbang-server `deploy/upload_test`, `upload_production`) will copy the built
page from a checkout of this repo beside bitbang-server into their tarball, so
bitbang-server itself never holds this code.
