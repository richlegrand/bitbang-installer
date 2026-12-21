#!/usr/bin/env python3
"""Validate catalog/ and write web/catalog.json, the one file the page loads.

bitbang-docs web-installer.md, *The catalog* and *Validation*. Any error
stops the build with a nonzero exit, so a deploy that runs this can't ship a
broken catalog.

    tools/build_catalog.py              check the data, write web/catalog.json
    tools/build_catalog.py --release    also require what a deploy needs:
                                        a photo for every board, every build
                                        published, and every file it names
                                        present with its size and hash

A file's URL is /firmware/<path> (served by bitba.ng, and by serve.sh
locally) or https://. A /firmware/ file found in --firmware (default
firmware/) is always checked against its size and SHA-256; --base checks
the ones it doesn't find there by downloading them from that site.

The checks that need matching (every board offered a program, the fixtures'
expected results) are in tests/run.js, against the file this writes.
"""

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "catalog"
OUT = ROOT / "web" / "catalog.json"
FIRMWARE = ROOT / "firmware"
FIRMWARE_PREFIX = "/firmware/"

# Room every build must leave in the smallest app slot it can be installed
# into, so the next release of it still fits (web-installer.md, *What is
# written*: the 4 MB slot is the tight one).
SLOT_MARGIN = 64 * 1024

