// Tests for web/match.js against web/catalog.json and the fixtures
// (bitbang-docs web-installer.md, *Validation*). Run by ./check.sh after the
// catalog build. Runs under gjs (`gjs -m tests/run.js`) or Node
// (`node tests/run.js`); the only difference is how a file is read.

import * as M from '../web/match.js';

// The repository root, as a file:// URI ending in a slash (gjs has no URL).
const root = import.meta.url.replace(/tests\/run\.js$/, '');

const io = await (async () => {
    if (typeof process !== 'undefined' && process.versions && process.versions.node) {
        const fs = await import('node:fs');
        return {
            read: (rel) => fs.readFileSync(new URL(root + rel), 'utf8'),
            list: (rel) => fs.readdirSync(new URL(root + rel)),
            exit: (code) => process.exit(code),
        };
    }
    const GLib = (await import('gi://GLib')).default;
    const Gio = (await import('gi://Gio')).default;
    const System = (await import('system')).default;
    const path = (rel) => GLib.filename_from_uri(root + rel)[0];
    return {
        read: (rel) => new TextDecoder().decode(GLib.file_get_contents(path(rel))[1]),
        list: (rel) => {
            const names = [];
            const e = Gio.File.new_for_path(path(rel)).enumerate_children('standard::name', 0, null);
            for (let i = e.next_file(null); i; i = e.next_file(null)) names.push(i.get_name());
            return names;
        },
        exit: (code) => System.exit(code),
    };
})();

const json = (rel) => JSON.parse(io.read(rel));
const clone = (x) => JSON.parse(JSON.stringify(x));

let failed = 0;
let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (e) {
        failed++;
        print(`FAIL ${name}\n  ${String(e.message).replace(/\n/g, '\n  ')}`);
    }
}
// gjs's own print writes plain lines to stdout; its console.log goes to
// stderr behind a prefix. Node has no print.
function print(s) { (typeof globalThis.print === 'function' ? globalThis.print : console.log)(s); }

// Key order doesn't matter; array order does.
function canon(x) {
    if (Array.isArray(x)) return x.map(canon);
    if (x && typeof x === 'object') {
        return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])]));
    }
    return x;
}
function eq(got, want, what = '') {
    const g = JSON.stringify(canon(got), null, 1);
    const w = JSON.stringify(canon(want), null, 1);
    if (g !== w) throw new Error(`${what}\nwant ${w}\ngot  ${g}`);
}

const catalog = json('web/catalog.json');
const expect = json('fixtures/expect.json');

// --- The fixtures: what each real board would be shown. ---

const fixtures = io.list('fixtures/').filter((n) => n.endsWith('.json') && n !== 'expect.json').sort();

test('every fixture has an expected result, and every expected result a fixture', () => {
    eq(fixtures, Object.keys(expect).sort());
});

for (const name of fixtures) {
    test(`fixture ${name}`, () => {
        eq(M.plan(catalog, json(`fixtures/${name}`)), expect[name], name);
    });
}

// --- The catalog: every active board, as its own match describes it, is
// offered something, and has a default. ---

for (const b of catalog.boards.filter((x) => x.status === 'active')) {
    test(`board ${b.id} is offered a program`, () => {
        const smallest = Math.min(...Object.values(catalog.tables).map((t) => t.flash_mb));
        const facts = {
            chip: b.match.chip,
            flash: { mb: b.match.flash_mb ?? smallest },
            psram: { mb: b.match.psram_mb ?? null, known: b.match.psram_mb !== undefined, mode: null },
        };
        const offered = M.programs(catalog, b, facts);
        if (!offered.length) throw new Error('no program');
        if (!M.defaultProgram(b, offered)) throw new Error('no default');
        if (!M.candidates(catalog, facts).some((c) => c.id === b.id)) {
            throw new Error('not a candidate for facts made from its own match');
        }
    });
}

