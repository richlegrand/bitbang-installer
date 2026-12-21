// The installer's flow (bitbang-docs web-installer.md, *The flow*): one
// screen per step, each a function that renders into #main and moves on with
// go(). What to offer comes from ./match.js and the catalog; reading the
// board is ./device.js; the write and the device's side of Wi-Fi setup are
// ./sim.js until there are builds and firmware for them.

import * as M from './match.js';
import { readBoard, readWholeFlash, writeImages, usbFilters, portIds, DeviceError, STALE_TTY_FIXED_IN } from './device.js';
import { simulateInstall, estimateSeconds, writeRate, SimDevice } from './sim.js';
import { SerialDevice, ProvisionError } from './provision.js';
import qrcode from './vendor/qrcode-generator-2.0.4/qrcode.mjs';

// The page is this directory: deployed as it is under /setup/ on bitba.ng,
// served from the repository root locally (serve.sh). Firmware is at
// /firmware/ in both (the catalog's URLs).
const CATALOG_URL = './catalog.json';
const FIXTURES_URL = '../fixtures/';

// --- State -----------------------------------------------------------------

const S = {
    catalog: null,
    simulated: false,     // the board itself is a fixture, not a port
    port: null,
    manual: false,        // the person put the board in download mode by hand
    facts: null,
    plan: null,
    board: null,          // the chosen board (catalog entry, or generic)
    answers: {},
    action: 'fresh',      // 'update' keeps NVS; 'fresh' erases it
    actionPicked: false,  // the person chose it, rather than taking the default
    backup: false,
    program: null,
    local: null,          // a .bin from this computer instead of a program (readLocal)
    localPicked: false,   // the program step's "a file from this computer" is chosen
    installFailures: 0,
    device: null,
    ssid: null,
    written: false,       // the install has begun: what was read no longer holds
    busy: false,          // writing or backing up: the step bar is still meanwhile
};

const STEPS = [
    ['connect', 'Connect'], ['board', 'Board'], ['existing', "What's on it"],
    ['program', 'Program'], ['install', 'Install'], ['wifi', 'Wi-Fi'], ['done', 'Link'],
];

// --- Small DOM helpers -----------------------------------------------------

const $ = (id) => document.getElementById(id);

// h('p.note', {onclick}, 'text', child, ...): element with classes, props
// and children. Strings become text, never HTML.
function h(tag, props, ...kids) {
    const [name, ...classes] = tag.split('.');
    const el = document.createElement(name || 'div');
    if (classes.length) el.className = classes.join(' ');
    if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
        kids.unshift(props);
        props = null;
    }
    for (const [k, v] of Object.entries(props || {})) {
        if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'html') el.innerHTML = v;            // only for the QR's SVG
        else if (v === true) el.setAttribute(k, '');
        else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
        if (kid == null || kid === false) continue;
        el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
}

function log(line) {
    const pre = $('log');
    pre.textContent += line.endsWith('\n') ? line : line + '\n';
    pre.scrollTop = pre.scrollHeight;
}