CATALOG_VERSION = 1


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--release", action="store_true",
                    help="require photos and published, verified builds")
    ap.add_argument("--catalog", type=Path, default=CATALOG,
                    help="the catalog directory (default: catalog/)")
    ap.add_argument("--out", type=Path, default=OUT,
                    help="where to write catalog.json (default: web/catalog.json)")
    ap.add_argument("--firmware", type=Path, default=FIRMWARE,
                    help="local copy of /firmware/ to check files against (default: firmware/)")
    ap.add_argument("--base", default=None,
                    help="a site to download /firmware/ files from when they aren't "
                         "local, e.g. https://bitba.ng")
    args = ap.parse_args()
    catalog_dir, out = args.catalog, args.out
    # Photos are served with the page, so they live beside it, not in catalog/:
    # a deploy ships web/ alone.
    photo_dir = Path(__file__).resolve().parent.parent / "web" / "boards"

    errors = []
    warnings = []

    schemas = {p.name: load(p) for p in (catalog_dir / "schema").glob("*.schema.json")}
    resolver_store = {name: s for name, s in schemas.items()}

    def validate(doc, schema_name, where):
        schema = schemas[schema_name]
        resolver = jsonschema.RefResolver(base_uri=schema_name, referrer=schema,
                                          store=resolver_store)
        v = jsonschema.Draft202012Validator(schema, resolver=resolver)
        for e in sorted(v.iter_errors(doc), key=lambda e: list(e.path)):
            path = "/".join(str(p) for p in e.path) or "(top)"
            errors.append(f"{where}: {path}: {e.message}")

    chips = load(catalog_dir / "chips.json")
    validate(chips, "chips.schema.json", "chips.json")
    usb = load(catalog_dir / "usb.json")
    validate(usb, "usb.schema.json", "usb.json")
    tables = load(catalog_dir / "tables.json")
    validate(tables, "tables.schema.json", "tables.json")

    def entries(kind, schema_name):
        docs = []
        for path in sorted((catalog_dir / kind).glob("*.json")):
            doc = load(path)
            where = f"{kind}/{path.name}"
            validate(doc, schema_name, where)
            if doc.get("id") != path.stem:
                errors.append(f"{where}: id {doc.get('id')!r} is not the file name")
            docs.append((where, doc))
        return docs

    boards = entries("boards", "board.schema.json")
    programs = entries("programs", "program.schema.json")
    if errors:
        return report(errors, warnings)

    program_ids = {p["id"] for _, p in programs}
    board_ids = {b["id"] for _, b in boards}
    if program_ids & board_ids:
        errors.append(f"ids used by both a board and a program: {sorted(program_ids & board_ids)}")
    # A build's key is a board or a chip, so the two can't share a name.
    if board_ids & set(chips):
        errors.append(f"ids used by both a board and a chip: {sorted(board_ids & set(chips))}")

    # USB: no ID twice.
    seen = set()
    for u in usb:
        key = (u["vid"], u["pid"])
        if key in seen:
            errors.append(f"usb.json: {u['vid']}:{u['pid']} listed twice")
        seen.add(key)

    # Tables: partitions in order, not overlapping, inside the flash, the
    # first app slot where the bootloader looks for it.
    for tid, t in tables.items():
        end = 0
        for p in t["partitions"]:
            off, size = int(p["offset"], 16), int(p["size"], 16)
            if off < end:
                errors.append(f"tables.json: {tid}: {p['label']} overlaps the partition before it")
            end = off + size
        if end > t["flash_mb"] * 1024 * 1024:
            errors.append(f"tables.json: {tid}: partitions end past {t['flash_mb']} MB")
        if not any(p["label"] == "ota_0" for p in t["partitions"]):
            errors.append(f"tables.json: {tid}: no ota_0")

    def slot(tid):
        return min(int(p["size"], 16) for p in tables[tid]["partitions"]
                   if p["label"].startswith("ota_"))

    # Boards.
    for where, b in boards:
        if b["match"]["chip"] not in chips:
            errors.append(f"{where}: match.chip {b['match']['chip']} is not in chips.json")
        if b["recommended"] is not None and b["recommended"] not in program_ids:
            errors.append(f"{where}: recommended {b['recommended']} is not a program")
        ids = [q["id"] for q in b["questions"]]
        if len(ids) != len(set(ids)):
            errors.append(f"{where}: two questions with one id")
        for q in b["questions"]:
            stray = set(q["if_no"]["remove"]) - set(b["has"])
            if stray:
                errors.append(f"{where}: question {q['id']} removes {sorted(stray)}, "
                              "which the board doesn't have")
        for photo in [b["photo"]] + [q["photo"] for q in b["questions"]]:
            if photo is not None and not (photo_dir / photo).is_file():
                errors.append(f"{where}: photo {photo} is missing from web/boards/")
        if args.release:
            if b["photo"] is None:
                errors.append(f"{where}: no photo (the board pick shows photos)")
            if b["tested"] is None and b["search"]:
                errors.append(f"{where}: a shopping search for a board never tested")

    # Programs.
    projects = {}
    for where, p in programs:
        for name in p["projects"]:
            if name in projects:
                errors.append(f"{where}: project {name} also names {projects[name]}")
            projects[name] = p["id"]
        if p["replaced_by"] is not None:
            if p["replaced_by"] not in program_ids:
                errors.append(f"{where}: replaced_by {p['replaced_by']} is not a program")
            if p["status"] != "retired":
                errors.append(f"{where}: replaced_by set on a program that isn't retired")
        board_chip = {b["id"]: b["match"]["chip"] for _, b in boards}
        for key, build in p["builds"].items():
            at = f"{where}: builds.{key}"
            if build["chip"] not in chips:
                errors.append(f"{at}: chip {build['chip']} is not in chips.json")
            # A key is a board, whose chip the build must be for, or a chip,
            # which the build must be.
            if key in board_chip:
                if build["chip"] != board_chip[key]:
                    errors.append(f"{at}: built for {build['chip']}, but {key} "
                                  f"is an {board_chip[key]}")
            elif key in chips:
                if build["chip"] != key:
                    errors.append(f"{at}: chip {build['chip']} under the key {key}")
            else:
                errors.append(f"{at}: {key} is neither a board nor a chip")
            fits = [tid for tid, t in tables.items() if t["flash_mb"] >= build["min_flash_mb"]]
            if not fits:
                errors.append(f"{at}: no table for min_flash_mb {build['min_flash_mb']}")
            elif build["app"] is not None:
                size = build["app"]["size"]
                room = min(slot(tid) for tid in fits)
                if size + SLOT_MARGIN > room:
                    errors.append(f"{at}: {size} bytes leaves less than "
                                  f"{SLOT_MARGIN // 1024} KB of a {room}-byte slot")
            unpublished = [k for k in ("version", "bootloader", "app") if build[k] is None]
            if unpublished:
                msg = f"{at}: not published ({', '.join(unpublished)} unset)"
                (errors if args.release else warnings).append(msg)
            for part in ("bootloader", "app"):
                if build[part] is not None:
                    check_file(f"{at}.{part}", build[part], args, errors, warnings)

    # Tables: each one's binary, which the installer writes at 0x8000.
    for tid, t in tables.items():
        if t["bin"] is None:
            (errors if args.release else warnings).append(f"tables.json: {tid}: no bin")
        else:
            check_file(f"tables.json: {tid}.bin", t["bin"], args, errors, warnings)

    # Retired chains end at an active program, without a cycle.
    by_id = {p["id"]: p for _, p in programs}
    for where, p in programs:
        seen, cur = [], p
        while cur is not None and cur["replaced_by"] is not None:
            if cur["id"] in seen:
                errors.append(f"{where}: replaced_by chain loops: {' -> '.join(seen + [cur['id']])}")
                cur = None
                break
            seen.append(cur["id"])
            cur = by_id.get(cur["replaced_by"])
        if cur is not None and p["status"] == "retired" and cur["status"] != "active":
            errors.append(f"{where}: replaced_by chain ends at {cur['id']}, which isn't active")
        if p["status"] == "retired" and p["replaced_by"] is None:
            warnings.append(f"{where}: retired with no successor; Update can't follow it")

    if errors:
        return report(errors, warnings)

    catalog = {
        "catalog_version": CATALOG_VERSION,
        "chips": chips,
        "usb": usb,
        "tables": tables,
        "boards": [b for _, b in boards],
        "programs": [p for _, p in programs],
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(catalog, f, indent=1, sort_keys=True)
        f.write("\n")
    report(errors, warnings)
    print(f"wrote {out}: {len(boards)} boards, {len(programs)} programs")
    return 0


def check_file(at, f, args, errors, warnings):
    """A file the installer writes: its bytes against its size and hash.

    From the local --firmware copy when it's there; else downloaded from
    --base (or from its own https:// URL); else, outside --release, a
    warning that it wasn't checked."""
    url = f["url"]
    data = None
    if url.startswith(FIRMWARE_PREFIX):
        local = args.firmware / url[len(FIRMWARE_PREFIX):]
        if local.is_file():
            data = local.read_bytes()
        elif args.base:
            url = args.base.rstrip("/") + url
        else:
            (errors if args.release else warnings).append(
                f"{at}: {f['url']} not in {args.firmware}; not checked")
            return
    if data is None:
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                data = r.read()
        except Exception as e:  # noqa: BLE001 -- any failure is the same finding
            errors.append(f"{at}: {url}: {e}")
            return
    if len(data) != f["size"]:
        errors.append(f"{at}: {len(data)} bytes, catalog says {f['size']}")
    if hashlib.sha256(data).hexdigest() != f["sha256"]:
        errors.append(f"{at}: sha256 doesn't match")


def report(errors, warnings):
    for w in warnings:
        print(f"warning: {w}")
    for e in errors:
        print(f"error: {e}")
    if errors:
        print(f"{len(errors)} error(s); nothing written")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
