# Catalog

The boards and programs the installer knows: what a board is, what it can
run, and which one to suggest. It's data, not code, so adding a board is
adding a file, and the rules that read it are small enough to fit on one
screen (*Matching*).

## Files

One file per entry; `../tools/build_catalog.py` validates them against
`schema/` and writes `web/catalog.json`, the one file the page loads. The
page never reads this directory. `../check.sh` runs that and the tests.

- `boards/<id>.json`, with its photo in `../web/boards/` as `<id>.jpg`, since
  the page serves it and a deploy ships `web/` alone. 4:3, as the board
  cards show it.
- `programs/<id>.json`
- `chips.json` -- families: display name, bootloader offset
- `tables.json` -- the partition tables the installer writes, as in
  bitbang-esp32 `partitions/`
- `usb.json` -- the port chooser's USB IDs
- `schema/` -- JSON Schema for each

## Boards

```json
{
  "id": "xiao-esp32s3-sense",
  "name": "Seeed Studio XIAO ESP32S3 Sense",
  "status": "active",
  "tested": "2026-11-13",
  "photo": "xiao-esp32s3-sense.jpg",
  "match": { "chip": "esp32s3", "flash_mb": 8, "psram_mb": 8 },
  "has": ["camera", "mic", "led", "sdcard", "psram"],
  "profile": { "led.pin": 21, "led.active_low": true },
  "questions": [
    { "id": "camera_attached", "text": "Is the camera board clipped on?",
      "photo": null, "if_no": { "remove": ["camera"] } }
  ],
  "recommended": null,
  "search": "XIAO ESP32S3 Sense"
}
```

- **`match`** is what reading the board must see for it to be a candidate.
  Only facts go here, and a fact the read couldn't get (`null`) doesn't rule
  a board out.
- **`search`** is what the board list's "find one" link searches Google
  Shopping for: precise enough to find a board that runs bitBang (name the
  PSRAM variant where there are others, such as `N8R8`). Google picks the
  visitor's country and stores; there are no affiliate links.
- **`has`** is what the board can do, from a fixed list in the schema
  (`camera`, `mic`, `speaker`, `led`, `rgb-led`, `button`, ...). A new one is
  a schema change, reviewed like code.
- **`profile`** is how the board is wired, for a program built for the whole
  chip, as the settings the firmware keeps it under; the installer writes
  them when it sets the board up. Settings, so they can be changed later: the
  LED hello blinks. Wiring a program can't safely guess at boot, like the
  camera's pins, is a per-board build instead (*Programs*).
- **`tested`** is when one was last installed on a real board, or `null`.
- **`status`** is `active`, or `discontinued`: still recognized and
  installable, so someone who has one gets the right programs, but no longer
  suggested for buying.

## Programs

```json
{
  "id": "camera",
  "name": "Live video",
  "blurb": "Video from the board's camera, on your phone, from anywhere.",
  "source": "https://github.com/richlegrand/bitbang-esp32/tree/main/examples/camera",
  "status": "active",
  "rank": 100,
  "needs": ["camera", "psram"],
  "projects": ["bitbang_camera", "camera", "camera-esp32s3-eye",
               "camera-esp32-cam-ai-thinker", "..."],
  "builds": {
    "esp32s3-eye": { "chip": "esp32s3", "version": "0.1.7",
                     "bootloader": { "url": "...", "sha256": "...", "size": 21072 },
                     "app": { "url": "...", "sha256": "...", "size": 1862112 },
                     "min_flash_mb": 4, "psram_mode": "octal" },
    "esp32-cam-ai-thinker": { "chip": "esp32", "version": "0.1.7",
                     "bootloader": { "url": "...", "sha256": "...", "size": 26160 },
                     "app": { "url": "...", "sha256": "...", "size": 1878464 },
                     "min_flash_mb": 4, "psram_mode": "quad" }
  },
  "first": "Your camera's picture should appear within a few seconds.",
  "replaced_by": null
}
```