function download(name, blob) {
    const a = h('a', { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    a.remove();
}

// --- Screens and navigation ------------------------------------------------

// Every screen moved to, with its arguments and the step it showed, for Back
// and for the step bar.
const history = [];

// Screens that only show progress: never a place to go back to.
const TRANSIENT = new Set();

function show(stepId, ...content) {
    const main = $('main');
    main.replaceChildren(...content.flat().filter(Boolean));
    const cur = history[history.length - 1];
    if (cur) cur.step = stepId;
    renderSteps(stepId);
    window.scrollTo(0, 0);
    devUpdate();
}

// The step bar. A finished step is a link back to where we were in it, with
// the choices made there kept. Connect starts over, from any step. Once the
// install has begun, what was read about the board no longer holds, so a step
// before it reads the board again first (rereadTo).
function renderSteps(stepId) {
    const at = STEPS.findIndex(([id]) => id === stepId);
    const installAt = STEPS.findIndex(([id]) => id === 'install');
    $('steps').replaceChildren(...STEPS.map(([id, label], i) => {
        const cls = i === at ? '.now' : i < at ? '.done' : '';
        const open = i < at && (id === 'connect' || (S.written && i < installAt) || stepTarget(id) >= 0);
        if (!open || S.busy) return h(`li${cls}`, label);
        return h(`li${cls}`, h('button.steplink', { type: 'button', onclick: () => jumpTo(id) }, label));
    }));
}

function stepTarget(stepId) {
    for (let i = history.length - 2; i >= 0; i--) {
        if (history[i].step === stepId && !TRANSIENT.has(history[i].screen)) return i;
    }
    return -1;
}

function jumpTo(stepId) {
    if (stepId === 'connect') { restart(); return; }
    const installAt = STEPS.findIndex(([id]) => id === 'install');
    if (S.written && STEPS.findIndex(([id]) => id === stepId) < installAt) { rereadTo(stepId); return; }
    const i = stepTarget(stepId);
    if (i < 0) return;
    history.length = i + 1;
    history[i].screen(...history[i].args);
}

// Back to a step before the install, after it: the same port, read again,
// then that step -- with the same board, if it is still a candidate, for any
// step after the board pick.
async function rereadTo(stepId) {
    const resume = { step: stepId, board: S.board && S.board.id, answers: S.answers };
    await closeDevice();
    Object.assign(S, { plan: null, board: null, answers: {}, action: 'fresh', actionPicked: false,
                       backup: false, program: null, local: null, localPicked: false,
                       installFailures: 0, written: false });
    history.length = 0;
    go(reading, resume);
}

// Moves to a screen, remembering where we were for Back.
function go(screen, ...args) {
    history.push({ screen, args, step: null });
    screen(...args);
}
function back() {
    history.pop();
    while (history.length && TRANSIENT.has(history[history.length - 1].screen)) history.pop();
    const prev = history[history.length - 1];
    if (prev) prev.screen(...prev.args);
    else start();
}
const backLink = () => h('div.back', h('button.link', { type: 'button', onclick: back }, 'Back'));

function restart() {
    closeDevice();
    Object.assign(S, { simulated: false, port: null, manual: false, facts: null, plan: null,
                       board: null, answers: {}, action: 'fresh', backup: false, program: null,
                       local: null, localPicked: false,
                       installFailures: 0, device: null, ssid: null, written: false,
                       actionPicked: false, busy: false });
    history.length = 0;
    go(start);
}

// --- What the board is, in words -------------------------------------------

function summary(facts) {
    const parts = [M.chipName(S.catalog, facts.chip)];
    const mb = M.flashMb(facts);
    if (mb) parts.push(`${mb} MB flash`);
    if (facts.psram && facts.psram.known && facts.psram.mb) parts.push(`${facts.psram.mb} MB PSRAM`);
    return parts.join(', ');
}

const programById = (id) => S.catalog.programs.find((p) => p.id === id);
const candidate = () => S.plan.candidates.find((c) => c.board === S.board.id);

function boardsInPlan() {
    const all = [...S.catalog.boards];
    return S.plan.candidates.map((c) => all.find((b) => b.id === c.board)
        || M.generic(S.catalog, S.facts.chip));
}

// --- Step 0 and 1: browser, and choosing the port --------------------------

const REPO = 'https://github.com/richlegrand/bitbang-esp32';
const QUICKSTART = `${REPO}#quick-start`;
const extLink = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);

// The browser, by name, for the page that says this one can't do it. A guess
// from the user agent; only ever shown, never acted on.
function browserName() {
    const ua = navigator.userAgent;
    const mobile = /Android|iPhone|iPad|Mobile/.test(ua);
    const name = /Firefox\//.test(ua) ? 'Firefox'
        : /Edg\//.test(ua) ? 'Edge'
        : /OPR\//.test(ua) ? 'Opera'
        : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
        : /Chrome\//.test(ua) ? 'Chrome'
        : /Safari\//.test(ua) ? 'Safari'
        : null;
    if (mobile) return name ? `${name} on a phone or tablet` : 'a phone or tablet browser';
    return name || 'a browser';
}

// Which boards work, on the first screen, since links come straight here.
// From the catalog, so it grows with it: the families some program has a
// build for, and the boards that have been installed on for real.
function whichBoards() {
    const cat = S.catalog;
    const built = new Set(cat.programs.filter((p) => p.status === 'active')
        .flatMap((p) => Object.values(p.builds).map((b) => b.chip)));
    // Newest family first: the S3 is the one to buy.
    const chips = Object.keys(cat.chips).filter((c) => built.has(c)).reverse()
        .map((c) => cat.chips[c].name);
    const boards = cat.boards.filter((b) => b.status === 'active' && b.tested)
        .sort((a, b) => a.name.localeCompare(b.name));
    // A shopping search, not a store: Google picks the visitor's country and
    // stores, and nobody here earns anything from it.
    const find = (b) => b.search && extLink('https://www.google.com/search?tbm=shop&q='
        + encodeURIComponent(b.search), 'find one');
    return h('section.boards',
        h('h2', 'Which boards work?'),
        h('p', 'These have been tested:'),
        h('ul', boards.map((b) => h('li', b.name, b.search ? [' (', find(b), ')'] : null))),
        h('p.small.muted', 'The "find one" links search Google Shopping. No affiliate links.'),
        h('p', 'But just about any board with an ', chips.join(' or an '), ' and PSRAM should run the '
            + 'bitBang examples. Give yours a try!'),
        h('p.small.muted', 'Support for more processors is coming. If your board works (or doesn\'t), or '
            + 'you would like your processor supported, please ',
          extLink('https://github.com/richlegrand/bitbang-esp32/issues', 'submit an issue'), '.'));
}

// How this works, and what it keeps (nothing): the footnote to the lead's
// asterisk, under everything else on the first screen.
function footnote() {
    return h('p.small.muted',
        '* This installer uses Espressif\'s ', extLink('https://github.com/espressif/esptool-js', 'esptool-js'),
        ', which lets a browser program and talk to an ESP32 over USB (requires Chrome or Edge). It\'s '
        + 'quicker and simpler than ', extLink(QUICKSTART, 'building and uploading with ESP-IDF'),
        '. Whatever information is provided to this utility stays local and private. The complete source '
        + 'to this utility is ', extLink('https://github.com/richlegrand/bitbang-installer', 'here'), '.');
}

// Where to go from here, at the very bottom of the first screen.
function learnMore() {
    return h('p.small',
        'Learn more about ', extLink('https://github.com/richlegrand/bitbang', 'bitBang'),
        ', or about ', extLink(REPO, 'bitBang on the ESP32'), '.');
}

function start() {
    if (!('serial' in navigator)) {
        show('connect',
            h('h1', 'This browser can\'t reach USB boards'),
            h('p.lead', `You're using ${browserName()}. Installing needs Web Serial, which only Chrome and Edge `
                + 'have, on a computer.'),
            h('p', 'To give bitBang a try, open this page in Chrome or Edge on a Windows, Mac, Linux or '
                + 'ChromeOS computer. Or build it yourself: ', extLink(QUICKSTART, 'the bitbang-esp32 quick start'),
              '.'),
            devHint(),
            whichBoards(),
            learnMore());
        return;
    }
    show('connect',
        h('h1', 'Put bitBang on your board'),
        h('p.lead', 'Plug it in, upload the firmware, get a link you can open in any browser.*'),
        h('ol',
            h('li', 'Plug the board into your computer via USB cable.'),
            h('li', 'Press ', h('b', 'Connect'), '.')),
        h('div.actions',
            h('button.primary', { type: 'button', onclick: () => choosePort(false) }, 'Connect')),
        devHint(),
        whichBoards(),
        footnote(),
        learnMore());
}

function devHint() {
    return $('dev').hidden ? null
        : h('p.small.muted', 'No board to hand? Simulate one from the Developer panel below.');
}

async function choosePort(showAll) {
    let port;
    try {
        port = await navigator.serial.requestPort(showAll ? {} : { filters: usbFilters(S.catalog) });
    } catch {
        go(noPort, showAll);
        return;
    }
    S.port = port;
    S.simulated = false;
    go(reading);
}

function noPort(showAll) {
    show('connect', backLink(),
        h('h1', 'No board chosen'),
        h('p', showAll ? 'The list of all ports was empty, or none was picked.'
            : 'If the list was empty, the computer can\'t see the board yet:'),
        h('ul',
            h('li', 'A charge-only USB cable. Try another, ideally one that has carried data before.'),
            h('li', 'A missing driver for the board\'s USB chip, on Windows and older macOS: CH340 '
                + 'boards need WCH\'s driver, CP210x boards Silicon Labs\'.'),
            h('li', 'On Linux, your user may need to be in the ', h('code', 'dialout'),
              ' group (log out and back in after adding it).')),
        h('div.actions',
            h('button.primary', { type: 'button', onclick: () => choosePort(false) }, 'Try again'),
            !showAll && h('button.link', { type: 'button', onclick: () => choosePort(true) },
                'My board isn\'t in the list')),
        !showAll && h('p.small.muted', 'That shows every serial port, not just the ones that look like boards.'));
}

// --- Steps 2 and 3: reach the ROM and read the board -----------------------

// `resume`, from rereadTo: the step to go on to, and the board chosen before.
async function reading(resume) {
    const found = h('ul.found');
    const pending = h('li.pending', 'Connecting to the board...');
    found.append(pending);
    show('connect', h('h1', 'Reading your board'),
        h('p.muted', 'The board restarts into its boot loader for a moment. Nothing is changed on it.'),
        found);
    const onStep = (text) => pending.before(h('li', text));
    let facts;
    try {
        if (S.simulated) {
            facts = await simulatedRead(onStep);
        } else {
            const { vid, pid } = portIds(S.port);
            log(`-- reading ${vid}:${pid}${S.manual ? ' (download mode by hand)' : ''}`);
            facts = await readBoard(S.port, { manual: S.manual, onStep, onLog: log });
        }
    } catch (e) {
        log(String(e && e.stack || e));
        readFailed(e);
        return;
    }
    S.facts = facts;
    S.plan = M.plan(S.catalog, facts, S.answers);
    log(`-- facts: ${summary(facts)}`);
    if (S.plan.block) { blocked(S.plan.block); return; }
    if (!S.plan.candidates.length) { blocked({ code: 'chip_unknown' }); return; }
    pending.remove();
    go(chooseBoard);
    const again = resume && resume.step !== 'board' && boardsInPlan().find((b) => b.id === resume.board);
    if (again) {
        S.board = again;
        S.answers = resume.answers;
        go(afterBoard);
        if (resume.step === 'program') go(program);
    }
}

async function simulatedRead(onStep) {
    const f = S.facts;
    for (const text of [M.chipName(S.catalog, f.chip),
                        f.flash.mb && `${f.flash.mb} MB flash`,
                        f.psram.known && f.psram.mb && `${f.psram.mb} MB PSRAM`]) {
        if (!text) continue;
        await new Promise((r) => setTimeout(r, 350));
        onStep(text);
    }
    return f;
}

function readFailed(e) {
    const retry = (manual) => { S.manual = manual; go(reading); };
    if (e instanceof DeviceError && e.code === 'stale_tty') {
        show('connect', backLink(),
            h('h1', 'The port stopped working as soon as it was opened'),
            h('p', 'Unplug the board, plug it back in, and connect again.'),
            h('p.muted.small', 'A serial monitor such as idf.py monitor used this port last, and left it '
                + 'in a state older browsers misread.'
                + (e.old_browser ? ` Updating your browser to version ${STALE_TTY_FIXED_IN} or later `
                    + `fixes this for good (this one is ${e.chromium}).` : '')),
            h('div.actions', h('button.primary', { type: 'button', onclick: () => choosePort(false) }, 'Connect again')));
        return;
    }
    if (e instanceof DeviceError && e.code === 'locked_download') {
        blocked({ code: 'locked' });
        return;
    }
    if (e instanceof DeviceError && e.code === 'dropped') {
        // It answered, so the buttons aren't the problem: the link is.
        show('connect', backLink(),
            h('h1', 'The connection dropped while reading the board'),
            h('p', 'The board answered, then the data stopped partway. Nothing was changed on it.'),
            h('ul', h('li', 'Try again: it is often a one-off.'),
              h('li', 'If it keeps happening, use a shorter cable, or plug straight into the computer '
                + 'rather than a hub.')),
            h('div.actions', h('button.primary', { type: 'button', onclick: () => retry(S.manual) }, 'Try again')),
            h('p.small.muted', 'What the browser said: ', e.message));
        return;
    }
    const bridged = S.port && portIds(S.port).vid !== '303a';
    show('connect', backLink(),
        h('h1', 'The board didn\'t answer'),
        S.manual
            ? h('p', 'Even in download mode, the board didn\'t respond. Check the cable, try another '
                + 'USB port, and make sure nothing else (a serial monitor, another tab) has the port open.')
            : h('p', 'Some boards can\'t be restarted into their boot loader from the computer. '
                + 'Put it there by hand:'),
        !S.manual && h('ol',
            h('li', 'Hold the ', h('b', 'BOOT'), ' button (sometimes ', h('b', 'IO0'), ').'),
            h('li', 'Press and release ', h('b', 'RESET'), ' (sometimes ', h('b', 'EN'), ' or ', h('b', 'RST'), ').'),
            h('li', 'Release ', h('b', 'BOOT'), ', then press ', h('b', 'Try again'), '.')),
        bridged && !S.manual && h('p.small.muted', 'On an ESP32-CAM, the buttons are on the programmer board '
            + 'underneath; its IO0 button is BOOT.'),
        h('div.actions',
            h('button.primary', { type: 'button', onclick: () => retry(true) }, 'Try again'),
            S.manual && h('button', { type: 'button', onclick: () => retry(false) }, 'Try without the buttons')),
        h('p.small.muted', 'What the browser said: ', String(e && e.message || e)));
}

function blocked(block) {
    const chips = block.supported ? block.supported.join(', ') : '';
    const text = {
        locked: ['This board is locked by its maker',
                 'Secure boot or flash encryption is turned on, so it only runs firmware signed by whoever '
                 + 'locked it. BitBang can\'t be installed on it.'],
        flash_dead: ['The board\'s flash chip isn\'t responding',
                     'It may be a fault in the board or its module. Nothing can be installed until it answers.'],
        chip_unsupported: [`BitBang doesn't run on the ${block.chip} yet`,
                           `It runs on: ${chips}.`],
        flash_small: [`This board has only ${block.mb} MB of flash`,
                      'BitBang needs at least 4 MB.'],
        no_psram: ['This board has no PSRAM',
                   'BitBang needs PSRAM, the extra memory many ESP32 boards carry beside the chip. '
                   + 'Look for a board or module marked with an R (N8R8, WROVER, and the like).'],
        no_build: [`None of our ${block.chip} programs fits this board yet`,
                   block.psram_mode === 'quad'
                       ? 'Its PSRAM is the quad kind (an N8R2 or N4R2 module, say), and our images are '
                         + 'built for octal PSRAM.'
                       : 'The chip revision or memory doesn\'t match what our images are built for.'],
        chip_unknown: ['Couldn\'t tell what chip this is',
                       'The board answered, but didn\'t say what it is. Try again, or try another cable.'],
    }[block.code] || ['Can\'t install on this board', block.code];
    show('connect', h('h1', text[0]), h('p', text[1]),
        h('div.actions', h('button', { type: 'button', onclick: restart }, 'Start over')));
}

// --- Step 4: which board ----------------------------------------------------

function photo(board) {
    if (board.photo) return h('div.photo', h('img', { src: `boards/${board.photo}`, alt: board.name }));
    return h('div.photo', 'Photo to come');
}

// One screen, however many boards match: a card for each, and a generic one
// for a board that isn't here. Picking a card is the answer; no Yes/No after.
// Or a firmware file of your own, which needs nothing but the chip and the
// flash size, both known by now: it goes on as the generic board (an image
// you built already knows its board), and skips the program step.
function chooseBoard() {
    const boards = boardsInPlan();
    const named = boards.filter((b) => !b.generic);
    const generic = boards.find((b) => b.generic);
    const pick = (b) => {
        S.board = b; S.answers = {}; S.local = null; S.localPicked = false;
        go(b.questions.length ? questions : afterBoard, 0);
    };
    const problem = h('p.small', { role: 'alert' });
    const file = h('input', { type: 'file', accept: '.bin,application/octet-stream', hidden: true,
        onchange: async (e) => {
            const f = e.target.files[0];
            e.target.value = '';
            if (!f) return;
            try {
                S.local = readLocal(f.name, new Uint8Array(await f.arrayBuffer()));
            } catch (err) {
                S.local = null;
                problem.textContent = `${f.name}: ${err.message}`;
                return;
            }
            log(`-- local file: ${f.name}, ${S.local.kind}, ${S.local.data.length} bytes`);
            S.localPicked = true;
            S.board = generic;
            S.answers = {};
            go(afterBoard);
        } });
    show('board', h('p.lead', `Found: ${summary(S.facts)}.`),
        h('h1', 'Select your board'),
        named.length > 0 && h('p', 'If yours isn\'t listed, pick the generic one.'),
        h('div.cards',
            named.map((b) => h('button.card', { type: 'button', onclick: () => pick(b) },
                photo(b), h('div.label', b.name))),
            h('button.card.generic', { type: 'button', onclick: () => pick(generic) },
                h('div.photo', generic.name), h('div.label', 'Any other board'))),
        h('div.actions', h('button', { type: 'button', onclick: () => file.click() },
            'Upload firmware from file')),
        file, problem);
}

// A board's own questions, one at a time. A no can only take capabilities away.
function questions(i) {
    const q = S.board.questions[i];
    const answer = (yes) => {
        S.answers[q.id] = yes;
        if (i + 1 < S.board.questions.length) go(questions, i + 1);
        else go(afterBoard);
    };
    show('board', backLink(),
        h('h1', q.text),
        q.photo && h('div.cards', h('div.card', photo({ photo: q.photo, name: q.text }))),
        h('div.actions',
            h('button.primary', { type: 'button', onclick: () => answer(true) }, 'Yes'),
            h('button', { type: 'button', onclick: () => answer(false) }, 'No')));
}

function afterBoard() {
    S.plan = M.plan(S.catalog, S.facts, S.answers);
    const ex = S.facts.existing;
    if (ex && (ex.kind === 'bitbang' || ex.kind === 'other')) existing();
    else { S.action = 'fresh'; S.backup = false; (S.localPicked && S.local ? install : program)(); }
}

// Step 5's Continue: a program to choose, or, for a file from this computer,
// straight on to installing it.
function afterExisting() {
    if (!(S.localPicked && S.local)) go(program);
    else go(S.backup ? backup : install);
}

// --- Step 5: what's on it now -----------------------------------------------

function existing() {
    const ex = S.facts.existing;
    const inst = S.plan.installed;
    const mb = M.flashMb(S.facts);

    if (M.isBitbang(S.catalog, ex)) {
        const p = inst && inst.program && programById(inst.program);
        const name = p ? `bitBang ${p.name}` : `the bitBang example ${ex.project}`;
        const canUpdate = !!(p && S.plan.installed_table);
        // Fresh install unless the person chose otherwise here before: the
        // choice that always works, from a clean start.
        if (!canUpdate || !S.actionPicked) S.action = 'fresh';
        const choice = (value, title, desc, disabled) => h('label.choice',
            h('input', { type: 'radio', name: 'action', value, checked: S.action === value, disabled,
                         onchange: () => { S.action = value; S.actionPicked = true; S.program = null; } }),
            h('span.name', title), h('span.desc', desc));
        show('existing', backLink(),
            h('h1', `This board already runs ${name}`),
            h('p.muted', `Version ${ex.version}, built ${ex.date}.`),
            h('div.choices',
                choice('fresh', 'Fresh install', 'Erases everything: a new link, and Wi-Fi to enter again. '
                    + 'Anyone with the old link loses access.'),
                choice('update', 'Update', 'Keeps its link, its Wi-Fi and its settings.', !canUpdate)),
            !canUpdate && h('p.small.muted', p ? 'Its flash layout is older than this installer\'s, so it '
                + 'needs a fresh install.' : 'This installer doesn\'t update that example; a fresh install replaces it.'),
            h('div.actions', h('button.primary', { type: 'button', onclick: afterExisting }, 'Continue')));
        return;
    }

    S.action = 'fresh';
    const secs = Math.round((mb || 4) * 1024 * 1024 / (writeRate(S.facts) * 1.5));
    show('existing', backLink(),
        h('h1', ex.project ? `This board has ${ex.project} on it` : 'This board has other firmware on it'),
        h('p', 'Installing bitBang replaces it.'),
        h('label.choice',
            h('input', { type: 'checkbox', checked: S.backup, onchange: (e) => { S.backup = e.target.checked; } }),
            h('span.name', 'Save a backup first'),
            h('span.desc', `Reads the whole ${mb || '?'} MB flash and saves it as a file you can write back `
                + `later. About ${duration(secs)}.`)),
        h('div.actions', h('button.primary', { type: 'button', onclick: afterExisting }, 'Continue')));
}

function duration(secs) {
    if (secs < 60) return `${Math.max(5, Math.round(secs / 5) * 5)} seconds`;
    const m = Math.round(secs / 60);
    return m === 1 ? 'a minute' : `${m} minutes`;
}

// --- Step 6: choose a program ------------------------------------------------

function program() {
    const c = candidate();
    if (!c.programs.length) {
        show('program', backLink(),
            h('h1', 'Nothing runs on this board yet'),
            h('p', S.board.generic
                ? `There's no bitBang program for an unrecognized ${M.chipName(S.catalog, S.facts.chip)} board yet.`
                : 'None of the programs fits what this board has.'),
            h('div.actions', h('button', { type: 'button', onclick: restart }, 'Start over')));
        return;
    }
    // Kept when coming back here, as long as it's still on offer.
    if (!c.programs.includes(S.program)) S.program = S.action === 'update' ? c.preselect : c.default;
    const list = c.programs.map((id) => {
        const p = programById(id);
        const installedNow = S.plan.installed && S.plan.installed.successor === id;
        return h('label.choice',
            h('input', { type: 'radio', name: 'program', value: id, checked: S.program === id,
                         onchange: () => { S.program = id; } }),
            h('span.name', p.name,
              id === c.default && h('span.tag', 'Suggested'),
              installedNow && h('span.tag', 'Installed now')),
            h('span.desc', p.blurb, p.source && [' ', extLink(p.source, 'Source')]));
    });
    show('program', backLink(),
        h('h1', S.action === 'update' ? 'Update to' : 'What should it run?'),
        h('p.muted', S.board.name),
        h('div.choices', list),
        h('div.actions', h('button.primary', { type: 'button', onclick: () => go(S.backup ? backup : install) },
            S.action === 'update' ? 'Update' : 'Install')));
}

// --- A .bin from this computer -----------------------------------------------

// The ESP image header's chip ID for each chip the catalog knows (esptool's
// IMAGE_CHIP_ID): a file built for another chip is refused before anything
// is written.
const IMAGE_CHIP_IDS = { esp32: 0x0000, esp32s2: 0x0002, esp32c3: 0x0005, esp32s3: 0x0009,
                         esp32c6: 0x000d, esp32h2: 0x0010, esp32p4: 0x0012 };

const u32 = (d, i) => (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24)) >>> 0;
const cstr = (d, i, n) => new TextDecoder().decode(d.subarray(i, i + n)).replace(/\0.*$/s, '');

