// Detection spike for the web installer (bitbang-docs/web-installer.md,
// *Detection* and *Order of work*, 1). Reads a board over Web Serial into a
// facts record and writes nothing to it: every flash access here is a read.
//
// The record follows the design's facts record. Fields the design doesn't
// have yet are added, never changed (facts_version stays 1), and `raw` keeps
// the eFuse words and headers it was derived from, so a record kept as a
// fixture can be re-derived if the derivation changes.

import { ESPLoader, Transport } from '../vendor/esptool-js-0.7.1/bundle.js';

// The chooser's filters (web-installer.md, *USB IDs*).
const USB_FILTERS = [
    { usbVendorId: 0x303a },                       // Espressif: USB-Serial/JTAG, TinyUSB, S2 ROM
    { usbVendorId: 0x10c4, usbProductId: 0xea60 }, // CP210x
    { usbVendorId: 0x1a86, usbProductId: 0x7523 }, // CH340
    { usbVendorId: 0x1a86, usbProductId: 0x55d4 }, // CH9102
    { usbVendorId: 0x0403, usbProductId: 0x6001 }, // FTDI
    { usbVendorId: 0x0403, usbProductId: 0x6010 },
    { usbVendorId: 0x0403, usbProductId: 0x6015 },
];

const BRIDGES = {
    '10c4:ea60': 'CP210x', '1a86:7523': 'CH340', '1a86:55d4': 'CH9102',
    '0403:6001': 'FTDI', '0403:6010': 'FTDI', '0403:6015': 'FTDI',
};

const $ = (id) => document.getElementById(id);
const hex = (n, w = 8) => (n >>> 0).toString(16).padStart(w, '0');
const log = (s) => { $('log').textContent += s + '\n'; $('log').scrollTop = 1e9; };
const step = (s) => { $('found').textContent += s + '\n'; };

const terminal = {
    clean() {},
    writeLine(s) { log(s); },
    write(s) { $('log').textContent += s; },
};

let busy = false;

async function detect(showAll) {
    if (busy) return;
    if (!('serial' in navigator)) {
        $('found').textContent = 'This browser has no Web Serial. Use Chrome or Edge on a desktop.';
        return;
    }
    let port;
    try {
        port = await navigator.serial.requestPort(showAll ? {} : { filters: USB_FILTERS });
    } catch {
        $('found').textContent = 'No board chosen. If the list was empty: a charge-only cable, '
            + 'a missing driver (CH340/CP210x on Windows and older macOS), or on Linux, '
            + 'membership of the dialout group.';
        return;
    }
    busy = true;
    $('found').textContent = '';
    $('log').textContent = '';
    $('json').textContent = '';
    $('save').disabled = true;
    const t0 = performance.now();
    let transport = null;
    try {
        const debug = $('debug').checked;
        const facts = await read(port, { debug, manual: $('manual').checked },
                                 (t) => { transport = t; });
        facts.spike = {
            ms: Math.round(performance.now() - t0),
            at: new Date().toISOString(),
            ua: navigator.userAgent,
            note: $('note').value.trim() || null,
        };
        show(facts);
    } catch (e) {
        step('FAILED: ' + (e && e.message ? e.message : e));
        log(String(e && e.stack ? e.stack : e));
        // The transport's own trace: every signal change and every byte, and
        // whether its read loop ended (the port dropping out on a reset).
        if (transport && transport.traceLog) {
            const lines = transport.traceLog.split('\n');
            log('--- transport trace (' + lines.length + ' lines, first 150) ---');
            log(lines.slice(0, 150).join('\n'));
        }
    } finally {
        try { await transport.disconnect(); } catch { /* already closed */ }
        busy = false;
    }
}

// Open the port and reach the ROM.
//
// A Linux tty last opened by pyserial (idf.py monitor, and others) is left
// with VMIN=0/VTIME=0, and Chrome before Chromium 45ccdf6e7a (Sep 18 2026,
// "serial: Set VMIN/VTIME explicitly...") doesn't reset them: read() then
// returns 0 whenever no byte is waiting, which Chrome reports as "The device
// has been lost" and ends the stream, milliseconds after open and before any
// reset. Reopening doesn't help (same tty settings). Replugging does: a new
// tty starts with VMIN=1. Seen Nov 25 on the S3-EYE, Chrome 152.
//
// The transport traces during connect: that trace is how the dead read loop
// is seen.
// The first Chromium with 45ccdf6e7a (chromiumdash: earliest 156.0.8067.0,
// stable 156.0.8078.25).
const FIXED_IN = 156;

