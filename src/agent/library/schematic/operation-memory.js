import { constants as fsConstants } from 'node:fs';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { TextDecoder } from 'node:util';

export const SCHEMATIC_OPERATION_MEMORY_MAX_BYTES = 4096;

const RECORD_KEYS = ['schemaVersion', 'pack', 'name', 'release', 'format', 'origin', 'orientation', 'mode'];
const ORIGIN_KEYS = ['x', 'y', 'z'];
const ORIENTATIONS = new Set(['north', 'east', 'south', 'west']);
const MODES = new Set(['delicate', 'balanced', 'raise']);
const runtimeStates = new Map();
const WARNING_DETAILS = Object.freeze({
    absent: Object.freeze({ code: 'SCHEMATIC_MEMORY_ABSENT', message: 'No remembered schematic operation is available.' }),
    corrupt: Object.freeze({ code: 'SCHEMATIC_MEMORY_CORRUPT', message: 'Remembered schematic operation is invalid; continuation is unavailable.' }),
    unsafe: Object.freeze({ code: 'SCHEMATIC_MEMORY_UNSAFE', message: 'Remembered schematic operation path is unsafe; continuation is unavailable.' }),
    unavailable: Object.freeze({ code: 'SCHEMATIC_MEMORY_UNAVAILABLE', message: 'Remembered schematic operation could not be read; continuation is unavailable.' }),
    write: Object.freeze({ code: 'SCHEMATIC_MEMORY_WRITE_FAILED', message: 'Remembered schematic operation could not be saved; memory is unavailable.' }),
});

function memoryError(kind) {
    return Object.assign(new Error(kind), { kind });
}

function ownPlainData(value, expectedKeys, kind = 'corrupt') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw memoryError(kind);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw memoryError(kind);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== expectedKeys.length || keys.some((key) => typeof key !== 'string' || !expectedKeys.includes(key))) {
        throw memoryError(kind);
    }
    for (const key of expectedKeys) {
        const descriptor = descriptors[key];
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw memoryError(kind);
    }
    return descriptors;
}