// An app's description (esp_app_desc_t), right after an image's first
// segment header, if it has one: its project name and version.
function appDesc(d, at) {
    if (at + 0x70 > d.length || u32(d, at + 0x20) !== 0xabcd5432) return null;
    return { version: cstr(d, at + 0x30, 32), project: cstr(d, at + 0x50, 32) };
}

// What a .bin is, or why it won't do. Two kinds:
// - merged: everything from 0x0 -- idf.py merge-bin's output, or a backup
//   saved by this page -- with the partition table at 0x8000. Written whole.
// - app: an app image alone (build/<project>.bin), written to the first app
//   slot after this page's boot loader and partition table, like a program.
function readLocal(name, data) {
    const chip = S.facts.chip;
    const want = IMAGE_CHIP_IDS[chip];
    const bl = parseInt(S.catalog.chips[chip].bootloader, 16);
    const flash = (M.flashMb(S.facts) || 4) * 1048576;
    const chipOk = (at) => want === undefined || (data[at + 12] | (data[at + 13] << 8)) === want;
    if (data.length > 0x8002 && data[0x8000] === 0xaa && data[0x8001] === 0x50 && data[bl] === 0xe9) {
        if (!chipOk(bl)) throw new Error(`built for another chip, not the ${M.chipName(S.catalog, chip)}`);
        if (data.length > flash) throw new Error(`${(data.length / 1048576).toFixed(1)} MB, more than the board's `
            + `${flash / 1048576} MB flash`);
        return { name, data, kind: 'merged', ...(appDesc(data, 0x20000) || appDesc(data, 0x10000) || {}) };
    }
    if (data[0] !== 0xe9) throw new Error('not an ESP32 firmware image');
    if (!chipOk(0)) throw new Error(`built for another chip, not the ${M.chipName(S.catalog, chip)}`);
    if (0x20000 + data.length > flash) throw new Error('too big for the board\'s flash');
    return { name, data, kind: 'app', ...(appDesc(data, 0) || {}) };
}

