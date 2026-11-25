# Fixtures

Facts records read by the detection spike on Nov 25 2026 (Chrome 152 on Linux,
esptool-js 0.7.1), one per board, kept as recorded. See bitbang-docs
`web-installer.md`, *What the spike found* and *Validation*.

`expect.json` is what `web/match.js` must make of each with the catalog as it
is: its candidate boards, and for each the programs offered, the default and
what an update would preselect. `tests/run.js` checks it, and checks that
every fixture has an entry. A catalog change that changes what a real board is
offered shows up as a failure here, to be fixed or accepted by editing
`expect.json` in the same commit. Adding a board read with the spike means
adding its record here and its entry there.

| File | Board | Note |
|---|---|---|
| `esp32s3-eye.json` | ESP32-S3-EYE | running BitBang camera |
| `xiao-esp32s3-sense.json` | Seeed Studio XIAO ESP32S3 Sense, camera on | running BitBang camera |
| `esp32s3-cam.json` | generic ESP32-S3-CAM (16 MB flash) | running BitBang camera |
| `esp32-cam-ai-thinker-mb.json` | AI-Thinker ESP32-CAM on its CH340 programmer board | running Espressif AT firmware |

These were read before two fixes to the spike, so they differ from what it
writes now:

- `revision` is a bare number (esptool-js's major number: 0 for the S3s, 3 for
  the ESP32); the spike now writes `v<major>.<minor>` from `description`,
  which these records also carry.
- The ESP32-CAM record was read with a baud change to 460800, which reset the
  board (*Baud rate*); the spike now stays at 115200 on a bridge.

The MAC addresses are redacted: `mac` is a placeholder (`00:00:00:00:00:01`
to `...:04`), and the eFuse words that hold it are zeroed (S3: `efuse_blk1`
words 0 and 1; ESP32: `efuse_blk0` words 1 and 2, whose word 2 also held the
MAC's CRC). Everything else -- and the rest of the `raw` words each fact came
from -- is as the boards reported it.