// The Chromium version under any brand (Chrome, Edge, Brave, ...).
function chromiumMajor() {
    const brands = navigator.userAgentData && navigator.userAgentData.brands;
    const b = brands && brands.find(x => x.brand === 'Chromium');
    if (b) return parseInt(b.version, 10);
    const m = navigator.userAgent.match(/Chrom(?:e|ium)\/(\d+)/);
    return m ? parseInt(m[1], 10) : null;
}

// The baud rate stays at 115200 on a USB-to-serial bridge. Web Serial changes
// it by closing and reopening the port, and on the ESP32-CAM's CH340
// programmer board that toggles reset: the chip reboots, and esptool-js falls
// back to 115200 and loads its stub again (seen Nov 25, 4 s lost). Detection
// reads about 20 KB, so 115200 costs under 2 s. Native USB ignores the rate.
async function reachRom(port, manual, debug, setTransport, bridged) {
    const transport = new Transport(port, true);
    setTransport(transport);
    const loader = new ESPLoader({ transport, baudrate: bridged ? 115200 : 460800,
                                   romBaudrate: 115200, terminal, debugLogging: debug });
    try {
        await loader.detectChip(manual ? 'no_reset' : 'default_reset', 2);
    } catch (e) {
        if (/device has been lost/.test(transport.traceLog || '')) {
            const v = chromiumMajor();
            const old = /Linux/.test(navigator.userAgent) && v != null && v < FIXED_IN;
            const err = new Error('The port stopped working as soon as it was opened. '
                + 'Unplug the board, plug it back in, and try again.'
                + (old ? ` Updating your browser to version ${FIXED_IN} or later fixes this for `
                    + `good (this one is ${v}).` : '')
                + ' (A serial monitor such as idf.py monitor used this port last and left '
                + 'it in a state older browsers misread.)');
            err.stale_tty = true;
            throw err;
        }
        throw e;
    }
    transport.tracing = false;     // a byte-by-byte trace of flash reads is slow
    return { loader, transport };
}

