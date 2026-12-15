// Matching: from a facts record and the catalog to what the page offers
// (bitbang-docs web-installer.md, *The catalog*, *Matching*). The page and the
// tests both use this module, so it has no DOM and no I/O: it takes the
// parsed catalog.json and a facts record and returns plain data.
//
// It is meant to stay this small. Anything more conditional than a board's
// match, a program's needs and a build's few requirements is a change to the
// flow, made in code, not a rule in the data.
//
// Every fact may be null, and null means "don't know", never "no".

// Refusals before anything is offered (*The flow*, step 3, and *Refusing*).
// Returns null, or { code, ... } for the page to explain.
export function blocker(catalog, facts) {
    const sec = facts.security || {};
    if (sec.secure_boot || sec.flash_encryption) return { code: 'locked' };

    const jedec = facts.flash && facts.flash.jedec;
    if (jedec === '000000' || jedec === 'ffffff') return { code: 'flash_dead' };

    const supported = supportedChips(catalog);
    if (facts.chip && !supported.includes(facts.chip)) {
        return { code: 'chip_unsupported', chip: chipName(catalog, facts.chip),
                 supported: supported.map((c) => chipName(catalog, c)) };
    }

    const mb = flashMb(facts);
    if (mb !== null && table(catalog, facts) === null) {
        return { code: 'flash_small', mb };
    }

    // Every program needs PSRAM, and every board that gets this far must be
    // offered one: a board that can run nothing is refused here, with the
    // reason, rather than picked and then shown an empty list.
    const p = facts.psram;
    if (p && p.known && p.mb === 0) return { code: 'no_psram' };
    if (facts.chip && !catalog.programs.some((pr) => pr.status === 'active'
            && Object.values(pr.builds).some((b) => fits(b, facts)))) {
        return { code: 'no_build', chip: chipName(catalog, facts.chip), psram_mode: (p && p.mode) || null };
    }
    return null;
}

// Chip families any program has a build for, in catalog order.
export function supportedChips(catalog) {
    const has = new Set(catalog.programs.flatMap((p) => Object.values(p.builds).map((b) => b.chip)));
    return Object.keys(catalog.chips).filter((c) => has.has(c));
}

export function chipName(catalog, chip) {
    return (catalog.chips[chip] && catalog.chips[chip].name) || chip;
}

// The flash size to plan with. Relabeled flash that reads the same at 0 and
// at half its reported size is taken to be half (*The facts record*).
export function flashMb(facts) {
    const f = facts.flash;
    if (!f || typeof f.mb !== 'number') return null;
    return f.aliased ? f.mb / 2 : f.mb;
}

// The chip revision as [major, minor], or null. Read from the description
// first: some records (the first fixtures) carry esptool-js's bare major
// number in `revision`.
export function revision(facts) {
    const d = typeof facts.description === 'string'
        && facts.description.match(/revision v?(\d+)(?:\.(\d+))?/);
    if (d) return [Number(d[1]), Number(d[2] || 0)];
    const r = typeof facts.revision === 'string' && facts.revision.match(/^v(\d+)\.(\d+)$/);
    if (r) return [Number(r[1]), Number(r[2])];
    return null;
}

// The table an install writes: the largest whose flash size the board has
// (16 MB boards get ota_8mb for now). Null for flash too small for any, or
// unknown flash.
export function table(catalog, facts) {
    const mb = flashMb(facts);
    if (mb === null) return null;
    let best = null;
    for (const [id, t] of Object.entries(catalog.tables)) {
        if (t.flash_mb <= mb && (best === null || t.flash_mb > catalog.tables[best].flash_mb)) best = id;
    }
    return best;
}

// The installed partition table, by name, when it is one of ours. Labels,
// offsets and sizes must all agree.
export function installedTable(catalog, facts) {
    const parts = facts.existing && facts.existing.partitions;
    if (!Array.isArray(parts)) return null;
    for (const [id, t] of Object.entries(catalog.tables)) {
        if (t.partitions.length === parts.length && t.partitions.every((p, i) =>
            p.label === parts[i].label && Number(p.offset) === parts[i].offset
            && Number(p.size) === parts[i].size)) return id;
    }
    return null;
}

// Boards whose match agrees with the facts, sorted by id, then the generic
// board for the chip family. A board is a candidate only for a chip the
// catalog supports.
export function candidates(catalog, facts) {
    if (!facts.chip || !supportedChips(catalog).includes(facts.chip)) return [];
    const mb = flashMb(facts);
    const psram = facts.psram && typeof facts.psram.mb === 'number' ? facts.psram.mb : null;
    const agree = (want, got) => want === undefined || got === null || want === got;
    const named = catalog.boards
        .filter((b) => b.match.chip === facts.chip
            && agree(b.match.flash_mb, mb)
            && agree(b.match.psram_mb, psram))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return [...named, generic(catalog, facts.chip)];
}

