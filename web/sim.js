// Stand-ins: the write, which waits on published builds, and a device for a
// simulated board (a fixture, from the Developer panel), which has no port to
// talk to. The install has the shape the real one will have: it reports
// progress and resolves or throws. The device has provision.js's
// SerialDevice's methods, events and reason codes, so the page can't tell
// them apart.

import { ProvisionError } from './provision.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Effective write rates, image bytes per second with esptool's compression,
// by connection. Guesses until measured (*Open questions*, install speed).
const RATES = {
    'usb-serial-jtag': 110e3,
    'usb-otg': 110e3,
    bridge_fast: 40e3,       // 460800 baud
    bridge_slow: 14e3,       // 115200, a bridge that resets on a baud change
};

export function writeRate(facts) {
    const kind = facts.usb && facts.usb.kind;
    if (kind === 'usb-serial-jtag' || kind === 'usb-otg') return RATES[kind];
    // The CH340 programmer board resets on a baud change (*Baud rate*).
    return facts.usb && facts.usb.bridge === 'CH340' ? RATES.bridge_slow : RATES.bridge_fast;
}

export function estimateSeconds(bytes, facts) {
    return Math.max(5, Math.round(bytes / writeRate(facts)));
}

export class InstallError extends Error {}

// A simulated install: progress over `seconds`, sped up by `speed`. outcome:
// 'ok', 'fail' (always fails partway), 'fail_once' (fails the first time).
let failedOnce = false;
export async function simulateInstall({ regions, seconds, speed = 8, outcome = 'ok',
                                        onProgress = () => {}, signal } = {}) {
    const total = regions.reduce((s, r) => s + r.bytes, 0);
    const steps = 60;
    const failAt = outcome === 'fail' || (outcome === 'fail_once' && !failedOnce) ? 0.62 : 2;
    for (let i = 1; i <= steps; i++) {
        if (signal && signal.aborted) throw new InstallError('cancelled');
        await sleep((seconds * 1000) / speed / steps);
        if (i / steps >= failAt) {
            failedOnce = true;
            throw new InstallError('The board stopped answering partway through.');
        }
        let left = (total * i) / steps;
        const region = regions.find((r) => (left -= r.bytes) <= 0) || regions[regions.length - 1];
        onProgress((total * i) / steps, total, region.name);
    }
}


const NETWORKS = [
    { ssid: 'Home WiFi', rssi: -44, auth: 'wpa2' },
    { ssid: 'Home WiFi Guest', rssi: -51, auth: 'open' },
    { ssid: 'NETGEAR-7F', rssi: -67, auth: 'wpa2' },
    { ssid: 'DIRECT-roku-123', rssi: -72, auth: 'wpa2' },
    { ssid: 'xfinitywifi', rssi: -80, auth: 'open' },
    { ssid: 'Office-Corp', rssi: -83, auth: 'enterprise' },
];

function randomId(n) {
    const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => a[x & 63]).join('');
}

// The device after install, standing in for provision.js's SerialDevice with
// the same methods, events and reason codes. wifi: 'ok' or one of the
// firmware's reasons (auth, no_ap, security, no_ip, failed); server: 'ok' or
// 'blocked'. onLog gets the device's console lines.
export class SimDevice {
    // hasNetwork: kept one from before (an update), so it comes up registered.
    constructor({ chip = 'esp32s3', project, version, wifi = 'ok', server = 'ok', hasNetwork = false,
                  onLog = () => {} }) {
        Object.assign(this, { chip, project, version, wifi, server, hasNetwork, onLog });
        this.url = `https://bitba.ng/${randomId(22)}#${randomId(11)}`;
    }

    async close() {}

    async open() {
        for (const line of [
            `ESP-ROM:${this.chip}`,
            'rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)',
            'I (31) boot: ESP-IDF v5.5.5 2nd stage bootloader',
            'I (180) boot: Loaded app from partition at offset 0x20000',
            `I (412) app: ${this.project} ${this.version}`,
            'I (420) bitbang: self-check: psram 8 MB ok, free heap 8.1 MB, reset poweron',
            'I (430) bitbang: no Wi-Fi settings; waiting for provisioning on the console',
        ]) {
            await sleep(120);
            this.onLog(line);
        }
    }

    async hello() {
        await sleep(300);
        return { ev: 'hello', project: this.project, version: this.version, proto: 1,
                 ...(this.hasNetwork ? { state: 'registered', url: this.url } : { state: 'provisioning' }) };
    }

    async scan() {
        this.onLog('I (5012) bb_wifi: scanning');
        await sleep(1800);
        this.onLog(`I (6830) bb_wifi: scan: ${NETWORKS.length} networks`);
        return NETWORKS.map((n) => ({ ...n }));
    }

    // Credentials and profile down; events back through onEvent until the
    // device is registered (resolves with the URL) or a step fails (throws a
    // ProvisionError with the reason).
    async set({ profile, wifi }, onEvent = () => {}) {
        this.onLog(`I (9000) bb_settings: set ${Object.keys(profile).length} profile settings, wifi.ssid`);
        onEvent({ ev: 'wifi', state: 'joining', ssid: wifi.ssid });
        this.onLog(`I (9010) bb_wifi: joining "${wifi.ssid}"`);
        await sleep(2200);
        const net = NETWORKS.find((n) => n.ssid === wifi.ssid);
        let reason = this.wifi === 'ok' ? null : this.wifi;
        if (!reason && !net) reason = 'no_ap';
        if (reason) {
            this.onLog(`W (11200) bb_wifi: failed: ${reason}`);
            throw new ProvisionError('wifi', reason);
        }
        this.onLog('I (11210) bb_wifi: got ip 192.168.1.73');
        onEvent({ ev: 'wifi', state: 'joined', ip: '192.168.1.73' });
        onEvent({ ev: 'server', state: 'connecting' });
        this.onLog('I (11300) bitbang: connecting to bitba.ng');
        await sleep(1800);
        if (this.server !== 'ok') {
            this.onLog('W (21300) bitbang: bitba.ng unreachable: timeout');
            throw new ProvisionError('server', 'unreachable');
        }
        this.onLog(`I (13110) bitbang: registered: ${this.url}`);
        onEvent({ ev: 'server', state: 'registered', url: this.url });
        return this.url;
    }
}