async function read(port, { debug, manual }, setTransport) {
    const info = port.getInfo();
    const vid = info.usbVendorId != null ? hex(info.usbVendorId, 4) : null;
    const pid = info.usbProductId != null ? hex(info.usbProductId, 4) : null;
    const facts = {
        facts_version: 1,
        usb: { vid, pid, kind: null, bridge: BRIDGES[`${vid}:${pid}`] || null },
        chip: null, description: null, revision: null, package: null,
        features: null, mac: null, crystal_mhz: null,
        flash: { jedec: null, mb: null, embedded: null, aliased: null },
        psram: { mb: null, embedded: null, known: false, mode: null },
        security: { secure_boot: null, flash_encryption: null, download_mode: null },
        existing: null,
        raw: {},
    };
    step(`USB ${vid || '?'}:${pid || '?'}` + (facts.usb.bridge ? ` (${facts.usb.bridge})` : ''));

    // ROM first: chip, eFuses and security info are read before the stub
    // replaces the ROM's command handler. 'no_reset' for a board put into
    // download mode by hand (BOOT held across a RESET).
    const { loader } = await reachRom(port, manual, debug, setTransport, vid !== '303a');
    facts.connect = manual ? 'manual' : 'auto';
    const chip = loader.chip;
    facts.chip = chip.CHIP_NAME.toLowerCase().replace(/-/g, '');
    facts.security.download_mode = loader.secureDownloadMode ? 'secure' : 'normal';
    if (loader.secureDownloadMode) {
        step(`${chip.CHIP_NAME}, in secure download mode: nothing more can be read.`);
        return facts;
    }
    facts.description = await chip.getChipDescription(loader);
    // From the description: esptool-js's getChipRevision gives only the major
    // number on some chips ("revision v0.2" came back as 0).
    const rv = facts.description.match(/revision v?(\d+)(?:\.(\d+))?/);
    facts.revision = rv ? `v${rv[1]}.${rv[2] ?? 0}` : null;
    facts.features = (await chip.getChipFeatures(loader)).map(s => s.trim());
    facts.crystal_mhz = await chip.getCrystalFreq(loader);
    facts.mac = await chip.readMac(loader);
    step(facts.description);
    step('Features: ' + facts.features.join(', '));

    if (facts.chip === 'esp32') await esp32Specifics(loader, chip, facts);
    else if (facts.chip === 'esp32s3') await s3Specifics(loader, chip, facts);
    else step(`(no eFuse decoding for ${chip.CHIP_NAME} in this spike)`);

    // From the USB IDs, which say it outright; the chip's own registers are
    // the fallback for a port the browser gave no IDs for.
    if (vid === '303a' && pid === '1001') facts.usb.kind = 'usb-serial-jtag';
    else if (vid === '303a') facts.usb.kind = 'usb-otg';
    else if (facts.usb.bridge) facts.usb.kind = 'uart-bridge';
    else {
        try {
            if (chip.usesUsbJtagSerial && await chip.usesUsbJtagSerial(loader)) facts.usb.kind = 'usb-serial-jtag';
            else if (await loader.usesUsbOtg()) facts.usb.kind = 'usb-otg';
        } catch { /* unknown */ }
    }

    // The stub, for flash reads.
    await loader.runStub();
    if (loader.romBaudrate !== loader.baudrate) await loader.changeBaud();

    const id = await loader.readFlashId();
    facts.raw.flash_id = hex(id, 6);
    // readFlashId is manufacturer | memory type << 8 | capacity << 16.
    const mfr = id & 0xff, type = (id >> 8) & 0xff, cap = (id >> 16) & 0xff;
    facts.flash.jedec = hex(mfr, 2) + hex(type, 2) + hex(cap, 2);
    if (id === 0xffffff || id === 0) {
        step('Flash does not answer (ID ' + facts.raw.flash_id + ').');
        return facts;
    }
    if (cap >= 0x12 && cap <= 0x1a) facts.flash.mb = (1 << cap) / (1024 * 1024);
    step(`Flash ${facts.flash.mb ?? '?'} MB (JEDEC ${facts.flash.jedec})`
        + (facts.flash.embedded ? ', in package' : ''));

    if (facts.flash.mb) await aliasCheck(loader, facts);
    await existing(loader, chip, facts);

    step(`PSRAM: ${facts.psram.mb != null ? facts.psram.mb + ' MB' : 'not visible to the ROM'}`
        + (facts.psram.mode ? `, ${facts.psram.mode}` : '')
        + (facts.psram.known ? '' : ' (external PSRAM cannot be seen from here)'));

    // Back to its own firmware.
    try { await loader.after('hard_reset'); } catch (e) { log('reset: ' + e); }
    return facts;
}

// ESP32: package decides embedded flash and PSRAM; external PSRAM is invisible.
async function esp32Specifics(loader, chip, facts) {
    const BASE = 0x3ff5a000;
    const w = [];
    for (let i = 0; i < 7; i++) w.push(await loader.readReg(BASE + 4 * i));
    facts.raw.efuse_blk0 = w.map(v => hex(v));
    const word3 = w[3];
    const pkg = ((word3 >> 9) & 0x07) + (((word3 >> 2) & 0x1) << 3);
    facts.package = { 0: 'D0WDQ6', 1: 'D0WD', 2: 'D2WD', 4: 'U4WDH', 5: 'PICO-D4/V3',
        6: 'PICO-V3-02', 7: 'D0WDR2-V3' }[pkg] || `pkg ${pkg}`;
    facts.flash.embedded = [2, 4, 5, 6].includes(pkg);
    if (pkg === 6 || pkg === 7) {
        facts.psram = { mb: 2, embedded: true, known: true, mode: 'quad' };
    } else {
        facts.psram = { mb: null, embedded: false, known: false, mode: null };
    }
    const cryptCnt = (w[0] >> 20) & 0x7f;
    facts.security.flash_encryption = popcount(cryptCnt) % 2 === 1;
    const absDone = w[6];
    // ABS_DONE_1 counts only from revision 3 (Python esptool's rev >= 300).
    const major = parseInt(String(facts.revision || 'v0').slice(1), 10) || 0;
    facts.security.secure_boot = !!(absDone & (1 << 4))
        || (major >= 3 && !!(absDone & (1 << 5)));
}

