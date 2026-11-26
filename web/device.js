// The real board, over Web Serial and esptool-js (web-installer.md, steps 2,
// 3 and 5, and *Detection*). Everything here reads; nothing writes to the
// board. The decoding began as the detection spike's, which read the fixtures
// (fixtures/README.md); the spike is retired, and this is the only copy.

import { ESPLoader, Transport } from './vendor/esptool-js-0.7.1/bundle.js';

const hex = (n, w = 8) => (n >>> 0).toString(16).padStart(w, '0');

// The chooser's filters, from the catalog's USB list. An entry with no pid
// stands for the whole vendor.
export function usbFilters(catalog) {
    return catalog.usb.map((u) => (u.pid === null
        ? { usbVendorId: parseInt(u.vid, 16) }
        : { usbVendorId: parseInt(u.vid, 16), usbProductId: parseInt(u.pid, 16) }));
}

export function portIds(port) {
    const info = port.getInfo();
    return {
        vid: info.usbVendorId != null ? hex(info.usbVendorId, 4) : null,
        pid: info.usbProductId != null ? hex(info.usbProductId, 4) : null,
    };
}

// A failure the page explains. code: 'stale_tty', 'no_rom', 'locked_download',
// 'dropped' (the board answered, then the connection failed mid-read).
export class DeviceError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.code = code;
        Object.assign(this, extra);
    }
}

// The first Chromium that resets VMIN/VTIME on open (45ccdf6e7a; earliest
// 156.0.8067.0, stable 156.0.8078.25). See *A port a serial monitor used*.
export const STALE_TTY_FIXED_IN = 156;

export function chromiumMajor() {
    const brands = navigator.userAgentData && navigator.userAgentData.brands;
    const b = brands && brands.find((x) => x.brand === 'Chromium');
    if (b) return parseInt(b.version, 10);
    const m = navigator.userAgent.match(/Chrom(?:e|ium)\/(\d+)/);
    return m ? parseInt(m[1], 10) : null;
}

function terminalFor(onLog) {
    return {
        clean() {},
        writeLine(s) { onLog(s); },
        write(s) { onLog(s); },
    };
}

// Open the port at 115200 and reach the ROM. Everything runs at 115200;
// the rate is never changed (*Baud rate*):
//
// - Over native USB the rate means nothing, so a change gains nothing.
// - On a bridge, Web Serial changes the rate by closing and reopening the
//   port, and on the ESP32-CAM's CH340 board that resets the chip whatever
//   the page does with RTS and DTR (heard Nov 26: the app's boot output
//   right after the reopen). esptool-js then reconnects and reloads the
//   stub at 115200 anyway -- more steps that can fail, for nothing. Opening
//   at 460800 from the start doesn't work either: the ESP32's ROM didn't
//   answer, Nov 25.
//
// The cost is a bridge install of about two minutes for the camera.
async function reachRom(port, { manual, debug, onLog }) {
    const transport = new Transport(port, true);
    const loader = new ESPLoader({ transport, baudrate: 115200, romBaudrate: 115200,
                                   terminal: terminalFor(onLog), debugLogging: debug });
    try {
        await loader.detectChip(manual ? 'no_reset' : 'default_reset', 2);
    } catch (e) {
        const lost = /device has been lost/.test(transport.traceLog || '');
        try { await transport.disconnect(); } catch { /* closed */ }
        if (lost) {
            const v = chromiumMajor();
            throw new DeviceError('stale_tty', String(e && e.message || e), {
                chromium: v,
                old_browser: /Linux/.test(navigator.userAgent) && v != null && v < STALE_TTY_FIXED_IN,
            });
        }
        throw new DeviceError('no_rom', String(e && e.message || e), { manual: !!manual });
    }
    transport.tracing = false;
    return { loader, transport };
}

