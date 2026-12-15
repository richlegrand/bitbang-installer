#!/usr/bin/env python3
"""Each check in tools/build_catalog.py rejects what it is meant to.

Copies catalog/ to a temporary directory, breaks one thing, runs the build on
the copy, and expects it to fail with a message naming the problem. Run by
./check.sh.
"""

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "tools" / "build_catalog.py"


def edit(rel, fn):
    """A breakage: load catalog/<rel>, let fn change it, write it back."""
    def apply(d):
        p = d / rel
        doc = json.loads(p.read_text())
        fn(doc)
        p.write_text(json.dumps(doc))
    return apply


def setp(path, value):
    def fn(doc):
        *keys, last = path
        for k in keys:
            doc = doc[k]
        doc[last] = value
    return fn


def rename(rel, to):
    def apply(d):
        (d / rel).rename(d / to)
    return apply


CASES = [
    ("unknown capability", edit("boards/esp32s3-eye.json", setp(["has"], ["camera", "laser"])),
     "'laser' is not one of"),
    ("unknown field", edit("boards/esp32s3-eye.json", setp(["colour"], "red")),
     "Additional properties are not allowed"),
    ("id not the file name", rename("boards/esp32s3-eye.json", "boards/s3eye.json"),
     "is not the file name"),
    ("chip not in chips.json", edit("boards/esp32s3-eye.json", setp(["match", "chip"], "esp32x9")),
     "is not in chips.json"),
    ("bad profile key", edit("boards/esp32s3-eye.json", setp(["profile", "CameraBoard"], "x")),
     "does not match"),
    ("question removes what the board lacks",
     edit("boards/xiao-esp32s3-sense.json",
          setp(["questions", 0, "if_no", "remove"], ["display"])),
     "which the board doesn't have"),
    ("missing photo file", edit("boards/esp32s3-eye.json", setp(["photo"], "no-such-photo.jpg")),
     "photo no-such-photo.jpg is missing"),
    ("recommended not a program", edit("boards/esp32s3-eye.json", setp(["recommended"], "nope")),
     "recommended nope is not a program"),
    ("build too big for the 4 MB slot",
     edit("programs/hello.json", setp(["builds", "esp32", "app"],
                                       {"url": "/firmware/big.bin", "sha256": "0" * 64,
                                        "size": 0x1f0000 - 1000})),
     "leaves less than 64 KB"),
    ("a file whose bytes aren't the catalog's",
     edit("programs/hello.json", setp(["builds", "esp32", "app"],
                                       {"url": "/firmware/here.bin", "sha256": "0" * 64,
                                        "size": 5})),
     "sha256 doesn't match"),
    ("a file of the wrong size",
     edit("programs/hello.json", setp(["builds", "esp32", "app"],
                                       {"url": "/firmware/here.bin", "sha256": "0" * 64,
                                        "size": 6})),
     "5 bytes, catalog says 6"),
    ("a file URL off /firmware/ and not https",
     edit("programs/hello.json", setp(["builds", "esp32", "app"],
                                       {"url": "http://example.com/a.bin", "sha256": "0" * 64,
                                        "size": 5})),
     "is not valid under any"),
    ("same project in two programs", edit("programs/hello.json", setp(["projects"], ["bitbang_camera"])),
     "project bitbang_camera also names"),
    ("replaced_by on an active program", edit("programs/hello.json", setp(["replaced_by"], "camera")),
     "isn't retired"),
    ("replaced_by to nothing",
     lambda d: (edit("programs/hello.json", setp(["status"], "retired"))(d),
                edit("programs/hello.json", setp(["replaced_by"], "gone"))(d)),
     "replaced_by gone is not a program"),
    ("replaced_by loop",
     lambda d: [edit(f"programs/{a}.json", setp(["status"], "retired"))(d) or
                edit(f"programs/{a}.json", setp(["replaced_by"], b))(d)
                for a, b in (("hello", "camera"), ("camera", "hello"))],
     "chain loops"),
    ("overlapping partitions",
     edit("tables.json", setp(["ota_4mb", "partitions", 3, "offset"], "0x100000")),
     "overlaps"),
    # The last partition, whichever it is, so the layout can change under it.
    ("table past its flash",
     edit("tables.json", setp(["ota_4mb", "partitions", -1, "size"], "0x100000")),
     "end past 4 MB"),
    ("usb ID twice",
     edit("usb.json", lambda doc: doc.append(dict(doc[2]))),
     "listed twice"),
    ("a board's build for another chip",
     edit("programs/hello.json",
          lambda doc: doc["builds"].update({"esp32s3-eye": dict(doc["builds"]["esp32"])})),
     "but esp32s3-eye is an esp32s3"),
    ("a chip's build for another chip",
     edit("programs/hello.json", setp(["builds", "esp32", "chip"], "esp32s3")),
     "chip esp32s3 under the key esp32"),
    ("a build keyed by neither a board nor a chip",
     edit("programs/hello.json",
          lambda doc: doc["builds"].update({"no-such-board": dict(doc["builds"]["esp32"])})),
     "no-such-board is neither a board nor a chip"),
    ("bad sha256", edit("programs/hello.json", setp(["builds", "esp32", "app"],
                                                     {"url": "/firmware/a.bin", "sha256": "abc",
                                                      "size": 1})),
     "is not valid"),
]


FIRMWARE = None    # the tests' own /firmware/, set in main


def run(catalog_dir, out, *extra):
    return subprocess.run([sys.executable, str(BUILD), "--catalog", str(catalog_dir),
                           "--out", str(out), "--firmware", str(FIRMWARE), *extra],
                          capture_output=True, text=True)


def main():
    global FIRMWARE
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        # One file, five bytes, for the cases that check a file's bytes. Not
        # the real firmware/, so what's built locally can't change a result.
        FIRMWARE = tmp / "firmware"
        FIRMWARE.mkdir()
        (FIRMWARE / "here.bin").write_bytes(b"hello")
        r = run(ROOT / "catalog", tmp / "ok.json")
        if r.returncode != 0:
            print(f"FAIL the catalog as it is doesn't build:\n{r.stdout}")
            return 1
        for name, breakage, want in CASES:
            d = tmp / "c"
            shutil.rmtree(d, ignore_errors=True)
            shutil.copytree(ROOT / "catalog", d)
            breakage(d)
            out = tmp / "out.json"
            out.unlink(missing_ok=True)
            r = run(d, out)
            if r.returncode == 0 or want not in r.stdout or out.exists():
                failed += 1
                print(f"FAIL {name}: exit {r.returncode}, wanted {want!r} in:\n{r.stdout}")
        # Every board may have a photo, so take one away to see it refused.
        d = tmp / "c"
        shutil.rmtree(d, ignore_errors=True)
        shutil.copytree(ROOT / "catalog", d)
        edit("boards/esp32s3-eye.json", setp(["photo"], None))(d)
        r = run(d, tmp / "rel.json", "--release")
        if r.returncode == 0 or "no photo" not in r.stdout:
            failed += 1
            print(f"FAIL --release accepted a catalog with no photos:\n{r.stdout}")
        # Every build may be published, so unpublish one to see it refused.
        d = tmp / "c"
        shutil.rmtree(d, ignore_errors=True)
        shutil.copytree(ROOT / "catalog", d)
        edit("programs/hello.json", setp(["builds", "esp32", "version"], None))(d)
        r = run(d, tmp / "rel2.json", "--release")
        if r.returncode == 0 or "not published" not in r.stdout:
            failed += 1
            print(f"FAIL --release accepted an unpublished build:\n{r.stdout}")
    total = len(CASES) + 3
    print(f"{total - failed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