// ESP32-S3: flash and PSRAM in the package are in eFuse block 1. PSRAM mode
// follows from the part: R8/R16 parts are octal, R2/R4 quad (to confirm).
async function s3Specifics(loader, chip, facts) {
    const BLK1 = 0x60007000 + 0x44;
    const w = [];
    for (let i = 0; i < 6; i++) w.push(await loader.readReg(BLK1 + 4 * i));
    facts.raw.efuse_blk1 = w.map(v => hex(v));
    const flashCap = (w[3] >> 27) & 0x07;
    const psramCap = ((w[4] >> 3) & 0x03) | (((w[5] >> 19) & 0x01) << 2);
    const psramVendor = (w[4] >> 7) & 0x03;
    facts.raw.flash_cap = flashCap;
    facts.raw.psram_cap = psramCap;
    facts.raw.psram_vendor = { 1: 'AP_3v3', 2: 'AP_1v8' }[psramVendor] || psramVendor;
    facts.package = { 0: 'QFN56' }[(w[3] >> 21) & 0x07] || `pkg ${(w[3] >> 21) & 0x07}`;
    facts.flash.embedded = flashCap !== 0;
    const mb = { 0: null, 1: 8, 2: 2, 3: 16, 4: 4 }[psramCap];
    facts.psram = {
        mb: mb ?? null,
        embedded: psramCap !== 0,
        known: true,                       // S3 PSRAM is in the package, so the eFuse says
        mode: mb == null ? null : (mb >= 8 ? 'octal' : 'quad'),
    };
    try {
        const sec = await loader.getSecurityInfo();
        facts.raw.security_flags = hex(sec.flags);
        facts.raw.flash_crypt_cnt = sec.flashCryptCnt;
        facts.security.secure_boot = !!sec.parsedFlags.SECURE_BOOT_EN;
        facts.security.flash_encryption = popcount(sec.flashCryptCnt) % 2 === 1;
    } catch (e) {
        log('security info: ' + e);
    }
}

// Relabeled flash reports twice its size and wraps: the top half reads back
// the bottom half. Non-destructive: two 4 KB reads.
async function aliasCheck(loader, facts) {
    const half = facts.flash.mb * 1024 * 1024 / 2;
    const a = await loader.readFlash(0, 4096);
    const b = await loader.readFlash(half, 4096);
    const blank = a.every(x => x === 0xff);
    facts.flash.aliased = !blank && a.every((x, i) => x === b[i]);
    if (facts.flash.aliased) step(`Flash looks relabeled: the top half mirrors the bottom.`);
}

