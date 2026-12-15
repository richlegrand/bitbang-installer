# bitbang-installer

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

This is part of the [bitBang](https://github.com/richlegrand/bitbang) project.

This code installs ESP32 firmware over Web Serial with nothing installed on the computer. A
bitBang server serves it at `/setup/`.

## Using it

Open the installer (`https://<server>/setup/`; the public one is
[bitba.ng/setup](https://bitba.ng/setup/)) in desktop Chrome or Edge, 
plug the board into a USB port,
and press **Connect**. The page reads the board, and guides the user through
selecting a program, programming, setting up Wi-Fi credentials, and handing them 
a public URL to their device.


## Layout

- `web/` -- the page, exactly as a server serves it at `/setup/`:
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

## How to run 

    ./check.sh            # validate catalog/, build web/catalog.json, run the tests
    ./check.sh --release  # also require photos, published builds, and every
                          # file present with its size and hash
    ./serve.sh            # http://localhost:8765/web/, and /firmware/

Run `./check.sh` before `./serve.sh`: the page loads the `web/catalog.json` it
builds. localhost is a secure context, which Web Serial needs. It needs Python 3
with `jsonschema`, and `gjs` or Node for `tests/run.js`.

## Publishing an image

1. **Build it,** in bitbang-esp32, after committing your changes:

       tools/release_image.sh <example> <program> <version> <build> <out> [ref] [overlays]

   `<example>` is the folder under `examples/`, `<program>` the catalog's id
   for it, and `<out>` this repository's `firmware/`. `<build>` is what the
   image is for and its key in the catalog: a board id for an example built
   per board (the camera), or `esp32s3` or `esp32` for one built per chip.
   For example, version 0.1.0 of the camera for the S3-EYE, and of hello for
   any S3:

       tools/release_image.sh camera camera 0.1.0 esp32s3-eye path/to/bitbang-installer/firmware
       tools/release_image.sh hello hello 0.1.0 esp32s3 path/to/bitbang-installer/firmware

   It then creates a clean copy of the commit and builds the firmware (no `sdkconfig.defaults.local`, so no
   developer's Wi-Fi), writes the bootloader, the app, the partition
   tables, and a manifest of their sizes and hashes.
2. **Record it,** here:
   `tools/add_build.py firmware/<program>/<version>/<build>/manifest.json`,
   then `./check.sh`, and commit the catalog.
3. **Upload the images** to the server's `/firmware/` (its `FIRMWARE_DIR`):
   `tools/upload_firmware.sh <env>`, where `<env>` names a deploy config in a
   bitbang-server checkout beside this one (`deploy/<env>.deploy`). An image
   already there is never replaced.
4. **Deploy the page:** the server serves `web/` at `/setup/` from its
   `SETUP_DIR`. bitbang-server's deploy scripts copy it from a checkout of this
   repository beside them, after `./check.sh` (`--release` for production), so
   the server's repository never holds this code.

## License

MIT. The third-party code in `web/vendor/` keeps its own license: esptool-js
(Apache-2.0) and qrcode-generator (MIT).

## Contributing

Questions go in
[Discussions](https://github.com/richlegrand/bitbang/discussions). Issues and
pull requests are welcome.
