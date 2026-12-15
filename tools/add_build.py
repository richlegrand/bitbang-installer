#!/usr/bin/env python3
"""Record a release image in the catalog, from its manifest.

    tools/add_build.py <firmware>/<program>/<version>/<build>/manifest.json

The manifest is what bitbang-esp32's tools/release_image.sh writes beside the
image. This sets catalog/programs/<program>.json's builds.<build>, where
<build> is a board id or a chip -- chip, version, bootloader and app, each
with its /firmware/ URL, size and SHA-256, and the PSRAM mode and lowest chip
revision the image was built for -- and the
partition tables' bins in catalog/tables.json. It keeps what the manifest
doesn't say (min_flash_mb), and refuses a manifest whose files aren't beside
it with the sizes and hashes it records.

Then ./check.sh, which checks every file again against the catalog.
"""

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "catalog"


def file_entry(path, url, want):
    data = path.read_bytes()
    if len(data) != want["size"] or hashlib.sha256(data).hexdigest() != want["sha256"]:
        sys.exit(f"{path}: not the file the manifest describes")
    return {"url": url, "sha256": want["sha256"], "size": want["size"]}


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__.split("\n\n")[1])
    manifest_path = Path(sys.argv[1]).resolve()
    m = json.loads(manifest_path.read_text())
    here = manifest_path.parent                          # <program>/<version>/<build>
    firmware = here.parent.parent.parent                 # the /firmware/ root
    url = f"/firmware/{m['program']}/{m['version']}/{m['build']}"

    prog_path = CATALOG / "programs" / f"{m['program']}.json"
    if not prog_path.is_file():
        sys.exit(f"no program {m['program']} in the catalog")
    prog = json.loads(prog_path.read_text())
    if m["project"] not in prog["projects"]:
        sys.exit(f"{m['program']}'s projects don't include {m['project']}, the image's project name")

    old = prog["builds"].get(m["build"], {})
    build = {
        "chip": m["chip"],
        "version": m["version"],
        "bootloader": file_entry(here / "bootloader.bin", f"{url}/bootloader.bin", m["bootloader"]),
        "app": file_entry(here / "app.bin", f"{url}/app.bin", m["app"]),
        "min_flash_mb": old.get("min_flash_mb", 4),
    }
    if m["psram_mode"] in ("quad", "octal"):
        build["psram_mode"] = m["psram_mode"]
    if m.get("min_rev_full", 0):
        build["min_revision"] = f"v{m['min_rev_full'] // 100}.{m['min_rev_full'] % 100}"
    prog["builds"][m["build"]] = build
    prog_path.write_text(json.dumps(prog, indent=2) + "\n")

    tables_path = CATALOG / "tables.json"
    tables = json.loads(tables_path.read_text())
    for name, want in m["tables"].items():
        if name in tables:
            tables[name]["bin"] = file_entry(firmware / "tables" / f"{name}.bin",
                                             f"/firmware/tables/{name}.bin", want)
    tables_path.write_text(json.dumps(tables, indent=2) + "\n")

    print(f"{m['program']} {m['version']} for {m['build']}: "
          f"app {m['app']['size']} bytes, from {m['commit'][:7]}")


if __name__ == "__main__":
    main()