// Reads the board into a facts record (*The facts record*), then resets it
// back into its own firmware and closes the port. onStep gets a line for the
// person as each fact is found; onLog gets esptool's own output.
export async function readBoard(port, { manual = false, debug = false,
                                        onStep = () => {}, onLog = () => {} } = {}) {
    const { vid, pid } = portIds(port);
    const t0 = performance.now();
    const facts = {
        facts_version: 1,
        usb: { vid, pid, kind: null, bridge: null },
        chip: null, description: null, revision: null, package: null,
        features: null, mac: null, crystal_mhz: null,
        flash: { jedec: null, mb: null, embedded: null, aliased: null },
        psram: { mb: null, embedded: null, known: false, mode: null },
        security: { secure_boot: null, flash_encryption: null, download_mode: null },
        existing: null,
        raw: {},
    };
    const { loader, transport } = await reachRom(port, { manual, debug, onLog });
    try {
        facts.connect = manual ? 'manual' : 'auto';
        const chip = loader.chip;
        facts.chip = chip.CHIP_NAME.toLowerCase().replace(/-/g, '');
        onStep(chip.CHIP_NAME);
        facts.security.download_mode = loader.secureDownloadMode ? 'secure' : 'normal';
        if (loader.secureDownloadMode) {
            throw new DeviceError('locked_download', 'secure download mode', { facts });
        }
        facts.description = await chip.getChipDescription(loader);
        const rv = facts.description.match(/revision v?(\d+)(?:\.(\d+))?/);
        facts.revision = rv ? `v${rv[1]}.${rv[2] ?? 0}` : null;
        facts.features = (await chip.getChipFeatures(loader)).map((s) => s.trim());
        facts.crystal_mhz = await chip.getCrystalFreq(loader);
        facts.mac = await chip.readMac(loader);

        if (facts.chip === 'esp32') await esp32Specifics(loader, facts);
        else if (facts.chip === 'esp32s3') await s3Specifics(loader, facts, onLog);

        if (vid === '303a' && pid === '1001') facts.usb.kind = 'usb-serial-jtag';
        else if (vid === '303a') facts.usb.kind = 'usb-otg';
        else if (vid) facts.usb.kind = 'uart-bridge';

        await loader.runStub();

        const id = await loader.readFlashId();
        facts.raw.flash_id = hex(id, 6);
        const mfr = id & 0xff, type = (id >> 8) & 0xff, cap = (id >> 16) & 0xff;
        facts.flash.jedec = hex(mfr, 2) + hex(type, 2) + hex(cap, 2);
        if (id !== 0xffffff && id !== 0) {
            if (cap >= 0x12 && cap <= 0x1a) facts.flash.mb = (1 << cap) / (1024 * 1024);
            if (facts.flash.mb) await aliasCheck(loader, facts);
            onStep(`${facts.flash.mb ?? '?'} MB flash`);
            if (facts.psram.mb) onStep(`${facts.psram.mb} MB PSRAM`);
            await existing(loader, facts);
        }
        facts.read_ms = Math.round(performance.now() - t0);
        await resetIntoFirmware(transport, onLog);
        return facts;
    } catch (e) {
        // The ROM answered, so the board is there: whatever stopped the read
        // is the connection, not the boot buttons.
        if (e instanceof DeviceError) throw e;
        throw new DeviceError('dropped', String(e && e.message || e));
    } finally {
        try { await transport.disconnect(); } catch { /* closed */ }
    }
}

// The whole flash, for *Save a backup first*. A read; resets the board back
// into its firmware afterwards. onProgress(done, total) in bytes.
export async function readWholeFlash(port, facts, { onProgress = () => {}, onLog = () => {} } = {}) {
    const { loader, transport } = await reachRom(port, { manual: facts.connect === 'manual', onLog });
    try {
        await loader.runStub();
        const total = facts.flash.mb * 1024 * 1024;
        const out = new Uint8Array(total);
        const CHUNK = 0x40000;
        for (let at = 0; at < total; at += CHUNK) {
            const part = await readFlash(loader, at, Math.min(CHUNK, total - at));
            out.set(part, at);
            onProgress(at + part.length, total);
        }
        await resetIntoFirmware(transport, onLog);
        return out;
    } finally {
        try { await transport.disconnect(); } catch { /* closed */ }
    }
}