// The generic board too, for every chip with a build: whatever isn't listed
// still gets something to run, so no pick ever leads to an empty list.
for (const chip of M.supportedChips(catalog)) {
    test(`generic ${chip} is offered a program`, () => {
        const facts = { chip, flash: { mb: 4 }, psram: { mb: null, known: false, mode: null } };
        const g = M.generic(catalog, chip);
        if (!M.programs(catalog, g, facts).length) throw new Error('no program');
    });
}

// --- The rules, one at a time, on records changed from a real one. ---

const eye = json('fixtures/esp32s3-eye.json');
const cam = json('fixtures/esp32-cam-ai-thinker-mb.json');
const ids = (list) => list.map((x) => x.id);

test('no PSRAM, known: refused, not offered an empty list', () => {
    const f = clone(eye);
    f.psram = { mb: 0, known: true, mode: null };
    eq(M.blocker(catalog, f), { code: 'no_psram' });
    eq(M.plan(catalog, f).candidates, []);
});

test('quad PSRAM on an S3: refused, since every S3 image is octal', () => {
    const f = clone(eye);
    f.psram.mode = 'quad';
    eq(M.blocker(catalog, f), { code: 'no_build', chip: 'ESP32-S3', psram_mode: 'quad' });
});

test('secure boot or flash encryption: locked', () => {
    const f = clone(eye);
    f.security.secure_boot = true;
    eq(M.blocker(catalog, f), { code: 'locked' });
    const g = clone(eye);
    g.security.flash_encryption = true;
    eq(M.plan(catalog, g).block, { code: 'locked' });
    eq(M.plan(catalog, g).candidates, []);
});

test('flash that does not answer', () => {
    for (const jedec of ['000000', 'ffffff']) {
        const f = clone(eye);
        f.flash.jedec = jedec;
        eq(M.blocker(catalog, f), { code: 'flash_dead' });
    }
});

test('a family with no build', () => {
    const f = clone(eye);
    f.chip = 'esp32c3';
    eq(M.blocker(catalog, f), { code: 'chip_unsupported', chip: 'ESP32-C3',
                                supported: ['ESP32', 'ESP32-S3'] });
    eq(M.candidates(catalog, f), []);
});

test('flash smaller than any table', () => {
    const f = clone(cam);
    f.flash.mb = 2;
    eq(M.blocker(catalog, f), { code: 'flash_small', mb: 2 });
});

test('16 MB gets ota_8mb; aliased flash counts as half', () => {
    const f = clone(eye);
    f.flash.mb = 16;
    eq(M.table(catalog, f), 'ota_8mb');
    eq(ids(M.candidates(catalog, f)), ['esp32s3-cam', 'esp32s3-devkitc-1', 'generic-esp32s3']);
    f.flash.aliased = true;          // reports 16, is 8
    eq(M.flashMb(f), 8);
    eq(ids(M.candidates(catalog, f)), ['esp32s3-cam', 'esp32s3-devkitc-1', 'esp32s3-eye',
                                       'xiao-esp32s3-sense', 'generic-esp32s3']);
    const g = clone(cam);
    g.flash.mb = 8;
    g.flash.aliased = true;          // reports 8, is 4
    eq(M.table(catalog, g), 'ota_4mb');
});

test('null facts agree', () => {
    const f = { chip: 'esp32s3', flash: { mb: null }, psram: { mb: null, known: false } };
    eq(ids(M.candidates(catalog, f)), ['esp32s3-cam', 'esp32s3-devkitc-1', 'esp32s3-eye',
                                       'xiao-esp32s3-sense', 'generic-esp32s3']);
    eq(M.table(catalog, f), null);
    eq(M.blocker(catalog, f), null);
    eq(M.candidates(catalog, { chip: null }), []);
});

