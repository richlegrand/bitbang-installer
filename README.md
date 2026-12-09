# bitbang-installer

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

This is part of the [bitBang](https://github.com/richlegrand/bitbang) project.

The bitBang web installer: a page on bitba.ng that takes an ESP32 board from a
drawer to its bitBang link, over Web Serial, with nothing installed on the
computer.

## Using it

Open [bitba.ng/setup](https://bitba.ng/setup/) in desktop Chrome or Edge (Web
Serial isn't in Firefox, Safari or mobile browsers), plug the board in over USB,
and press **Connect**. The page reads the board, offers what fits it, writes the
firmware, gives it your Wi-Fi, and hands you its link.

The catalog knows the AI-Thinker ESP32-CAM, the ESP32-S3-CAM, the
ESP32-S3-DevKitC-1, the ESP32-S3-EYE and the XIAO ESP32S3 Sense, with three
programs: live video (camera), Hello and Waveforms. Other ESP32 and ESP32-S3
boards with PSRAM are offered a generic board for their chip.
[catalog/README.md](catalog/README.md) has how a board is matched.

The rest of this README is for working on the installer.

## Layout

- `web/` -- the page, exactly as deployed (bitba.ng serves it at `/setup/`):
  - `app.js`, the flow; `match.js`, matching (facts record and catalog in,
    what the page offers out; no DOM, no I/O, shared with the tests);
    `device.js`, reading, backing up and writing the board; `provision.js`,
    setting it up over its serial port (the protocol bitbang-esp32's
    `bb_serial.c` speaks); `sim.js`, stand-ins for a simulated board and for
    a program with no published image.
  - `vendor/`, third-party code at pinned versions, not loaded from a CDN,
    since the page writes to people's hardware: esptool-js 0.7.1 from npm
    (Apache-2.0, with its LICENSE) and qrcode-generator 2.0.4 (`qrcode.mjs`,
    MIT, license in its header).
  - `catalog.json`, built from `catalog/` (not in git).

  On localhost (or with `?dev`) a Developer panel starts the flow from a
  fixture or a pasted facts record instead of a board, picks which failure the
  simulation reports, and shows the facts and the plan.
- `catalog/` -- the boards and programs, and how a board is matched to them;
  see its README.
- `firmware/` -- release images, as `/firmware/` serves them (not in git).
- `fixtures/` -- facts records read from real boards, and `expect.json`, what
  each should be offered.
- `tools/` -- `build_catalog.py` validates `catalog/` into `web/catalog.json`;
  `add_build.py` records a release image in the catalog; `upload_firmware.sh`
  puts `firmware/` on a server.
- `tests/` -- `run.js`, the matching tests (gjs or Node), and
  `test_build.py`, which breaks the catalog one way at a time and expects the
  build to refuse it.

## Running

    ./check.sh            # builds web/catalog.json, which the page loads
    ./serve.sh            # http://localhost:8765/web/, and /firmware/

localhost is a secure context, which Web Serial needs.

## Checking

    ./check.sh            # validate, build web/catalog.json, run the tests
    ./check.sh --release  # also require photos, published builds, and every
                          # file present with its size and hash

Needs Python 3 with `jsonschema`, and `gjs` or Node for `tests/run.js`.

## Publishing an image

1. In bitbang-esp32, from a committed tree:

       tools/release_image.sh camera camera 0.1.0 esp32s3 \
           ~/bitbang/bitbang-installer/firmware

   The arguments are `<example> <program> <version> <target> <out> [ref]
   [board]`: the example's folder, then the catalog's id for it. The ESP32
   image also names a board overlay, such as `esp32cam`.

   It builds from a clean checkout (no `sdkconfig.defaults.local`, so no
   developer's Wi-Fi), and writes the bootloader, the app, the partition
   tables and a manifest of their sizes and hashes.
2. Here: `tools/add_build.py firmware/camera/0.1.0/esp32s3/manifest.json`,
   then `./check.sh`, and commit the catalog.
3. `tools/upload_firmware.sh test` (then `production`): the images to the
   server's `/firmware/`, never replacing one already there.
4. Deploy the server (bitbang-server `deploy/upload_test`): it ships `web/` as
   `/setup/` from a checkout of this repository beside it, after its checks
   (`--release` for production), so bitbang-server never holds this code.

## License

MIT. The third-party code in `web/vendor/` keeps its own license: esptool-js
(Apache-2.0) and qrcode-generator (MIT).

## Contributing

Questions go in
[Discussions](https://github.com/richlegrand/bitbang/discussions). Issues and
pull requests are welcome.
