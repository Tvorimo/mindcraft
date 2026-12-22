import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    createSchematicOperationMemory,
    SCHEMATIC_OPERATION_MEMORY_MAX_BYTES,
    validateSchematicOperationRecord,
} from '../../src/agent/library/schematic/operation-memory.js';
import { createSchematicSiteMemory } from '../../src/agent/library/schematic/site-memory.js';

const record = Object.freeze({
    schemaVersion: 1,
    pack: 'example-pack',
    name: 'small-house',
    release: '1.21.6',
    format: 'sponge-v2',
    origin: Object.freeze({ x: -12, y: 64, z: 35 }),
    orientation: 'west',
    mode: 'clearing',
});

async function temporaryRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-operation-memory-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function warningSink() {
    const warnings = [];
    return { warnings, warn: (warning) => warnings.push(warning) };
}

test('explicit restart read returns the compact record and never runs it', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const identity = first.beginOperation();
    assert.equal(await first.update(identity, record), true);

    const persisted = await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(persisted)), [
        'schemaVersion', 'pack', 'name', 'release', 'format', 'origin', 'orientation', 'mode',
    ]);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.deepEqual((await restarted.read()).record, record);
});

test('removed balanced operation records are rejected', () => {
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'balanced' }), { kind: 'corrupt' });
});

test('finder options remain session-only and are invalidated on session loss', async (t) => {
    const root = await temporaryRoot(t);
    const journal = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const memory = createSchematicSiteMemory({ now: () => 123 });
    const identity = {
        pack: 'example-pack', name: 'small-house', release: '1.21.6', format: 'sponge-v2',
        orientation: 'west', worldKey: 'overworld:1.21.6', sourceIdentity: 'source-digest',
        attemptIdentity: Object.freeze({ world: {} }), sessionGeneration: 4,
    };
    const site = {
        plan: { origin: { x: -12, y: 64, z: 35 }, size: { x: 1, y: 1, z: 1 }, cells: [] },
        snapshots: [{ name: 'air', stateId: 0, properties: {}, position: { x: -12, y: 64, z: 35 } }],
    };
    const attempt = memory.beginDiscovery(identity);
    const record = memory.publishDiscovery(attempt, { candidates: [{
        origin: site.plan.origin, recommendedMode: 'delicate', summary: 'No preparation edits', stats: { reads: 1 },
        evaluation: { site },
    }] });

    assert.equal(record.createdAt, 123);
    assert.deepEqual(Object.keys(record), ['pack', 'name', 'release', 'format', 'orientation', 'createdAt', 'worldKey', 'candidates']);
    assert.deepEqual(Object.keys(record.candidates[0]), ['index', 'origin', 'recommendedMode', 'summary', 'stats']);
    assert.equal((await journal.read()).record, null, 'finding candidates does not write a continuation journal');
    memory.invalidateForSessionLoss();
    assert.equal(memory.getRecord(identity), null);
    assert.equal((await journal.read()).record, null, 'session loss does not convert candidates into durable work');
});

test('destructive and grading summaries retain only bounded normalized options', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    for (const mode of ['destructive', 'grading']) {
        const summarized = validateSchematicOperationRecord({ ...record, mode,
            gradingOptions: { gradingMaxCut: 0, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128 },
        });
        assert.equal(summarized.mode, mode);
        assert.deepEqual(summarized.gradingOptions,
            { gradingMaxCut: 0, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128 });
        const identity = memory.beginOperation();
        assert.equal(await memory.update(identity, summarized), true);
        assert.deepEqual((await memory.read()).record, summarized);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8'));
        assert.deepEqual(Object.keys(persisted).sort(), [...Object.keys(record), 'gradingOptions'].sort());
        assert.equal(Object.hasOwn(persisted, 'completedWork'), false);
        assert.equal(Object.hasOwn(persisted, 'consent'), false);
    }
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'destructive',
        gradingOptions: { gradingMaxCut: -1, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128 },
    }), { kind: 'corrupt' });
});

test('independent instances reread the latest shared record without reviving a stale generation', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const second = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const firstIdentity = first.beginOperation();
    assert.equal(await first.update(firstIdentity, record), true);
    assert.deepEqual((await first.read()).record, record);

    const latestRecord = { ...record, name: 'new-operation' };
    const latestIdentity = second.beginOperation();
    assert.equal(await second.update(latestIdentity, latestRecord), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);

    const latest = await first.read();
    assert.deepEqual(latest.record, latestRecord);
    assert.equal(latest.identity, latestIdentity);
    assert.equal(first.isCurrent(latest.identity), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8')), latestRecord);
});

test('a generation replaced during a journal read cannot select another generation record', async (t) => {
    const root = await temporaryRoot(t);
    const writer = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal(await writer.update(writer.beginOperation(), record), true);
    let started;
    let resume;
    const readStarted = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    let delayed = true;
    const filesystem = { ...fs, async lstat(target) {
        if (delayed && target === root) {
            delayed = false;
            started();
            await gate;
        }
        return fs.lstat(target);
    } };
    const reader = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const reading = reader.read();
    await readStarted;
    const latest = writer.beginOperation();
    const publishing = writer.update(latest, { ...record, name: 'new-operation' });
    resume();
    assert.equal((await reading).record, null);
    assert.equal(await publishing, true);
    assert.equal((await reader.read()).record.name, 'new-operation');
});