// What's installed: bootloader header, partition table, otadata, and the
// running app's description record.
async function existing(loader, chip, facts) {
    const blOffset = facts.chip === 'esp32' ? 0x1000 : 0x0;
    const bl = await loader.readFlash(blOffset, 16);
    facts.raw.bootloader_header = toHex(bl);
    const ex = { kind: 'blank', project: null, version: null, idf: null, date: null,
                 table: null, partitions: [], running: null, bootloader: null };
    facts.existing = ex;
    if (bl[0] === 0xe9) {
        ex.bootloader = {
            flash_mode: ['qio', 'qout', 'dio', 'dout'][bl[2]] || bl[2],
            flash_size: ['1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB'][bl[3] >> 4] || (bl[3] >> 4),
            flash_freq: bl[3] & 0x0f,
        };
    }

    const pt = await loader.readFlash(0x8000, 0xc00);
    for (let off = 0; off + 32 <= pt.length; off += 32) {
        if (pt[off] !== 0xaa || pt[off + 1] !== 0x50) break;
        const dv = new DataView(pt.buffer, pt.byteOffset + off, 32);
        ex.partitions.push({
            type: pt[off + 2], subtype: pt[off + 3],
            offset: dv.getUint32(4, true), size: dv.getUint32(8, true),
            label: cstr(pt.subarray(off + 12, off + 28)),
        });
    }
    if (!ex.partitions.length) {
        if (bl[0] === 0xe9) ex.kind = 'other';
        step(bl[0] === 0xe9 ? 'Installed: a bootloader but no partition table.' : 'Installed: nothing (blank).');
        return;
    }
    const sum = ex.partitions.reduce((s, p) => Math.max(s, p.offset + p.size), 0);
    ex.table = ex.partitions.map(p => `${p.label}@${hex(p.offset, 0)}+${hex(p.size, 0)}`).join(',');
    facts.raw.partitions_end = hex(sum, 0);

    const apps = ex.partitions.filter(p => p.type === 0);
    const otas = apps.filter(p => p.subtype >= 0x10 && p.subtype < 0x20).sort((a, b) => a.subtype - b.subtype);
    let running = apps.find(p => p.subtype === 0x00) || otas[0] || apps[0];
    const otadata = ex.partitions.find(p => p.type === 1 && p.subtype === 0x00);
    if (otadata && otas.length) {
        const od = await loader.readFlash(otadata.offset, 0x2000);
        let best = 0;
        for (const at of [0, 0x1000]) {
            const seq = new DataView(od.buffer, od.byteOffset + at, 4).getUint32(0, true);
            if (seq !== 0xffffffff && seq > best) best = seq;
        }
        facts.raw.ota_seq = best;
        if (best) running = otas[(best - 1) % otas.length];
    }
    if (!running) { ex.kind = 'other'; return; }
    ex.running = running.label;

    const img = await loader.readFlash(running.offset, 256);
    if (img[0] !== 0xe9) {
        ex.kind = 'other';
        step(`Installed: partition table, but ${running.label} holds no app.`);
        return;
    }
    const desc = img.subarray(32);
    const magic = new DataView(desc.buffer, desc.byteOffset, 4).getUint32(0, true);
    if (magic !== 0xabcd5432) {
        ex.kind = 'other';
        step(`Installed: an app with no description record.`);
        return;
    }
    ex.version = cstr(desc.subarray(16, 48));
    ex.project = cstr(desc.subarray(48, 80));
    ex.date = cstr(desc.subarray(96, 112)) + ' ' + cstr(desc.subarray(80, 96));
    ex.idf = cstr(desc.subarray(112, 144));
    ex.kind = /bitbang|^hello$|settings_tour/i.test(ex.project) ? 'bitbang' : 'other';
    step(`Installed: ${ex.project} ${ex.version} (IDF ${ex.idf}, built ${ex.date}), in ${running.label}`);
}

function show(facts) {
    $('json').textContent = JSON.stringify(facts, null, 2);
    $('save').disabled = false;
    $('save').onclick = () => {
        const name = (facts.mac || 'board').replace(/:/g, '') + '-' + (facts.chip || 'chip') + '.json';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(facts, null, 2) + '\n'], { type: 'application/json' }));
        a.download = name;
        a.click();
    };
    step(`Done in ${(facts.spike.ms / 1000).toFixed(1)} s.`);
}

function cstr(bytes) {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}
function toHex(bytes) { return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''); }
function popcount(n) { let c = 0; while (n) { c += n & 1; n >>>= 1; } return c; }

// A native-USB chip can drop off the bus when it resets; the browser says so here.
if ('serial' in navigator) {
    const t0 = performance.now();
    for (const ev of ['connect', 'disconnect']) {
        navigator.serial.addEventListener(ev, (e) => {
            const i = e.target && e.target.getInfo ? e.target.getInfo() : {};
            log(`[usb ${ev} ${i.usbVendorId != null ? hex(i.usbVendorId, 4) : '?'}:`
                + `${i.usbProductId != null ? hex(i.usbProductId, 4) : '?'} at +${Math.round(performance.now() - t0)} ms]`);
        });
    }
}

$('savelog').onclick = () => {
    const text = $('found').textContent + '\n---\n' + $('log').textContent;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'detect-log-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
    a.click();
};
$('go').onclick = () => detect(false);
$('all').onclick = () => detect(true);