function boundedLabel(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength
        && ![...value].some((character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127);
}

/** Return a frozen copy of the deliberately small persisted operation contract. */
export function validateSchematicOperationRecord(value) {
    const descriptors = ownPlainData(value, RECORD_KEYS);
    const field = (key) => descriptors[key].value;
    if (field('schemaVersion') !== 1 || !boundedLabel(field('pack'), 128)
        || !boundedLabel(field('name'), 128) || !boundedLabel(field('release'), 32)
        || !boundedLabel(field('format'), 24) || !ORIENTATIONS.has(field('orientation'))
        || !MODES.has(field('mode'))) throw memoryError('corrupt');

    const originDescriptors = ownPlainData(field('origin'), ORIGIN_KEYS);
    const origin = {};
    for (const axis of ORIGIN_KEYS) {
        const coordinate = originDescriptors[axis].value;
        if (!Number.isSafeInteger(coordinate)) throw memoryError('corrupt');
        origin[axis] = coordinate;
    }

    const record = {};
    for (const key of RECORD_KEYS) record[key] = key === 'origin' ? Object.freeze(origin) : field(key);
    const encoded = JSON.stringify(record);
    if (Buffer.byteLength(encoded, 'utf8') > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');
    return Object.freeze(record);
}

/**
 * Create explicit, process-local IO for the one ignored tmp/ journal. Nothing is read
 * until read() is called; operation identities never enter the persisted record.
 */
export function createSchematicOperationMemory({
    rootDir = process.cwd(),
    warn = (warning) => console.warn(`[${warning.code}] ${warning.message}`),
    filesystem = fs,
} = {}) {
    if (typeof rootDir !== 'string' || typeof warn !== 'function' || !filesystem) {
        throw new TypeError('rootDir, warning callback, and filesystem are required');
    }
    const root = path.resolve(rootDir);
    const directory = path.join(root, 'tmp');
    const journal = path.join(directory, 'last_schematic_op.json');
    let state = runtimeStates.get(journal);
    if (!state) {
        state = { generation: 0, currentIdentity: null, queue: Promise.resolve() };
        runtimeStates.set(journal, state);
    }
    const warned = new Set();
    let loaded = false;
    let loadedRecord = null;

    function report(kind) {
        const warning = WARNING_DETAILS[kind] ?? WARNING_DETAILS.unavailable;
        if (warned.has(warning.code)) return;
        warned.add(warning.code);
        try { warn(warning); } catch { /* Logging must not change journal semantics. */ }
    }

    function serialize(action) {
        const result = state.queue.then(action, action);
        state.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    function identity() {
        return state.currentIdentity ??= Object.freeze({ generation: ++state.generation });
    }

    async function safeDirectory(create) {
        const rootStat = await filesystem.lstat(root);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw memoryError('unsafe');
        let directoryStat;
        try {
            directoryStat = await filesystem.lstat(directory);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (!create) return null;
            await filesystem.mkdir(directory, { mode: 0o700 });
            directoryStat = await filesystem.lstat(directory);
        }
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw memoryError('unsafe');
        const rootReal = await filesystem.realpath(root);
        const directoryReal = await filesystem.realpath(directory);
        if (directoryReal !== path.join(rootReal, 'tmp')) throw memoryError('unsafe');
        return Object.freeze({ dev: directoryStat.dev, ino: directoryStat.ino });
    }

    async function assertSameDirectory(snapshot) {
        const current = await safeDirectory(false);
        if (!current || current.dev !== snapshot.dev || current.ino !== snapshot.ino) throw memoryError('unsafe');
    }

    async function safeJournalStat() {
        let stat;
        try {
            stat = await filesystem.lstat(journal);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) throw memoryError('unsafe');
        return stat;
    }

    async function readRecord() {
        const dirSnapshot = await safeDirectory(false);
        if (!dirSnapshot) return null;
        const before = await safeJournalStat();
        if (!before) return null;
        if (before.size > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');

        let handle;
        try {
            const noFollow = fsConstants.O_NOFOLLOW ?? 0;
            handle = await filesystem.open(journal, fsConstants.O_RDONLY | noFollow);
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw memoryError('unsafe');
            if (opened.size > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');
            const buffer = Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
                if (bytesRead === 0) break;
                length += bytesRead;
            }
            if (length > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');
            await assertSameDirectory(dirSnapshot);
            const after = await safeJournalStat();
            if (!after || after.dev !== opened.dev || after.ino !== opened.ino) throw memoryError('unsafe');
            let parsed;
            try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))); }
            catch { throw memoryError('corrupt'); }
            return validateSchematicOperationRecord(parsed);
        } finally {
            await handle?.close();
        }
    }

    async function assertReplaceableJournal() {
        await safeJournalStat();
    }

    async function publish(token, record) {
        const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
        if (bytes.length > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');
        const dirSnapshot = await safeDirectory(true);
        await assertReplaceableJournal();
        const temporary = path.join(directory, `.last_schematic_op.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
        let handle;
        let temporaryStat;
        try {
            handle = await filesystem.open(temporary, 'wx', 0o600);
            await handle.writeFile(bytes);
            await handle.sync();
            temporaryStat = await handle.stat();
            await handle.close();
            handle = null;
            if (token !== state.currentIdentity) return false;
            await assertSameDirectory(dirSnapshot);
            await assertReplaceableJournal();
            if (token !== state.currentIdentity) return false;
            await filesystem.rename(temporary, journal);
            if (token !== state.currentIdentity) {
                const published = await safeJournalStat();
                if (published?.dev === temporaryStat.dev && published.ino === temporaryStat.ino) {
                    await filesystem.unlink(journal);
                }
                return false;
            }
            loaded = true;
            loadedRecord = record;
            return true;
        } finally {
            await handle?.close().catch(() => {});
            await filesystem.unlink(temporary).catch((error) => {
                if (error.code !== 'ENOENT') throw error;
            });
        }
    }

    async function remove(token) {
        const dirSnapshot = await safeDirectory(false);
        if (!dirSnapshot) {
            loaded = true;
            loadedRecord = null;
            return true;
        }
        await assertSameDirectory(dirSnapshot);
        const stat = await safeJournalStat();
        if (token !== state.currentIdentity) return false;
        if (stat) await filesystem.unlink(journal);
        loaded = true;
        loadedRecord = null;
        return true;
    }

    return Object.freeze({
        /** Claim the current process-local generation before work can publish memory. */
        beginOperation() {
            state.currentIdentity = Object.freeze({ generation: ++state.generation });
            return state.currentIdentity;
        },

        /** Check whether an asynchronous explicit action still owns latest-operation memory. */
        isCurrent(operationIdentity) {
            return operationIdentity === state.currentIdentity;
        },

        /** Read the local journal at most once per instance; no startup read is implicit. */
        read() {
            const token = identity();
            return serialize(async () => {
                if (!loaded) {
                    try {
                        loadedRecord = await readRecord();
                        if (!loadedRecord) report('absent');
                    } catch (error) {
                        loadedRecord = null;
                        report(error.kind ?? (error.code === 'ENOENT' ? 'absent' : 'unavailable'));
                    }
                    loaded = true;
                }
                return Object.freeze({ record: loadedRecord, identity: token });
            });
        },

        /** Atomically publish only if this exact operation still owns latest memory. */
        update(operationIdentity, value) {
            const record = validateSchematicOperationRecord(value);
            return serialize(async () => {
                if (operationIdentity !== state.currentIdentity) return false;
                try { return await publish(operationIdentity, record); }
                catch (error) {
                    report(error.kind === 'unsafe' ? 'unsafe' : 'write');
                    return false;
                }
            });
        },

        /** Remove only the operation record still owned by this generation. */
        delete(operationIdentity) {
            return serialize(async () => {
                if (operationIdentity !== state.currentIdentity) return false;
                try { return await remove(operationIdentity); }
                catch (error) {
                    report(error.kind === 'unsafe' ? 'unsafe' : 'write');
                    return false;
                }
            });
        },
    });
}