test('a journal replaced between validation and removal is restored instead of deleted', async (t) => {
    const root = await temporaryRoot(t);
    let startMove;
    let resumeMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) {
            startMove();
            await moveGate;
        }
        return fs.rename(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const latest = { ...record, name: 'new-operation' };
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeMove();
    await deletion;
    assert.deepEqual((await memory.read()).record, latest);
});

test('restoring a raced selection never overwrites a still newer published journal', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    let resumeMove;
    let startMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    let resumeRestore;
    let startRestore;
    const restoreStarted = new Promise((resolve) => { startRestore = resolve; });
    const restoreGate = new Promise((resolve) => { resumeRestore = resolve; });
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) { startMove(); await moveGate; }
        return fs.rename(from, to);
    }, async link(from, to) {
        startRestore();
        await restoreGate;
        return fs.link(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify({ ...record, name: 'replacement-b' }));
    await fs.rename(incoming, journal);
    resumeMove();
    await restoreStarted;
    const latest = { ...record, name: 'replacement-c' };
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeRestore();
    assert.equal(await deletion, false);
    assert.deepEqual((await memory.read()).record, latest);
});

test('each explicit read validates externally replaced or removed journal data', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    assert.equal(await memory.update(memory.beginOperation(), record), true);
    assert.deepEqual((await memory.read()).record, record);

    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(journal, JSON.stringify({ ...record, name: 'external-operation' }));
    assert.equal((await memory.read()).record.name, 'external-operation');
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    assert.equal((await memory.read()).record, null);
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1));
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    const outside = path.join(root, 'outside.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.symlink(outside, journal);
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings.map(({ code }) => code), [
        'SCHEMATIC_MEMORY_CORRUPT', 'SCHEMATIC_MEMORY_UNSAFE', 'SCHEMATIC_MEMORY_ABSENT',
    ]);
});

test('unsupported schema and malformed content disable memory with one deterministic warning', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_CORRUPT',
        message: 'Remembered schematic operation is invalid; continuation is unavailable.',
    }]);
});

test('oversized journal is rejected before an unbounded read', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1, 0x20));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('malformed UTF-8 and JSON are rejected as corrupt memory', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.from([0x7b, 0xff, 0x7d]));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('symlinked journal paths are rejected without following the link', async (t) => {
    const root = await temporaryRoot(t);
    const outside = path.join(root, 'outside.json');
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.mkdir(path.dirname(journal));
    await fs.symlink(outside, journal);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_UNSAFE');
    assert.equal(await fs.readFile(outside, 'utf8'), JSON.stringify(record));
});

test('stale updates and deletes cannot replace or remove a newer operation', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = memory.beginOperation();
    const staleUpdate = memory.update(stale, { ...record, name: 'old-operation' });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const latest = secondWriter.beginOperation();
    const latestUpdate = secondWriter.update(latest, { ...record, name: 'new-operation' });

    assert.equal(await staleUpdate, false);
    assert.equal(await latestUpdate, true);
    assert.equal(await memory.delete(stale), false);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'new-operation');
});

test('a generation claimed during atomic publication invalidates the in-flight stale write', async (t) => {
    const root = await temporaryRoot(t);
    let startRename;
    let allowRename;
    const renameStarted = new Promise((resolve) => { startRename = resolve; });
    const renameGate = new Promise((resolve) => { allowRename = resolve; });
    const delayedFilesystem = {
        ...fs,
        rename: async (from, to) => {
            startRename();
            await renameGate;
            await fs.rename(from, to);
        },
    };
    const firstWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem: delayedFilesystem });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = firstWriter.beginOperation();
    const staleWrite = firstWriter.update(stale, { ...record, name: 'stale-during-rename' });
    await renameStarted;
    const latest = secondWriter.beginOperation();
    allowRename();

    assert.equal(await staleWrite, false);
    assert.equal(await fs.stat(path.join(root, 'tmp', 'last_schematic_op.json')).then(() => true, () => false), false);
    assert.equal(await secondWriter.update(latest, { ...record, name: 'latest-operation' }), true);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'latest-operation');
});

test('write failures report deterministic memory-unavailable warnings', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const failingFilesystem = {
        ...fs,
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        rename: async () => { throw Object.assign(new Error('private OS detail'), { code: 'EIO' }); },
    };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn, filesystem: failingFilesystem });
    const identity = memory.beginOperation();

    assert.equal(await memory.update(identity, record), false);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_WRITE_FAILED',
        message: 'Remembered schematic operation could not be saved; memory is unavailable.',
    }]);
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
});

test('missing journal warns once while leaving ordinary operation writes available', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    const missing = await memory.read();
    assert.equal(missing.record, null);
    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_ABSENT');
    assert.equal(await memory.update(memory.beginOperation(), record), true);
});
