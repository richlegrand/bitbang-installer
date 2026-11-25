# bitbang-installer

The BitBang web installer: a page on bitba.ng that takes an ESP32 board from a
drawer to its BitBang link, over Web Serial, with nothing installed on the
computer. Private for now.

The design is `web-installer.md` in bitbang-docs.

## Layout

- `spike/` -- the detection spike (design, *Order of work*, 1): reads a board
  into a facts record and writes nothing. `spike/serve.sh` serves it on
  `http://localhost:8765` (localhost is a secure context, which Web Serial
  needs). `spike/fixtures/` holds the records of the four R1 boards.
- `spike/vendor/esptool-js-0.7.1/` -- esptool-js from npm, Apache-2.0, with its
  LICENSE. Vendored at a pinned version, not loaded from a CDN, since it writes
  to people's hardware.

## Deploying

Not deployed yet. When it is, the signaling server's deploy scripts
(bitbang-server `deploy/upload_test`, `upload_production`) will copy the built
page from a checkout of this repo beside bitbang-server into their tarball, so
bitbang-server itself never holds this code.
