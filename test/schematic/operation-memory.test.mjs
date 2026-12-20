import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    createSchematicOperationMemory,
    SCHEMATIC_OPERATION_MEMORY_MAX_BYTES,
} from '../../src/agent/library/schematic/operation-memory.js';

const record = Object.freeze({
    schemaVersion: 1,
    pack: 'example-pack',
    name: 'small-house',
    release: '1.21.6',
    format: 'sponge-v2',
    origin: Object.freeze({ x: -12, y: 64, z: 35 }),
    orientation: 'west',
    mode: 'balanced',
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