test('a question answered no removes what it says', () => {
    const xiao = catalog.boards.find((b) => b.id === 'xiao-esp32s3-sense');
    eq(ids(M.programs(catalog, xiao, eye, { camera_attached: false })), ['waveforms', 'hello']);
    eq(ids(M.programs(catalog, xiao, eye, { camera_attached: true })), ['camera', 'waveforms', 'hello']);
    eq(ids(M.programs(catalog, xiao, eye, {})), ['camera', 'waveforms', 'hello']);
    const p = M.plan(catalog, eye, { camera_attached: false });
    eq(p.candidates.find((c) => c.board === 'xiao-esp32s3-sense'),
       { board: 'xiao-esp32s3-sense', programs: ['waveforms', 'hello'], default: 'waveforms', preselect: 'waveforms' });
});

test('psram the facts know is absent overrides the board', () => {
    const f = clone(eye);
    f.psram = { mb: 0, embedded: false, known: true, mode: null };
    const board = catalog.boards.find((b) => b.id === 'esp32s3-cam');
    eq(ids(M.programs(catalog, board, f)), []);       // every program needs psram
    // ... and unknown psram leaves the board's word standing (the ESP32-CAM).
    const ai = catalog.boards.find((b) => b.id === 'esp32-cam-ai-thinker');
    eq(ids(M.programs(catalog, ai, cam)), ['camera', 'waveforms', 'hello']);
});

test('a build for another psram mode is not offered', () => {
    const f = clone(eye);
    f.psram.mode = 'quad';
    const board = catalog.boards.find((b) => b.id === 'esp32s3-cam');
    eq(ids(M.programs(catalog, board, f)), []);
    f.psram.mode = null;
    eq(ids(M.programs(catalog, board, f)), ['camera', 'waveforms', 'hello']);
});

test('min_revision', () => {
    const c = clone(catalog);
    c.programs.find((p) => p.id === 'camera').builds['esp32-cam-ai-thinker'].min_revision = 'v3.0';
    const ai = c.boards.find((b) => b.id === 'esp32-cam-ai-thinker');
    eq(ids(M.programs(c, ai, cam)), ['camera', 'waveforms', 'hello']);  // v3.0
    const old = clone(cam);
    old.description = 'ESP32-D0WD-V3 (revision v1.0)';
    eq(ids(M.programs(c, ai, old)), ['waveforms', 'hello']);  // they have no minimum
    old.description = null;
    old.revision = null;                                  // unknown agrees
    eq(ids(M.programs(c, ai, old)), ['camera', 'waveforms', 'hello']);
});

// A catalog whose hello is built for the S3-EYE alone, and for the ESP32 as
// a chip: per board on one family, per chip on the other.
function perBoard() {
    const c = clone(catalog);
    const hello = c.programs.find((p) => p.id === 'hello');
    hello.builds = { 'esp32s3-eye': { ...hello.builds.esp32s3, version: 'eye' },
                     esp32: hello.builds.esp32 };
    return c;
}

test("a board's own build goes on that board, and only that board", () => {
    const c = perBoard();
    const hello = c.programs.find((p) => p.id === 'hello');
    const board = (id) => c.boards.find((b) => b.id === id);
    eq(M.buildFor(hello, board('esp32s3-eye'), eye).version, 'eye');
    eq(M.buildFor(hello, board('esp32s3-cam'), eye), null);
    eq(M.buildFor(hello, M.generic(c, 'esp32s3'), eye), null);
    eq(ids(M.programs(c, board('esp32s3-cam'), eye)), ['camera', 'waveforms']);
    // The chip's build still serves every board of the other family.
    eq(M.buildFor(hello, board('esp32-cam-ai-thinker'), cam), hello.builds.esp32);
});

test("a board's own build wins over its chip's", () => {
    const c = perBoard();
    const hello = c.programs.find((p) => p.id === 'hello');
    hello.builds.esp32s3 = { ...hello.builds['esp32s3-eye'], version: 'chip' };
    const board = (id) => c.boards.find((b) => b.id === id);
    eq(M.buildFor(hello, board('esp32s3-eye'), eye).version, 'eye');
    eq(M.buildFor(hello, board('esp32s3-cam'), eye).version, 'chip');
});