function localSummary(l) {
    const what = l.kind === 'merged' ? 'a whole-flash image, written from 0x0' : 'an app image';
    const proj = l.project ? `${l.project}${l.version ? ' ' + l.version : ''}, ` : '';
    return `${l.name}: ${proj}${what}, ${(l.data.length / 1048576).toFixed(2)} MB.`;
}

// The boot loader an app from this computer is paired with: the suggested
// program's, for this chip.
function localBootloader() {
    const c = candidate();
    for (const id of [c.default, ...c.programs]) {
        const b = id && M.buildFor(programById(id), S.board, S.facts);
        if (b && b.bootloader) return b.bootloader;
    }
    return null;
}

// --- Step 5's backup, when asked for ------------------------------------------

async function backup() {
    const bar = h('div');
    const text = h('p.muted', 'Starting...');
    S.busy = true;
    show('install', h('h1', 'Saving a backup'), h('p', 'Reading the whole flash. Nothing is changed.'),
        h('div.progress', bar), text);
    if (S.simulated) {
        for (let i = 1; i <= 20; i++) {
            await new Promise((r) => setTimeout(r, 60));
            bar.style.width = `${i * 5}%`;
        }
        text.textContent = 'Simulated board: no file saved.';
        S.busy = false;
        setTimeout(() => go(install), 800);
        return;
    }
    try {
        const t0 = performance.now();
        const data = await readWholeFlash(S.port, S.facts, {
            onLog: log,
            onProgress: (done, total) => {
                bar.style.width = `${(100 * done / total).toFixed(1)}%`;
                const rate = done / ((performance.now() - t0) / 1000);
                text.textContent = `${(done / 1048576).toFixed(1)} of ${total / 1048576} MB, `
                    + `about ${duration((total - done) / rate)} left`;
            },
        });
        const name = `${S.facts.chip}-backup-${new Date().toISOString().slice(0, 10)}.bin`;
        download(name, new Blob([data], { type: 'application/octet-stream' }));
        S.busy = false;
        show('install', h('h1', 'Backup saved'),
            h('p', 'Saved as ', h('code', name), '. To put it back later, with ',
              h('a', { href: 'https://docs.espressif.com/projects/esptool/', target: '_blank', rel: 'noopener' }, 'esptool'), ':'),
            h('pre', `esptool.py --chip ${S.facts.chip} write_flash 0x0 ${name}`),
            h('div.actions', h('button.primary', { type: 'button', onclick: () => go(install) }, 'Continue to install')));
    } catch (e) {
        log(String(e && e.stack || e));
        S.busy = false;
        show('install', backLink(), h('h1', 'The backup didn\'t finish'),
            h('p', 'Nothing was changed on the board. ', String(e && e.message || e)),
            h('div.actions',
                h('button.primary', { type: 'button', onclick: () => go(backup) }, 'Try again'),
                h('button', { type: 'button', onclick: () => { S.backup = false; go(install); } }, 'Install without a backup')));
    }
}