// The install (web-installer.md, *What is written*): each part at its
// address, compressed, then a reset into the new program. `parts` is
// [{ name, address, data }]. esptool-js sets the bootloader header's flash
// size to the board's (and recomputes its digest), so one bootloader serves
// every flash size. onProgress(name, done, total) in bytes of that part.
export async function writeImages(port, facts, parts, { onProgress = () => {}, onLog = () => {} } = {}) {
    const { loader, transport } = await reachRom(port, { manual: facts.connect === 'manual', onLog });
    try {
        await loader.runStub();
        const mb = facts.flash.aliased ? facts.flash.mb / 2 : facts.flash.mb;
        await loader.writeFlash({
            fileArray: parts.map((p) => ({ data: p.data, address: p.address })),
            flashSize: `${mb}MB`, flashMode: 'keep', flashFreq: 'keep',
            eraseAll: false, compress: true,
            reportProgress: (i, done, total) => onProgress(parts[i].name, done, total),
        });
        await resetIntoFirmware(transport, onLog);
    } finally {
        try { await transport.disconnect(); } catch { /* closed */ }
    }
}

// A flash read, tried again when a reply is cut short. Over a USB-to-serial
// bridge at 115200 one occasionally is ("Serial data stream stopped",
// seen Nov 25 on the ESP32-CAM's CH340), and one bad packet isn't worth the
// whole read. Every read here is a read: trying again changes nothing.
async function readFlash(loader, addr, len) {
    for (let tries = 1; ; tries++) {
        try {
            return await loader.readFlash(addr, len);
        } catch (e) {
            if (tries >= 3) throw e;
            await new Promise((r) => setTimeout(r, 100));
            loader.transport.flushInput();
        }
    }
}

// Out of the boot ROM and back into the board's own program: EN pulled low
// with RTS while DTR leaves IO0 high, then released -- Python esptool's hard
// reset. Not esptool-js 0.7.1's loader.after('hard_reset'), which only sets
// RTS false, a line already false by then: the board stayed in the flasher
// stub, silent (seen Nov 25 on the S3-EYE).
async function resetIntoFirmware(transport, onLog) {
    try {
        await transport.setDTR(false);
        await transport.setRTS(true);
        await new Promise((r) => setTimeout(r, 200));
        await transport.setRTS(false);
    } catch (e) {
        onLog('reset: ' + e);
    }
}

async function esp32Specifics(loader, facts) {
    const BASE = 0x3ff5a000;
    const w = [];
    for (let i = 0; i < 7; i++) w.push(await loader.readReg(BASE + 4 * i));
    facts.raw.efuse_blk0 = w.map((v) => hex(v));
    const word3 = w[3];
    const pkg = ((word3 >> 9) & 0x07) + (((word3 >> 2) & 0x1) << 3);
    facts.package = { 0: 'D0WDQ6', 1: 'D0WD', 2: 'D2WD', 4: 'U4WDH', 5: 'PICO-D4/V3',
        6: 'PICO-V3-02', 7: 'D0WDR2-V3' }[pkg] || `pkg ${pkg}`;
    facts.flash.embedded = [2, 4, 5, 6].includes(pkg);
    facts.psram = (pkg === 6 || pkg === 7)
        ? { mb: 2, embedded: true, known: true, mode: 'quad' }
        : { mb: null, embedded: false, known: false, mode: null };
    facts.security.flash_encryption = popcount((w[0] >> 20) & 0x7f) % 2 === 1;
    const major = parseInt(String(facts.revision || 'v0').slice(1), 10) || 0;
    facts.security.secure_boot = !!(w[6] & (1 << 4)) || (major >= 3 && !!(w[6] & (1 << 5)));
}