// The generic board, for a board the catalog doesn't list: no pins and no
// profile. It has PSRAM, as its name says -- bitBang needs it, and a board
// known to have none never gets this far (blocker) -- so it's offered every
// program that needs nothing board-specific.
export function generic(catalog, chip) {
    return {
        id: `generic-${chip}`,
        name: `Generic ${chipName(catalog, chip)} with PSRAM`,
        generic: true, status: 'active', tested: null, photo: null,
        match: { chip }, has: ['psram'], profile: {}, questions: [],
        recommended: null, buy: {},
    };
}

// What the board can do: its has, less what a no to one of its questions
// removes, and with psram settled by the facts when they know it. answers
// maps question id to true or false; an unanswered question counts as yes.
export function capabilities(board, facts, answers = {}) {
    const has = new Set(board.has);
    for (const q of board.questions) {
        if (answers[q.id] === false) q.if_no.remove.forEach((c) => has.delete(c));
    }
    const p = facts.psram;
    if (p && p.known && typeof p.mb === 'number') {
        if (p.mb > 0) has.add('psram');
        else has.delete('psram');
    }
    return has;
}

// A program's build for a board: the one made for that board if there is
// one, else the one for its chip -- an image for one board never goes on
// another, and an image for a chip goes on any board of it. Then only if it
// fits (below). Null when there is none, or it doesn't fit.
export function buildFor(program, board, facts) {
    const b = program.builds[board.id] || program.builds[facts.chip];
    return b && fits(b, facts) ? b : null;
}

// Whether a build can go on the chip in hand: it's that chip, the flash is
// big enough, and the chip revision and PSRAM mode are ones it was built for.
// Unknown facts agree.
export function fits(b, facts) {
    if (facts.chip && b.chip !== facts.chip) return false;
    const mb = flashMb(facts);
    if (mb !== null && mb < b.min_flash_mb) return false;
    if (b.min_revision) {
        const have = revision(facts);
        const [maj, min] = b.min_revision.slice(1).split('.').map(Number);
        if (have && (have[0] < maj || (have[0] === maj && have[1] < min))) return false;
    }
    const mode = facts.psram && facts.psram.mode;
    if (b.psram_mode && mode && mode !== b.psram_mode) return false;
    return true;
}

// The programs offered for a board, highest rank first, ties by id.
export function programs(catalog, board, facts, answers = {}) {
    const has = capabilities(board, facts, answers);
    return catalog.programs
        .filter((p) => p.status === 'active'
            && p.needs.every((n) => has.has(n))
            && buildFor(p, board, facts))
        .sort((a, b) => b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// The preselected program: the board's recommendation if it is offered, else
// the highest rank. Null when nothing is offered.
export function defaultProgram(board, offered) {
    return offered.find((p) => p.id === board.recommended) || offered[0] || null;
}

// Whether the board runs bitBang: the board read's guess from the project
// name (device.js), or a project name some program in the catalog lists.
// The read's guess alone missed the examples once they lost their bitbang_
// prefix (camera, waveforms): only the catalog knows every name.
export function isBitbang(catalog, ex) {
    if (!ex || !ex.project) return false;
    return ex.kind === 'bitbang'
        || (ex.kind === 'other' && catalog.programs.some((p) => p.projects.includes(ex.project)));
}

// The program now on the board, from its app description's project name, and
// where an update goes: the end of its replaced_by chain.
export function installed(catalog, facts) {
    const ex = facts.existing;
    if (!isBitbang(catalog, ex)) return null;
    const program = catalog.programs.find((p) => p.projects.includes(ex.project));
    if (!program) return { project: ex.project, program: null, successor: null };
    return { project: ex.project, program: program.id, successor: successor(catalog, program.id) };
}

// Follows replaced_by to its end. The build step rejects cycles; the guard
// here only keeps a bad catalog from hanging the page.
export function successor(catalog, id) {
    const byId = new Map(catalog.programs.map((p) => [p.id, p]));
    const seen = new Set();
    let p = byId.get(id);
    while (p && p.replaced_by && !seen.has(p.id)) {
        seen.add(p.id);
        p = byId.get(p.replaced_by);
    }
    return p ? p.id : null;
}

// Everything the page needs after detection, in one record. For an update,
// `preselect` is the installed program's successor when the chosen board is
// offered it, else the default.
export function plan(catalog, facts, answers = {}) {
    const block = blocker(catalog, facts);
    const inst = installed(catalog, facts);
    const out = {
        block,
        table: table(catalog, facts),
        installed_table: installedTable(catalog, facts),
        installed: inst,
        candidates: [],
    };
    if (block) return out;
    for (const board of candidates(catalog, facts)) {
        const offered = programs(catalog, board, facts, answers);
        const def = defaultProgram(board, offered);
        const update = inst && inst.successor && offered.find((p) => p.id === inst.successor);
        out.candidates.push({
            board: board.id,
            programs: offered.map((p) => p.id),
            default: def ? def.id : null,
            preselect: update ? update.id : def ? def.id : null,
        });
    }
    return out;
}