// --- Step 7: install (simulated) ---------------------------------------------

// What an install writes, in order (web-installer.md, *What is written*):
// each part's address, and either a catalog file or a run of erased bytes.
// `bytes` is what the time estimate goes by. NVS is erased only on a fresh
// install: it is the device's identity and its Wi-Fi.
function regions() {
    const chip = S.catalog.chips[S.facts.chip];
    if (S.localPicked && S.local) return localRegions(chip);
    const p = programById(S.program);
    const build = M.buildFor(p, S.board, S.facts);
    const table = S.catalog.tables[S.plan.table];
    const app = build.app ? build.app.size : 1700000;
    const keep = S.action === 'update';
    return [
        { name: 'Boot loader', at: chip.bootloader, what: `set for ${M.flashMb(S.facts)} MB flash`,
          file: build.bootloader, bytes: build.bootloader ? build.bootloader.size : 21000 },
        { name: 'Partition table', at: '0x8000', what: S.plan.table, file: table.bin, bytes: 3072 },
        keep
            ? { name: 'Settings (nvs)', at: '0x9000', what: 'kept: the link and Wi-Fi stay', keep: true, bytes: 0 }
            : { name: 'Settings (nvs)', at: '0x9000', what: 'erased: a new link', fill: 0x15000, bytes: 4096 },
        { name: 'otadata', at: '0x1e000', what: 'blanked, so the new program starts', fill: 0x2000, bytes: 4096 },
        { name: p.name, at: '0x20000', what: `${(app / 1048576).toFixed(2)} MB`
            + (build.version ? `, version ${build.version}` : ''), file: build.app, bytes: app },
    ];
}

// A file from this computer: a merged image whole from 0x0, or an app with
// the suggested program's boot loader and this page's partition table.
function localRegions(chip) {
    const l = S.local;
    const mb = (l.data.length / 1048576).toFixed(2);
    if (l.kind === 'merged') {
        return [{ name: l.name, at: '0x0', what: `${mb} MB, the whole flash: replaces everything, settings too`,
                  data: l.data, bytes: l.data.length }];
    }
    const boot = localBootloader();
    const keep = S.action === 'update';
    return [
        { name: 'Boot loader', at: chip.bootloader, what: `bitBang's, set for ${M.flashMb(S.facts)} MB flash`,
          file: boot, bytes: boot ? boot.size : 21000 },
        { name: 'Partition table', at: '0x8000', what: S.plan.table, file: S.catalog.tables[S.plan.table].bin,
          bytes: 3072 },
        keep
            ? { name: 'Settings (nvs)', at: '0x9000', what: 'kept: the link and Wi-Fi stay', keep: true, bytes: 0 }
            : { name: 'Settings (nvs)', at: '0x9000', what: 'erased: a new link', fill: 0x15000, bytes: 4096 },
        { name: 'otadata', at: '0x1e000', what: 'blanked, so the new program starts', fill: 0x2000, bytes: 4096 },
        { name: l.name, at: '0x20000', what: `${mb} MB` + (l.project ? `, ${l.project}` : ''),
          data: l.data, bytes: l.data.length },
    ];
}

// What's being installed, in words: the program's name, or the file's.
const installName = () => (S.localPicked && S.local ? S.local.name : programById(S.program).name);

// A real install needs a real board and every file published.
const canWrite = (rs) => !S.simulated && rs.every((r) => r.keep || r.fill || r.file || r.data);

async function sha256(buf) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// The parts as writeImages takes them: files downloaded and checked against
// the catalog's size and hash before anything is written, erased runs as
// 0xFF. A file that isn't what the catalog says throws, and nothing is
// written (*Refusing*).
async function fetchParts(rs, onStatus) {
    const parts = [];
    for (const r of rs) {
        if (r.keep) continue;
        let data;
        if (r.fill) {
            data = new Uint8Array(r.fill).fill(0xff);
        } else if (r.data) {
            data = r.data;                      // from this computer, checked by readLocal
        } else {
            onStatus(`Downloading ${r.name.toLowerCase()}...`);
            const res = await fetch(r.file.url);
            if (!res.ok) throw new Error(`${r.file.url}: ${res.status} ${res.statusText}`);
            data = new Uint8Array(await res.arrayBuffer());
            if (data.length !== r.file.size || await sha256(data) !== r.file.sha256) {
                const e = new Error(`${r.file.url} isn't the file the catalog describes`);
                e.mismatch = true;
                throw e;
            }
        }
        parts.push({ name: r.name, address: parseInt(r.at, 16), data });
    }
    return parts;
}