async function s3Specifics(loader, facts, onLog) {
    const BLK1 = 0x60007000 + 0x44;
    const w = [];
    for (let i = 0; i < 6; i++) w.push(await loader.readReg(BLK1 + 4 * i));
    facts.raw.efuse_blk1 = w.map((v) => hex(v));
    const flashCap = (w[3] >> 27) & 0x07;
    const psramCap = ((w[4] >> 3) & 0x03) | (((w[5] >> 19) & 0x01) << 2);
    const psramVendor = (w[4] >> 7) & 0x03;
    facts.raw.flash_cap = flashCap;
    facts.raw.psram_cap = psramCap;
    facts.raw.psram_vendor = { 1: 'AP_3v3', 2: 'AP_1v8' }[psramVendor] || psramVendor;
    facts.package = { 0: 'QFN56' }[(w[3] >> 21) & 0x07] || `pkg ${(w[3] >> 21) & 0x07}`;
    facts.flash.embedded = flashCap !== 0;
    // No PSRAM in the package doesn't rule out an external chip, which the
    // eFuses can't see: then it's unknown, as on the ESP32. (The spike said
    // known: true here; none of the fixtures has the case.)
    const mb = { 0: null, 1: 8, 2: 2, 3: 16, 4: 4 }[psramCap];
    facts.psram = mb == null
        ? { mb: null, embedded: false, known: false, mode: null }
        : { mb, embedded: true, known: true, mode: mb >= 8 ? 'octal' : 'quad' };
    try {
        const sec = await loader.getSecurityInfo();
        facts.raw.security_flags = hex(sec.flags);
        facts.raw.flash_crypt_cnt = sec.flashCryptCnt;
        facts.security.secure_boot = !!sec.parsedFlags.SECURE_BOOT_EN;
        facts.security.flash_encryption = popcount(sec.flashCryptCnt) % 2 === 1;
    } catch (e) {
        onLog('security info: ' + e);
    }
}

async function aliasCheck(loader, facts) {
    const half = facts.flash.mb * 1024 * 1024 / 2;
    const a = await readFlash(loader, 0, 4096);
    const b = await readFlash(loader, half, 4096);
    const blank = a.every((x) => x === 0xff);
    facts.flash.aliased = !blank && a.every((x, i) => x === b[i]);
}

async function existing(loader, facts) {
    const blOffset = facts.chip === 'esp32' ? 0x1000 : 0x0;
    const bl = await readFlash(loader, blOffset, 16);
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
    const pt = await readFlash(loader, 0x8000, 0xc00);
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
        return;
    }
    ex.table = ex.partitions.map((p) => `${p.label}@${hex(p.offset, 0)}+${hex(p.size, 0)}`).join(',');
    const apps = ex.partitions.filter((p) => p.type === 0);
    const otas = apps.filter((p) => p.subtype >= 0x10 && p.subtype < 0x20).sort((a, b) => a.subtype - b.subtype);
    let running = apps.find((p) => p.subtype === 0x00) || otas[0] || apps[0];
    const otadata = ex.partitions.find((p) => p.type === 1 && p.subtype === 0x00);
    if (otadata && otas.length) {
        const od = await readFlash(loader, otadata.offset, 0x2000);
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
    const img = await readFlash(loader, running.offset, 256);
    if (img[0] !== 0xe9) { ex.kind = 'other'; return; }
    const desc = img.subarray(32);
    if (new DataView(desc.buffer, desc.byteOffset, 4).getUint32(0, true) !== 0xabcd5432) {
        ex.kind = 'other';
        return;
    }
    ex.version = cstr(desc.subarray(16, 48));
    ex.project = cstr(desc.subarray(48, 80));
    ex.date = cstr(desc.subarray(96, 112)) + ' ' + cstr(desc.subarray(80, 96));
    ex.idf = cstr(desc.subarray(112, 144));
    ex.kind = /bitbang|^hello$|settings_tour/i.test(ex.project) ? 'bitbang' : 'other';
}

function cstr(bytes) {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}
function toHex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''); }
function popcount(n) { let c = 0; while (n) { c += n & 1; n >>>= 1; } return c; }
