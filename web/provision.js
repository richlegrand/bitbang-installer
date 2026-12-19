// The device's side of setup, over the serial port: web-installer.md,
// *Provisioning protocol*, as the firmware implements it (bitbang-esp32
// components/bitbang/src/bb_serial.c). The page writes "bb>" lines and reads
// "bb<" lines; every other line is the device's log, handed to onLog.
//
// The firmware's reason codes are the vocabulary here, and sim.js speaks the
// same ones, so the page has one table of messages:
//
//   wifi:   auth, no_ap, security, no_ip, failed
//   server: unreachable (joined, but bitba.ng can't be reached from there)
//   device: not_provisioning, bad_ssid, bad_password, busy, no_memory,
//           bad_json, no_cmd, unknown_cmd, no_answer

export class ProvisionError extends Error {
    constructor(stage, reason, text) {
        super(`${stage}: ${text || reason}`);
        this.stage = stage;       // 'wifi', 'server' or 'device'
        this.reason = reason;
        this.text = text || null;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSI = /\x1b\[[0-9;]*m/g;

// How long each stage may take. A try runs up to 30 s on the device (a
// network not found takes all of it) before it reports, and registering
// follows a joined network by a few seconds.
const HELLO_MS = 15000;
const SCAN_MS = 15000;
const JOIN_MS = 45000;
const REGISTER_MS = 60000;

export class SerialDevice {
    constructor(port, { onLog = () => {} } = {}) {
        this.port = port;
        this.onLog = onLog;
        this.waiters = [];        // { match, resolve, reject, timer }
        this.reading = null;
        this.failure = null;      // a ProvisionError the boot log showed
    }

    // Opens the port at the console's rate, with both control lines released:
    // held, either one resets the chip or keeps it in its boot ROM. The port
    // opens with both set, and Chrome applies one line at a time, so which
    // to release first depends on how the board turns them into EN and IO0:
    //
    // - Espressif's own USB (vendor 0x303a, the S3s): RTS first. Releasing
    //   DTR first rebooted the S3-EYE on every open (Nov 25).
    // - A USB-serial chip (CH340, CP210x, FTDI), with the usual two-transistor
    //   circuit: RTS on and DTR off holds EN low, DTR on and RTS off holds
    //   IO0 low. Opening the port can pulse EN, and releasing RTS first then
    //   leaves IO0 low as the chip comes out of reset: it boots into the ROM
    //   and waits for a download (Dec 14, an ESP32 on a CH340, after an
    //   install). DTR first: any reset that happens boots the firmware.
    async open() {
        await this.port.open({ baudRate: 115200 });
        const nativeUsb = this.port.getInfo().usbVendorId === 0x303a;
        if (nativeUsb) {
            await this.port.setSignals({ requestToSend: false });
            await this.port.setSignals({ dataTerminalReady: false });
        } else {
            await this.port.setSignals({ dataTerminalReady: false });
            await this.port.setSignals({ requestToSend: false });
        }
        this.reading = this.readLoop();
    }

    async close() {
        this.closing = true;
        try { await this.reader?.cancel(); } catch { /* closed */ }
        await this.reading?.catch(() => {});
        try { await this.port.close(); } catch { /* closed */ }
        for (const w of this.waiters.splice(0)) {
            clearTimeout(w.timer);
            w.reject(new ProvisionError('device', 'closed'));
        }
    }

    async readLoop() {
        const decoder = new TextDecoder();
        let buf = '';
        this.reader = this.port.readable.getReader();
        try {
            for (;;) {
                const { value, done } = await this.reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buf.search(/[\r\n]/)) >= 0) {
                    const line = buf.slice(0, nl).replace(ANSI, '');
                    buf = buf.slice(nl + 1);
                    if (line) this.line(line);
                }
            }
        } catch (e) {
            if (!this.closing) this.onLog(`-- serial port: ${e.message}`);
        } finally {
            this.reader.releaseLock();
        }
    }

    line(text) {
        this.onLog(text);
        // ESP-IDF's startup says this, then restarts, when the board has no
        // PSRAM for an image that needs it: the firmware will never answer,
        // so say why now rather than after the setup's timeouts.
        if (/Failed to init external RAM/.test(text)) {
            this.fail(new ProvisionError('device', 'no_psram'));
            return;
        }
        const at = text.indexOf('bb< ');
        if (at < 0) return;
        let ev;
        try { ev = JSON.parse(text.slice(at + 4)); } catch { return; }
        const w = this.waiters.find((x) => x.match(ev));
        if (w) {
            this.waiters.splice(this.waiters.indexOf(w), 1);
            clearTimeout(w.timer);
            w.resolve(ev);
        }
    }

    // Fails every waiting call, and every later one, with `err`.
    fail(err) {
        if (this.failure) return;
        this.failure = err;
        for (const w of this.waiters.splice(0)) {
            clearTimeout(w.timer);
            w.reject(err);
        }
    }

    // The next event `match` accepts, or a ProvisionError after `ms`.
    next(match, ms, stage = 'device') {
        if (this.failure) return Promise.reject(this.failure);
        return new Promise((resolve, reject) => {
            const w = { match, resolve, reject };
            w.timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(w), 1);
                reject(new ProvisionError(stage, 'no_answer'));
            }, ms);
            this.waiters.push(w);
        });
    }

    // One command line. In 64-byte pieces: on a board whose serial chip is a
    // UART with no driver behind it, the firmware polls a 128-byte FIFO.
    async send(obj) {
        const bytes = new TextEncoder().encode(`bb> ${JSON.stringify(obj)}\n`);
        const writer = this.port.writable.getWriter();
        try {
            for (let i = 0; i < bytes.length; i += 64) {
                await writer.write(bytes.subarray(i, i + 64));
                if (i + 64 < bytes.length) await sleep(10);
            }
        } finally {
            writer.releaseLock();
        }
    }

    // Asks until the firmware answers: it may still be booting. Resolves with
    // the hello event, whose `state` is provisioning, connecting or registered.
    async hello() {
        const until = Date.now() + HELLO_MS;
        for (;;) {
            const answer = this.next((e) => e.ev === 'hello' || e.ev === 'error', 1500);
            await this.send({ cmd: 'hello' });
            try {
                const ev = await answer;
                if (ev.ev === 'error') throw new ProvisionError('device', ev.reason);
                return ev;
            } catch (e) {
                if (!(e instanceof ProvisionError) || e.reason !== 'no_answer' || Date.now() > until) throw e;
            }
        }
    }

    async scan() {
        const answer = this.next((e) => e.ev === 'scan' || e.ev === 'error', SCAN_MS);
        await this.send({ cmd: 'scan' });
        const ev = await answer;
        if (ev.ev === 'error') throw new ProvisionError('device', ev.reason);
        return ev.nets;
    }

    // Credentials and profile down; onEvent sees each event as it comes. Resolves
    // with the URL once the device has registered; throws a ProvisionError for
    // the stage that failed.
    async set({ profile, wifi }, onEvent = () => {}) {
        const isFailure = (e) => e.ev === 'error' || e.state === 'failed';
        const fail = (e) => (e.ev === 'error'
            ? new ProvisionError('device', e.reason)
            : new ProvisionError(e.ev, e.reason, e.text));

        const started = this.next((e) => (e.ev === 'wifi' && e.state === 'joining') || e.ev === 'error', 5000);
        await this.send({ cmd: 'set', profile, wifi });
        let ev = await started;
        if (isFailure(ev)) throw fail(ev);
        onEvent(ev);

        ev = await this.next((e) => (e.ev === 'wifi' && e.state !== 'joining') || e.ev === 'server' || e.ev === 'error',
                             JOIN_MS, 'wifi');
        if (isFailure(ev)) throw fail(ev);
        onEvent(ev);

        ev = await this.next((e) => e.ev === 'server' || e.ev === 'error', REGISTER_MS, 'server');
        if (isFailure(ev)) throw fail(ev);
        onEvent(ev);
        return ev.url;
    }
}