function install() {
    const rs = regions();
    if (rs.some((r) => !r.keep && !r.fill && !r.file && !r.data)) {
        show('install', backLink(), h('h1', 'Can\'t install that file on this board'),
            h('p', 'An app image needs a boot loader to go with it, and there is no published one for this '
                + 'chip yet. A merged image (idf.py merge-bin) has its own.'));
        return;
    }
    const bytes = rs.reduce((s, r) => s + r.bytes, 0);
    const secs = estimateSeconds(bytes, S.facts);
    const slow = S.facts.usb && S.facts.usb.kind === 'uart-bridge';
    show('install', backLink(),
        h('h1', `${S.action === 'update' ? 'Update to' : 'Install'} ${installName()}`),
        S.localPicked && S.local && h('p.muted', localSummary(S.local)),
        h('p', `About ${duration(secs)}. Keep the board plugged in until it's done.`),
        slow && h('p.small.muted', 'This board\'s USB adapter is a slow one, so this takes a while.'),
        h('table.regions',
            h('thead', h('tr', h('th', 'Part'), h('th', 'At'), h('th', 'What'))),
            h('tbody', rs.map((r) => h('tr', h('td', r.name), h('td', r.at), h('td', r.what))))),
        h('div.actions', h('button.primary', { type: 'button', onclick: () => go(installing, secs) },
            S.action === 'update' ? 'Update now' : 'Install now')));
}

async function installing(secs) {
    const bar = h('div');
    const text = h('p.muted', 'Starting...');
    S.busy = true;
    show('install', h('h1', 'Installing'), h('p', 'Keep the board plugged in.'), h('div.progress', bar), text);
    const rs = regions();
    const real = canWrite(rs);
    const t0 = performance.now();
    try {
        if (real) {
            const parts = await fetchParts(rs, (s) => { text.textContent = s; });
            // Progress by each part's share of the whole, in the bytes it
            // has written of its own (esptool-js counts compressed bytes).
            const weight = new Map(rs.map((r) => [r.name, r.bytes]));
            const sum = parts.reduce((s, p) => s + weight.get(p.name), 0) || 1;
            let before = 0;
            let current = null;
            S.written = true;
            await writeImages(S.port, S.facts, parts, {
                onLog: log,
                onProgress: (name, done, total) => {
                    if (name !== current) {
                        if (current) before += weight.get(current);
                        current = name;
                    }
                    const frac = (before + weight.get(name) * (total ? done / total : 1)) / sum;
                    bar.style.width = `${(100 * frac).toFixed(1)}%`;
                    const el = (performance.now() - t0) / 1000;
                    const left = frac > 0.05 ? el / frac - el : secs - el;
                    text.textContent = `${name}... about ${duration(Math.max(0, left))} left`;
                },
            });
        } else {
            S.written = true;
            await simulateInstall({
                regions: rs, seconds: secs, outcome: $('dev-install').value,
                onProgress: (done, total, region) => {
                    bar.style.width = `${(100 * done / total).toFixed(1)}%`;
                    const el = (performance.now() - t0) / 1000 * 8;      // the simulation runs 8x
                    const left = Math.max(0, secs - el);
                    text.textContent = `${region}... about ${duration(left)} left (simulated, sped up)`;
                },
            });
        }
    } catch (e) {
        if (e.mismatch || !S.written) {
            // Refused before writing: a download failed, or wasn't the file
            // the catalog names. The board is as it was.
            S.busy = false;
            log(`-- install refused: ${e.message}`);
            show('install', h('h1', 'The download didn\'t check out'),
                h('p', 'Nothing was written: the board is as it was. Try again in a moment; if it keeps '
                    + 'happening, the files on the server may be being updated.'),
                h('p.small.muted', e.message),
                h('div.actions', h('button.primary', { type: 'button', onclick: () => go(installing, secs) }, 'Try again')));
            return;
        }
        S.busy = false;
        S.installFailures++;
        log(`-- install failed: ${e.message}`);
        show('install',
            h('h1', 'The install stopped partway'),
            h('p', 'Nothing is broken: the part of the board that accepts new firmware can\'t be overwritten, '
                + 'so trying again starts over cleanly.'),
            S.installFailures >= 2 && h('div.note',
                h('p', 'It has failed more than once. Usually that\'s the connection:'),
                h('ul', h('li', 'Use a shorter cable, or a different one.'),
                  h('li', 'Plug straight into the computer, not a hub or a keyboard.'),
                  h('li', 'Try another USB port.'))),
            h('div.actions', h('button.primary', { type: 'button', onclick: () => go(installing, secs) }, 'Try again')));
        return;
    }
    S.busy = false;
    log(`-- install done${real ? '' : ' (simulated)'}: ${S.localPicked && S.local ? S.local.name : S.program}`);
    // Update or fresh install, the board says what comes next: whether it
    // needs a network is its to know, not the page's to assume.
    go(wifiStart);
}

// --- Step 8: Wi-Fi ------------------------------------------------------------

// The board after install: the real one over its serial port, or a stand-in
// for a simulated board. Same methods either way (provision.js, sim.js).
function newDevice() {
    if (!S.simulated) return new SerialDevice(S.port, { onLog: log });
    const local = S.localPicked && S.local;
    const p = local ? null : programById(S.program);
    const build = p && M.buildFor(p, S.board, S.facts);
    return new SimDevice({
        chip: S.facts.chip, project: local ? (local.project || 'local') : p.id,
        version: local ? (local.version || 'dev') : build.version || 'dev',
        wifi: $('dev-wifi').value, server: $('dev-server').value, onLog: log,
        hasNetwork: S.action === 'update',
    });
}

// How long a board may say "connecting" before the page says it's stuck. A
// board with a network stored keeps trying it before it gives up and waits
// for a new one.
const CONNECTING_MS = 60000;

async function closeDevice() {
    const d = S.device;
    S.device = null;
    if (d) await d.close();
}

// Opens the board and asks it until it knows: provisioning (wants a network:
// the Wi-Fi steps), registered (online: its link), or still connecting to the
// network it has, which it may be for a while after it starts.
async function wifiStart() {
    show('wifi', h('h1', 'Starting the board'), h('p.muted', 'Waiting for it to start its new program...'));
    await closeDevice();
    S.device = newDevice();
    const until = Date.now() + CONNECTING_MS;
    let hello;
    try {
        await S.device.open();
        for (;;) {
            hello = await S.device.hello();
            log(`-- setup: ${hello.project} ${hello.version}, ${hello.state}`);
            if (hello.state === 'provisioning' || (hello.state === 'registered' && hello.url)
                || Date.now() > until) break;
            // A fresh install erased its Wi-Fi, so only an update can be
            // joining a network it knows; the firmware says "connecting"
            // from boot, before it has looked.
            show('wifi', h('h1', 'Starting the board'),
                h('p.muted', S.action === 'update' ? 'It is connecting to the Wi-Fi it already knows...'
                    : 'Waiting for it to start its new program...'));
            await new Promise((r) => setTimeout(r, 2000));
        }
    } catch (e) {
        log(`-- setup: ${e.message}`);
        await closeDevice();
        noSetup(e);
        return;
    }
    if (hello.state === 'provisioning') { go(wifiScan); return; }
    if (hello.state === 'registered') { go(done, hello.url); return; }
    show('wifi', h('h1', 'The board can\'t get online'),
        h('p', 'It has been trying the Wi-Fi it knows for a minute. If that network has changed or is out of '
            + 'range, the board stops trying after a few minutes and asks for a new one.'),
        h('div.actions', h('button.primary', { type: 'button', onclick: () => go(wifiStart) }, 'Check again')));
}