test("a build is never offered on another chip, whatever its key", () => {
    const c = perBoard();
    const hello = c.programs.find((p) => p.id === 'hello');
    const f = clone(eye);
    f.chip = 'esp32';
    eq(M.buildFor(hello, c.boards.find((b) => b.id === 'esp32s3-eye'), f), null);
});

test("a chip with only boards' builds is still supported", () => {
    const c = perBoard();
    for (const p of c.programs) {
        if (p.id !== 'hello') delete p.builds.esp32s3;
    }
    eq(M.supportedChips(c), ['esp32', 'esp32s3']);
    eq(M.blocker(c, eye), null);
});

test('revision: description first, then v<major>.<minor>', () => {
    eq(M.revision(eye), [0, 1]);                           // revision is 0 in this fixture
    eq(M.revision(cam), [3, 0]);
    eq(M.revision({ revision: 'v0.2' }), [0, 2]);
    eq(M.revision({ revision: 2 }), null);
});

test('rank orders; recommended wins when offered', () => {
    const c = clone(catalog);
    const xiao = c.boards.find((b) => b.id === 'xiao-esp32s3-sense');
    xiao.recommended = 'hello';
    eq(M.defaultProgram(xiao, M.programs(c, xiao, eye)).id, 'hello');
    xiao.recommended = 'camera';
    eq(M.defaultProgram(xiao, M.programs(c, xiao, eye, { camera_attached: false })).id, 'waveforms');
});

test('retired programs are not offered; Update follows replaced_by to its end', () => {
    const c = clone(catalog);
    const camera = c.programs.find((p) => p.id === 'camera');
    camera.status = 'retired';
    camera.replaced_by = 'camera2';
    const camera2 = { ...clone(camera), id: 'camera2', projects: ['camera2'], status: 'retired', replaced_by: 'camera3' };
    const camera3 = { ...clone(camera), id: 'camera3', projects: ['camera3'], status: 'active', replaced_by: null };
    c.programs.push(camera2, camera3);
    eq(M.installed(c, eye), { project: 'bitbang_camera', program: 'camera', successor: 'camera3' });
    const p = M.plan(c, eye);
    const eyeBoard = p.candidates.find((x) => x.board === 'esp32s3-eye');
    eq(eyeBoard.programs, ['camera3', 'waveforms', 'hello']);
    eq(eyeBoard.preselect, 'camera3');
});

test('an update preselects the installed program over the default', () => {
    const f = clone(eye);
    f.existing.project = 'hello';
    const c = M.plan(catalog, f).candidates.find((x) => x.board === 'esp32s3-eye');
    eq([c.default, c.preselect], ['camera', 'hello']);
});

test('installed: only bitbang kinds, and unknown projects', () => {
    eq(M.installed(catalog, cam), null);                   // kind other
    const f = clone(eye);
    f.existing.project = 'settings_tour';
    eq(M.installed(catalog, f), { project: 'settings_tour', program: null, successor: null });
    eq(M.installed(catalog, { existing: null }), null);
});

test('installed: a project the catalog lists is bitBang, whatever the read guessed', () => {
    // The examples lost their bitbang_ prefix (Nov 29): a board running
    // waveforms read as kind other, and got no Update choice.
    const f = clone(eye);
    Object.assign(f.existing, { kind: 'other', project: 'waveforms' });
    eq(M.isBitbang(catalog, f.existing), true);
    eq(M.installed(catalog, f), { project: 'waveforms', program: 'waveforms', successor: 'waveforms' });
    f.existing.project = 'somebody_elses';
    eq(M.isBitbang(catalog, f.existing), false);
    eq(M.installed(catalog, f), null);
});

test('installed table must agree in every partition', () => {
    const f = clone(eye);
    f.existing.partitions[2].size -= 0x1000;
    eq(M.installedTable(catalog, f), null);
    eq(M.installedTable(catalog, cam), null);
});

print(`${passed} passed, ${failed} failed`);
io.exit(failed ? 1 : 0);
