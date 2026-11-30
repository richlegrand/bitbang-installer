# Catalog

The boards and programs the installer knows (bitbang-docs `web-installer.md`,
*The catalog*). One file per entry; `../tools/build_catalog.py` validates them
and writes `web/catalog.json`, the one file the page loads. `../check.sh`
runs that and the tests.

- `boards/<id>.json`, with its photo beside it as `<id>.jpg`
- `programs/<id>.json`
- `chips.json` -- families: display name, bootloader offset
- `tables.json` -- the partition tables the installer writes, as in
  bitbang-esp32 `partitions/`
- `usb.json` -- the port chooser's USB IDs
- `schema/` -- JSON Schema for each

## Beyond the design's examples

- **`projects`** on a program: the app description `project_name` values that
  mean it is installed. The examples are named for their catalog ids
  (*Firmware requirements*, 6): bitbang-esp32's `camera` and `waveforms`
  were `bitbang_camera` and `bitbang_io`, which stay in the lists for boards
  already out there.
- **`min_revision` and `psram_mode`** on a build: what the image was built for.
  The S3 images are built for octal PSRAM (`CONFIG_SPIRAM_MODE_OCT`), which a
  quad-PSRAM S3 (an N8R2, say) can't run; an ESP32 image built with
  `esp32_rev3` refuses to boot below v3.0. A board whose facts say otherwise
  isn't offered the build; unknown facts agree.
- **Generic boards** are not files: `generic-<chip>` is made by the matcher for
  every supported family, with no pins and only what detection saw (PSRAM,
  when the eFuses know it).

## Not real yet

- **Builds are unpublished.** `version`, `url` and `sha256` are null, and the
  build reports each as a warning; `--release` makes them errors, and
  downloads and checks each once they are set. Sizes are from local builds
  (Nov 2026) so the slot check has something to check.
- **No photos.** `--release` requires one per board.
- **Profile values:** `camera.board` is the camera firmware's
  (bitbang-esp32 `examples/camera/main/board.c`): one of `s3-eye`,
  `s3-cam`, `xiao-s3` on the S3 image, `ai-thinker`, `wrover-kit` on the
  ESP32 one. A board there is its camera pins and its microphone together,
  so the S3-CAM is a board of its own (the S3-EYE's camera pins, no
  microphone). `led.pin`, `led.active_low` and `led.open_drain` are
  bitBang's own, on every device (bitbang-esp32
  `components/bitbang/src/bb_led.c`): the LED switch on the settings page's
  Device tab drives that pin, either way round. `led.open_drain` is for an
  LED a pin driven high could burn: the S3-EYE's, on GPIO 3, lights when the
  pin is let go and must never be driven high (Espressif's S3-EYE guide), so
  its profile is open drain and not active low.
- **Every program needs PSRAM**, bitBang itself does (bitbang-esp32
  `sdkconfig.bitbang`, *Required*), so the generic ESP32 board is offered
  nothing: the original ESP32's eFuses don't record external PSRAM, so
  detection can't tell a WROVER from a WROOM (`fixtures/expect.json` says so).
  A board file that has `psram` is offered `hello`.
- **No quad-PSRAM S3 image.** The S3 builds are octal; an R2 board is offered
  nothing until there is one to test.
- **No `repl`.** bitbang-esp32's `bitbang_repl` stays a developer example; the
  installer offers it once it has scripting, when there is something to type
  at its prompt that a browser flash can't take away.