// The board's port wouldn't open, or the program on it didn't answer.
function noSetup(e) {
    const portTrouble = !(e instanceof ProvisionError);
    if (!portTrouble && e.reason === 'no_psram') {
        // The boot log said so: the program needs PSRAM and the board has none.
        show('wifi', h('h1', 'This board has no PSRAM'),
            h('p', 'The program installed, but it stops as it starts, because BitBang needs PSRAM, the extra '
                + 'memory many ESP32 boards carry beside the chip. Look for a board or module marked with '
                + 'an R (N8R8, WROVER, and the like).'),
            h('div.actions', h('button', { type: 'button', onclick: restart }, 'Start over')));
        return;
    }
    if (!portTrouble && e.reason === 'no_answer' && S.facts && S.facts.chip === 'esp32s3'
        && S.facts.usb && S.facts.usb.kind === 'uart-bridge') {
        // Our ESP32-S3 programs talk over the chip's own USB, and this port
        // goes through a USB-serial chip: the install works, the setup can't.
        show('wifi', h('h1', 'Plug into the board\'s other USB port'),
            h('p', 'The program installed, but this port goes through a USB-serial chip, and on an ESP32-S3 '
                + 'the program talks over the chip\'s own USB. Disconnect and connect the other port on your '
                + 'ESP32 board.'),
            h('div.actions', h('button.primary', { type: 'button', onclick: otherPort }, 'OK')));
        return;
    }
    if (!portTrouble && S.localPicked && S.local) {
        // Not every program does bitBang's setup over USB, and one from this
        // computer needn't: the install itself worked.
        show('wifi', h('h1', `Installed ${S.local.name}`),
            h('p', 'It\'s on the board and running. It doesn\'t do bitBang\'s setup over USB, so its Wi-Fi '
                + 'and anything else it needs are up to it.'),
            h('div.actions',
                h('button.primary', { type: 'button', onclick: () => go(wifiStart) }, 'Check again'),
                h('button', { type: 'button', onclick: restart }, 'Set up another board')));
        return;
    }
    show('wifi', h('h1', portTrouble ? 'Couldn\'t open the board\'s port' : 'The board didn\'t answer'),
        portTrouble
            ? h('p', 'Something else may have it open: a serial monitor, or another tab. Close it and try again.')
            : h('p', 'Its program doesn\'t seem to support setup over USB. Programs installed from this page do.'),
        !portTrouble && !$('dev').hidden && h('p.small.muted', 'A program without a published image installs '
            + 'in simulation, and the board keeps what it had before.'),
        h('div.actions', h('button.primary', { type: 'button', onclick: () => go(wifiStart) }, 'Try again')),
        h('p.small.muted', String(e.message || e)));
}

// The setup step again, on a port the user picks now: the same board,
// plugged in by its other USB port. The install is already on it.
async function otherPort() {
    let port;
    try {
        port = await navigator.serial.requestPort({ filters: usbFilters(S.catalog) });
    } catch {
        return;      // the picker was closed
    }
    await closeDevice();
    S.port = port;
    go(wifiStart);
}

async function wifiScan() {
    show('wifi', h('h1', 'Which Wi-Fi should it join?'), h('p.muted', 'The board is looking for networks...'));
    let nets;
    try {
        nets = (await S.device.scan()).sort((a, b) => b.rssi - a.rssi);
    } catch (e) {
        log(`-- scan: ${e.message}`);
        show('wifi', h('h1', 'The board couldn\'t look for networks'),
            h('p.small.muted', String(e.message || e)),
            h('div.actions', h('button.primary', { type: 'button', onclick: () => go(wifiScan) }, 'Try again')));
        return;
    }
    const bars = (rssi) => (rssi > -55 ? 'strong' : rssi > -70 ? 'good' : 'weak');
    show('wifi', h('h1', 'Which Wi-Fi should it join?'),
        h('p.muted', 'These are the networks the board can see.'),
        h('ul.networks', nets.map((n) => h('li', h('button', { type: 'button', onclick: () => go(wifiPassword, n) },
            h('span', n.ssid), h('span.bars', bars(n.rssi) + (n.auth === 'open' ? ', open' : '')))))),
        h('div.actions',
            h('button.link', { type: 'button', onclick: () => go(wifiHidden) }, 'My network isn\'t listed'),
            h('button.link', { type: 'button', onclick: () => go(wifiScan) }, 'Look again')));
}

function wifiHidden() {
    const ssid = h('input', { id: 'ssid', autocomplete: 'off', spellcheck: 'false' });
    show('wifi', backLink(),
        h('h1', 'Not in the list?'),
        h('p', 'The board can only join 2.4 GHz Wi-Fi. Many routers show a 5 GHz network under the same name, '
            + 'or a name of its own, and the board can\'t see that one. If yours is 5 GHz only, turn on the router\'s '
            + '2.4 GHz band, or use a phone\'s hotspot.'),
        h('p', 'Or, if the network is hidden, type its name:'),
        h('div.field', h('label', { for: 'ssid' }, 'Network name'), ssid),
        h('div.actions', h('button.primary', { type: 'button',
            onclick: () => ssid.value.trim() && go(wifiPassword, { ssid: ssid.value.trim(), auth: 'wpa2' }) }, 'Next')));
}

// What WPA2 takes: 8 to 63 characters, or 64 hex digits. The firmware
// refuses anything else; saying so here saves a round trip.
const passwordOk = (p) => (p.length >= 8 && p.length <= 63) || /^[0-9a-fA-F]{64}$/.test(p);

function wifiPassword(net) {
    if (net.auth === 'enterprise') {
        show('wifi', backLink(), h('h1', `${net.ssid} needs a username and certificate`),
            h('p', 'Networks like this (at work, on campus) aren\'t supported. Pick another, or use a phone\'s hotspot.'));
        return;
    }
    const pass = h('input', { id: 'pass', type: 'password', autocomplete: 'off' });
    const problem = h('p.small', { role: 'alert' });
    const send = () => {
        if (net.auth !== 'open' && !passwordOk(pass.value)) {
            problem.textContent = 'A Wi-Fi password is 8 to 63 characters.';
            return;
        }
        go(provisioning, net, net.auth === 'open' ? '' : pass.value);
    };
    show('wifi', backLink(),
        h('h1', net.ssid),
        net.auth === 'open'
            ? h('p', 'An open network: no password. Some open networks want a login page first, which the board can\'t use.')
            : [h('div.field', h('label', { for: 'pass' }, 'Password'), pass), problem,
               h('p.small.muted', 'Your password goes over the USB cable to the board, and nowhere else.')],
        h('div.actions', h('button.primary', { type: 'button', onclick: send }, 'Join')));
    if (net.auth !== 'open') {
        pass.focus();
        pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
    }
}