- **`needs`** is matched against a board's `has`.
- **`builds`** are keyed by a board id or a chip. A chip's build runs on any
  board of that chip, its differences in the board's profile: hello and
  waveforms. A board's build is made for that board alone, and goes on no
  other: the camera, whose pins, microphone and screen are fixed when it's
  built. A board's own build wins over its chip's. Each build says which
  `chip` it's for; a board's must be that board's chip.
- **`min_revision` and `psram_mode`** on a build say what the image was built
  for. The S3 images are built for octal PSRAM, which a quad-PSRAM S3 (an
  N8R2, say) can't run; an ESP32 image built for revision 3 won't boot below
  v3.0. A board whose facts disagree isn't offered the build; unknown facts
  agree.
- **`rank`** orders the programs a board can run; the highest is suggested.
  The idea behind it: the most striking thing the board can do with nothing
  else attached.
- **`projects`** are the app `project_name` values that mean the program is
  already installed, so the page can offer an update. Old names stay in the
  list (`bitbang_camera`, and `camera-<board id>` from when each board's
  image had its own) for boards already out there.
- **`source`** is shown beside the blurb; **`first`**, if present, is what
  the last screen says to try first.
- **`status`** is `active`, or `retired`: not offered for a fresh install.
  `replaced_by` names its successor, which an update follows to the end of
  the chain.

Builds are immutable: each lives at a path with its version in it, with its
hash beside it, and the catalog only points at them. Rolling back a bad
release is pointing an entry at the previous build.

## Matching

```
candidates(facts)      = boards whose match agrees with facts (null agrees)
                         + generic(facts.chip)
programs(board, facts) = programs that are active (or the installed one's successor)
                         and need nothing the board lacks
                         and have a build for the chip that fits
suggested              = board.recommended, else the highest rank
```

That's all of it, in `../web/match.js`, with tests in `../tests/run.js`. It's
deliberately too small to grow into a rule language. The details:

- **Flash** is the detected size, halved when the chip reports it aliased.
  It picks the partition table: the largest that fits.
- **A board's capabilities** are its `has`, less what a *no* to one of its
  questions removes (unanswered counts as yes), with `psram` settled by the
  eFuses when they know: added when they see some, removed when they see
  none, left to the board when they can't tell (the ESP32-CAM).
- **Generic boards** aren't files: `generic-<chip>` is made for every family,
  with no pins and only what reading the board saw. Candidates are sorted by
  id, with the generic board last.
- **An update** preselects the installed program's successor, when the board
  is offered it.
- **Refusals** come first, in this order: locked (secure boot or flash
  encryption), flash that doesn't answer, a family no program has a build
  for, flash too small for any table, no PSRAM (the eFuses say there is
  none), and no active program with a build that fits (a quad-PSRAM S3, say).

## Questions

Two kinds, and no others:

1. **Which board?** Asked whenever more than one board is a candidate, with
   their photos. It comes from the data; no entry declares it.
2. **A board's own questions**, for what that board may or may not have.
   Each can only remove capabilities (`if_no.remove`), so a question can
   narrow what's offered but never invent something.

Anything more conditional than that is a change to the flow, made in code.

## Notes

- **An unpublished build** has `version`, `url` and `sha256` null, which the
  build reports as warnings; `--release` makes them errors, and downloads
  and checks each one that is set.
- **Photos:** `--release` requires one per board.
- **Board ids** are the firmware's too: the camera's builds are made with
  `-D BITBANG_BOARD=<board id>` (bitbang-esp32 `examples/camera/boards/`),
  so one name means one board everywhere.
- **Profile values:** `led.pin`, `led.active_low` and `led.open_drain` are the
  hello program's (bitbang-esp32 `examples/hello/main/led.c`): the LED switch
  on its settings page's Hello tab drives that pin, either way round. Other
  programs keep them, unused, so a board moved to hello later already has
  them. `led.open_drain` is for an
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