// By the firmware's reason codes (provision.js), for the Wi-Fi stage.
const WIFI_REASONS = {
    no_ap: ['Couldn\'t find that network',
            'It\'s out of range, or 5 GHz only. Move the board closer, or turn on your router\'s 2.4 GHz band.'],
    auth: ['The password was rejected', 'Check it and try again. Passwords are case-sensitive.'],
    security: ['The network\'s security doesn\'t match',
               'It uses a kind of security the board can\'t join, or changed since the board looked. Try another network.'],
    no_ip: ['Joined, but the router gave it no address', 'Some guest and hotel networks do this. Try another network.'],
    failed: ['Couldn\'t join that network', 'Try again, or move the board closer to the router.'],
    no_answer: ['The board stopped answering', 'Unplug it, plug it back in, and start again.'],
};

async function provisioning(net, password) {
    S.ssid = net.ssid;
    const list = h('ul.found');
    const step = (text, pending) => list.append(h(pending ? 'li.pending' : 'li', text));
    show('wifi', h('h1', 'Connecting'), list,
        h('p.small.muted', 'This can take up to half a minute, longer if the network is hard to reach.'));
    step(`Joining ${net.ssid}...`, true);
    try {
        const url = await S.device.set({ profile: S.board.profile, wifi: { ssid: net.ssid, pass: password } },
            (ev) => {
                const last = list.lastElementChild;
                if (ev.ev === 'wifi' && ev.state === 'joined') {
                    last.className = '';
                    last.textContent = `Joined ${net.ssid}`;
                    step('On your Wi-Fi, connecting to bitba.ng...', true);
                } else if (ev.ev === 'server' && ev.state === 'registered') {
                    last.className = '';
                    last.textContent = 'Connected to bitba.ng';
                }
            });
        go(done, url);
    } catch (e) {
        if (!(e instanceof ProvisionError)) throw e;
        log(`-- setup: ${e.message}`);
        if (e.stage === 'device') {
            show('wifi', h('h1', 'The board refused that'),
                h('p', e.reason === 'not_provisioning' ? 'It already has a network and isn\'t waiting for one.'
                    : e.reason === 'busy' ? 'It is still trying the last network. Wait a moment and try again.'
                    : 'Something about the request didn\'t suit it.'),
                h('p.small.muted', `(${e.reason})`),
                h('div.actions', h('button.primary', { type: 'button', onclick: () => go(wifiStart) }, 'Start again')));
            return;
        }
        if (e.stage === 'server') {
            show('wifi', h('h1', 'Your network may block bitBang'),
                h('p', `The board joined ${net.ssid} but can't reach bitba.ng. Some networks block it: try another, `
                    + 'such as a phone\'s hotspot.'),
                h('div.actions', h('button.primary', { type: 'button', onclick: () => go(wifiScan) }, 'Pick another network')));
            return;
        }
        const [title, text] = WIFI_REASONS[e.reason] || ['Couldn\'t join that network', e.reason];
        show('wifi', h('h1', title), h('p', text),
            h('div.actions',
                h('button.primary', { type: 'button', onclick: () => go(wifiPassword, net) }, 'Try again'),
                h('button', { type: 'button', onclick: () => go(wifiScan) }, 'Pick another network')));
    }
}

// --- Step 10: the link ----------------------------------------------------------

// Two overlapping pages: the usual copy icon. Drawn inline, so it takes the
// button's color in either theme.
const COPY_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" '
    + 'aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/>'
    + '<path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5"/></svg>';

function copyButton(text) {
    const said = h('span.copied', { role: 'status' });
    const btn = h('button.copy', { type: 'button', title: 'Copy the link', 'aria-label': 'Copy the link',
        html: COPY_ICON,
        onclick: async () => {
            try {
                await navigator.clipboard.writeText(text);
                said.textContent = 'Copied';
            } catch {
                said.textContent = 'Couldn\'t copy: select the link instead';
            }
            setTimeout(() => { said.textContent = ''; }, 2500);
        } });
    return [btn, said];
}

function done(url) {
    const local = S.localPicked && S.local;
    const p = local ? null : programById(S.program);
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    show('done',
        h('h1', S.action === 'update' ? `Updated: ${local ? local.name : p.name} is online` : 'Your board is online'),
        h('div.done-grid',
            h('div.qr', { html: qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true }) }),
            h('div',
                h('p', h('b', 'Scan this with your phone.')),
                h('p', 'Or ', h('a', { href: url, target: '_blank', rel: 'noopener' }, 'open it here'), ':'),
                h('div.urlrow', h('p.url', url), copyButton(url)),
                // The device sends its owner link over USB (device-access.md,
                // *One link at a time*); the share link is on the board's page.
                h('div.note', 'This is your owner link. It can change anything, firmware '
                    + 'included, so keep it to yourself. To let someone else use the board, '
                    + 'copy the shareable link from its settings, on the Device tab.'),
                p && p.first && [h('h2', 'Try first'), h('p', p.first)])),
        h('h2', 'What next'),
        h('ul.next',
            h('li', h('button.link', { type: 'button', onclick: () => rereadTo('existing') }, 'Try another example'),
              ': put something else on this board.'),
            h('li', extLink(QUICKSTART, 'Make your own bitBang program'),
              ': add bitBang to your own ESP-IDF project.'),
            h('li', extLink(REPO, 'Learn more'), ': bitbang-esp32 on GitHub.')),
        h('div.actions', h('button', { type: 'button', onclick: restart }, 'Set up another board')));
}

// --- Developer panel ----------------------------------------------------------

function devUpdate() {
    if ($('dev').hidden) return;
    $('dev-factsout').textContent = S.facts ? JSON.stringify(S.facts, null, 1) : '(no board read yet)';
    $('dev-plan').textContent = S.facts ? JSON.stringify(M.plan(S.catalog, S.facts, S.answers), null, 1) : '';
}

async function devInit() {
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!local && !new URLSearchParams(location.search).has('dev')) return;
    $('dev').hidden = false;
    $('dev').open = true;
    // The fixtures are the repository's, served locally and not deployed:
    // on bitba.ng (?dev) the panel has the paste box only.
    let names = [];
    try {
        names = Object.keys(await (await fetch(FIXTURES_URL + 'expect.json')).json());
    } catch { /* not served here */ }
    $('dev-fixture').replaceChildren(...names.map((n) => h('option', { value: n }, n.replace(/\.json$/, ''))));
    const simulate = (facts) => {
        restart();
        S.simulated = true;
        S.facts = facts;
        go(reading);
    };
    $('dev-sim').onclick = async () => simulate(await (await fetch(FIXTURES_URL + $('dev-fixture').value)).json());
    $('dev-paste').onclick = () => {
        try { simulate(JSON.parse($('dev-facts').value)); }
        catch (e) { alert('Not a facts record: ' + e.message); }
    };
}

// --- Start ----------------------------------------------------------------------

for (const screen of [reading, backup, installing, wifiStart, provisioning]) TRANSIENT.add(screen);

$('savelog').onclick = () => download(`bitbang-install-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
    new Blob([$('log').textContent], { type: 'text/plain' }));

try {
    S.catalog = await (await fetch(CATALOG_URL)).json();
} catch (e) {
    $('main').replaceChildren(h('div.error', h('strong', 'Couldn\'t load the catalog. '),
        `Run ./check.sh to build ${CATALOG_URL}. (${e.message})`));
    throw e;
}
await devInit();
go(start);
