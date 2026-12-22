import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers';
import { cancelSchematicExecution, describeSchematicRecovery, executeSchematic } from '../../src/agent/library/schematic/executor.js';

function executeClearingForTest(bot, schematic, options) {
    return executeSchematic(bot, schematic, { ...options, config: {},
        placementOptions: { mode: 'clearing', radius: 0, threshold: 9 } });
}

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'chest', 'unknown'].map((name, stateId) =>
    [name, { name, stateId, boundingBox: name === 'air' ? 'empty' : 'block' }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
};

function block(name) {
    const definition = definitions[name];
    if (!definition) return null;
    return { name, stateId: definition.stateId, diggable: true, hardness: 1, boundingBox: name === 'air' ? 'empty' : 'block',
        getProperties: () => ({}) };
}

function fixture(count = 2, initial = 'air') {
    const world = new Map();
    const reads = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = {};
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.blockAt = (position) => { reads.push(key(position)); return world.get(key(position)) ?? block(initial); };
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: count, y: 1, z: 1 },
        cells: Array.from({ length: count }, (_, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name: 'stone', stateId: definitions.stone.stateId, properties: {} })) };
    const placed = [];
    const cleanupReasons = [];
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    const placeCell = async ({ cell }) => {
        placed.push(cell.index);
        world.set(key(cell.position), block(cell.name));
    };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    const cleanup = async ({ reason }) => { cleanupReasons.push(reason); };
    const common = { Vec3Class: Vec3, planOptions: { radius: 0, threshold: 9 }, placeCell, cleanup,
        now: () => 0, yieldControl: async () => {} };
    return { bot, schematic, world, reads, placed, cleanupReasons, common };
}

test('eligible interruption cleans first and resumes the same source/site with retained completed work', async () => {
    const f = fixture();
    let cleanupComplete = false;
    f.common.cleanup = async ({ reason }) => {
        await Promise.resolve();
        f.cleanupReasons.push(reason);
        cleanupComplete = true;
    };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async ({ bot, cell }) => {
        assert.equal(cleanupComplete, cell.index === 1);
        f.placed.push(cell.index);
        f.world.set(key(cell.position), block(cell.name));
        if (cell.index === 0) bot.interrupt_code = true;
    };
    const first = await executeClearingForTest(f.bot, f.schematic, { ...f.common,
        isTemporaryInterruption: () => true });
    assert.equal(first.status, 'interrupted');
    assert.deepEqual(first.completedWork, [0]);
    assert.equal(cleanupComplete, true);
    assert.deepEqual(describeSchematicRecovery(first.recovery).completedWork, [0]);
    assert.deepEqual(f.placed, [0]);

    f.bot.interrupt_code = false;
    const resumed = await executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: first.recovery });
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(resumed.completedWork, [0, 1]);
    assert.deepEqual(f.placed, [0, 1]);
    assert.deepEqual(f.cleanupReasons, ['SCHEMATIC_CLEAR_CANCELLED', 'completed']);
});

test('explicit cancellation and replacement invalidate pending recovery', async () => {
    for (const reason of ['explicit-stop', 'replacement']) {
        const f = fixture(1);
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        f.common.placeCell = async ({ bot, cell }) => {
            f.world.set(key(cell.position), block(cell.name));
            bot.interrupt_code = true;
        };
        const paused = await executeClearingForTest(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
        if (reason === 'explicit-stop') cancelSchematicExecution(f.bot, paused.recovery, reason);
        else {
            // A replacement must not silently clear an ongoing interruption.
            await assert.rejects(executeClearingForTest(f.bot, { ...f.schematic },
                { ...f.common, sourceIdentity: 'replacement-source' }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
            f.bot.interrupt_code = false;
            const replacement = await executeClearingForTest(f.bot, { ...f.schematic },
                { ...f.common, sourceIdentity: 'replacement-source' });
            assert.equal(replacement.status, 'completed');
        }
        f.bot.interrupt_code = false;
        await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: paused.recovery }),
            { code: 'SCHEMATIC_RECOVERY_INVALID' });
    }
});

test('death, disconnect and world/dimension transitions invalidate paused recovery', async (t) => {
    const transitions = [
        ['death', (bot) => bot.emit('death')],
        ['disconnect', (bot) => bot.emit('end')],
        ['respawn/world', (bot) => bot._client.emit('respawn')],
        ['world identity', (bot) => { bot.world = {}; }],
        ['dimension', (bot) => { bot.game.dimension = 'the_nether'; }],
    ];
    for (const [name, transition] of transitions) await t.test(name, async () => {
        const f = fixture(1);
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        f.common.placeCell = async ({ bot, cell }) => {
            f.world.set(key(cell.position), block(cell.name));
            bot.interrupt_code = true;
        };
        const paused = await executeClearingForTest(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
        transition(f.bot);
        f.bot.interrupt_code = false;
        await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: paused.recovery }),
            { code: 'SCHEMATIC_RECOVERY_INVALID' });
    });
});

test('one active builder operation is enforced and replacement cannot revive its work', async () => {
    const f = fixture(1);
    let resolvePlace;
    const pending = new Promise((resolve) => { resolvePlace = resolve; });
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async () => pending;
    const running = executeClearingForTest(f.bot, f.schematic, f.common);
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(executeClearingForTest(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_OPERATION_BUSY' });
    resolvePlace();
    await assert.rejects(running, { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
    assert.deepEqual(f.placed, []);
});

test('unsafe obstructions and unknown blocks fail closed without digging or placing', async () => {
    const chest = fixture(1, 'chest');
    let writes = 0;
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    chest.common.placeCell = async () => { writes++; };
    await assert.rejects(executeClearingForTest(chest.bot, chest.schematic, chest.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(writes, 0);

    const unloaded = fixture(1);
    unloaded.bot.blockAt = () => null;
    await assert.rejects(executeClearingForTest(unloaded.bot, unloaded.schematic, unloaded.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(writes, 0);
});

test('actual placement and cleanup failures are propagated', async () => {
    const buildFailure = new Error('place failed');
    const failedBuild = fixture(1);
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    failedBuild.common.placeCell = async () => { throw buildFailure; };
    await assert.rejects(executeClearingForTest(failedBuild.bot, failedBuild.schematic, failedBuild.common),
        (error) => error === buildFailure);

    const cleanupFailure = new Error('cleanup failed');
    const failedCleanup = fixture(1);
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    failedCleanup.common.cleanup = async () => { throw cleanupFailure; };
    await assert.rejects(executeClearingForTest(failedCleanup.bot, failedCleanup.schematic, failedCleanup.common),
        (error) => error === cleanupFailure);
});


test('resume freshly validates retained site and context before more edits', async (t) => {
    for (const change of ['site', 'source', 'options']) await t.test(change, async () => {
        const f = fixture();
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        f.common.placeCell = async ({ bot, cell }) => {
            f.placed.push(cell.index);
            f.world.set(key(cell.position), block(cell.name));
            bot.interrupt_code = true;
        };
        const paused = await executeClearingForTest(f.bot, f.schematic, { ...f.common,
            options: { rotation: 0 }, isTemporaryInterruption: () => true });
        f.bot.interrupt_code = false;
        if (change === 'site') f.world.set(key(f.schematic.cells[1].position), block('chest'));
        await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: paused.recovery,
            sourceIdentity: change === 'source' ? 'other-source' : f.schematic,
            options: { rotation: change === 'options' ? 90 : 0 } }),
        { code: change === 'site' ? 'SCHEMATIC_SITE_CHANGED' : 'SCHEMATIC_RECOVERY_INVALID' });
        assert.deepEqual(f.placed, [0]);
        assert.equal(describeSchematicRecovery(paused.recovery).invalidated, true);
    });
});

test('cancellation and world changes during cleanup cannot return recoverable work', async (t) => {
    for (const change of ['cancel', 'replacement', 'world', 'death', 'disconnect']) await t.test(change, async () => {
        const f = fixture(1);
        let releaseCleanup, cleanupStarted;
        const started = new Promise((resolve) => { cleanupStarted = resolve; });
        const pending = new Promise((resolve) => { releaseCleanup = resolve; });
        let handle;
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        f.common.placeCell = async ({ bot, cell }) => {
            f.world.set(key(cell.position), block(cell.name));
            bot.interrupt_code = true;
        };
        f.common.cleanup = async ({ recovery }) => { handle = recovery; cleanupStarted(); await pending; };
        const running = executeClearingForTest(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
        await started;
        if (change === 'cancel') cancelSchematicExecution(f.bot);
        else if (change === 'replacement') {
            await assert.rejects(executeClearingForTest(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_OPERATION_BUSY' });
        } else if (change === 'world') f.bot.world = {};
        else f.bot.emit(change === 'disconnect' ? 'end' : 'death');
        releaseCleanup();
        await assert.rejects(running, (error) => error instanceof AggregateError &&
            error.errors.some((entry) => entry.code === 'SCHEMATIC_RECOVERY_INVALID'));
        assert.equal(describeSchematicRecovery(handle).invalidated, true);
        f.bot.interrupt_code = false;
        await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: handle }),
            { code: 'SCHEMATIC_RECOVERY_INVALID' });
    });
});

test('a transient stop failure during cancellation is reported after cleanup', async () => {
    const f = fixture(1);
    let releasePlace;
    const pending = new Promise((resolve) => { releasePlace = resolve; });
    const stopFailure = new Error('initial stop failed');
    let stopCalls = 0;
    f.common.stop = () => { if (++stopCalls === 1) throw stopFailure; };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async () => pending;
    const running = executeClearingForTest(f.bot, f.schematic, f.common);
    await new Promise((resolve) => setImmediate(resolve));
    cancelSchematicExecution(f.bot);
    releasePlace();
    await assert.rejects(running, (error) => error instanceof AggregateError && error.errors.includes(stopFailure));
    assert.equal(stopCalls, 2);
    assert.deepEqual(f.cleanupReasons, ['explicit-stop']);
});


test('interrupted cleanup failure invalidates recovery and reports the actual error', async () => {
    const f = fixture(1);
    const cleanupFailure = new Error('interrupted cleanup failed');
    let handle;
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async ({ bot, cell }) => {
        f.world.set(key(cell.position), block(cell.name));
        bot.interrupt_code = true;
    };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.cleanup = async ({ recovery }) => { handle = recovery; throw cleanupFailure; };
    await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true }),
        (error) => error instanceof AggregateError && error.errors.includes(cleanupFailure) &&
            error.errors.some((entry) => entry.code === 'SCHEMATIC_CLEAR_CANCELLED'));
    assert.equal(describeSchematicRecovery(handle).invalidated, true);
    f.bot.interrupt_code = false;
    await assert.rejects(executeClearingForTest(f.bot, f.schematic, { ...f.common, recovery: handle }),
        { code: 'SCHEMATIC_RECOVERY_INVALID' });
});

test('delicate interruption cleans before recovery and resumes only the same fixed origin', async () => {
    const f = fixture(2);
    f.world.set('0,63,0', block('stone'));
    let cleanupComplete = false;
    f.common.cleanup = async ({ reason }) => {
        await Promise.resolve();
        f.cleanupReasons.push(reason);
        cleanupComplete = true;
    };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async ({ bot, cell }) => {
        assert.equal(cleanupComplete, cell.index === 1);
        f.placed.push(cell.index);
        f.world.set(key(cell.position), block(cell.name));
        if (cell.index === 0) bot.interrupt_code = true;
    };

    const interrupted = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        isTemporaryInterruption: () => true, clearSite: true });
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.mode, 'delicate');
    assert.deepEqual(interrupted.origin, f.schematic.origin);
    assert.equal(cleanupComplete, true);
    assert.deepEqual(f.placed, [0]);

    f.bot.interrupt_code = false;
    const resumed = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        recovery: interrupted.recovery, clearSite: true });
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(resumed.origin, f.schematic.origin);
    assert.deepEqual(resumed.completedWork, [0, 1]);
    assert.deepEqual(f.placed, [0, 1]);
    assert.deepEqual(f.cleanupReasons, ['SCHEMATIC_CLEAR_CANCELLED', 'completed']);
});

test('delicate cleanup failure invalidates recovery without leaving an active operation', async () => {
    const f = fixture(1);
    f.world.set('0,63,0', block('stone'));
    const cleanupFailure = new Error('delicate cleanup failed');
    let handle;
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async ({ bot, cell }) => {
        f.world.set(key(cell.position), block(cell.name));
        bot.interrupt_code = true;
    };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.cleanup = async ({ recovery }) => { handle = recovery; throw cleanupFailure; };

    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        isTemporaryInterruption: () => true }), (error) => error instanceof AggregateError &&
        error.errors.includes(cleanupFailure) && error.errors.some((entry) => entry.code === 'SCHEMATIC_CLEAR_CANCELLED'));
    assert.equal(describeSchematicRecovery(handle).invalidated, true);
    f.bot.interrupt_code = false;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, recovery: handle }),
        { code: 'SCHEMATIC_RECOVERY_INVALID' });

    const replacement = fixture(1);
    replacement.world.set('0,63,0', block('stone'));
    const result = await executeSchematic(replacement.bot, replacement.schematic, { ...replacement.common, config: {} });
    assert.equal(result.status, 'completed');
});

test('stop failures during pending cleanup remain reported', async () => {
    const f = fixture(1);
    const stopFailure = new Error('stop during cleanup failed');
    let releaseCleanup, cleanupStarted, calls = 0;
    const started = new Promise((resolve) => { cleanupStarted = resolve; });
    const pending = new Promise((resolve) => { releaseCleanup = resolve; });
    f.common.stop = () => { if (++calls === 2) throw stopFailure; };
    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
    f.common.placeCell = async ({ bot, cell }) => {
        f.world.set(key(cell.position), block(cell.name));
        bot.interrupt_code = true;
    };
    f.common.cleanup = async () => { cleanupStarted(); await pending; };
    const running = executeClearingForTest(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
    await started;
    cancelSchematicExecution(f.bot);
    releaseCleanup();
    await assert.rejects(running, (error) => error instanceof AggregateError && error.errors.includes(stopFailure));
});

test('destructive interruption records verified edits but requires a fresh preflight to continue', async () => {
    const f = fixture(2, 'air');
    f.bot.entity.position = { x: 10.5, y: 64, z: 10.5 };
    f.world.set('10,63,10', block('stone'));
    f.world.set('0,64,0', block('stone'));
    let handle;
    let readsBeforeRetry;
    const destructive = {
        ...f.common,
        destructiveIntent: true,
        validateDigTool: () => true,
        digObstruction: ({ bot, position }) => {
            f.world.set(key(position), block('air'));
            bot.interrupt_code = true;
        },
        cleanup: ({ recovery }) => { handle = recovery; },
        isTemporaryInterruption: () => true,
    };
    const interrupted = await executeSchematic(f.bot, f.schematic, { ...destructive, placementOptions: { mode: 'destructive' } });
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.recovery, null);
    assert.deepEqual(interrupted.editSummary, { completed: 1, uncertain: 0 });
    const journal = describeSchematicRecovery(handle).journal;
    assert.equal(journal.length, 1);
    assert.equal(journal[0].kind, 'dig');
    assert.equal(journal[0].outcome, 'completed');
    assert.deepEqual(journal[0].position, { x: 0, y: 64, z: 0 });

    f.bot.interrupt_code = false;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...destructive, placementOptions: { mode: 'destructive' },
        recovery: handle }), { code: 'SCHEMATIC_RECOVERY_INVALID' });
    readsBeforeRetry = f.reads.length;
    const resumed = await executeSchematic(f.bot, f.schematic, { ...f.common, destructiveIntent: true,
        validateDigTool: () => true, digObstruction: ({ position }) => f.world.set(key(position), block('air')),
        placeCell: ({ cell }) => { f.world.set(key(cell.position), block(cell.name)); },
        placementOptions: { mode: 'destructive' } });
    assert.equal(resumed.status, 'completed');
    assert.ok(f.reads.length > readsBeforeRetry, 'continuation starts with a fresh complete-volume preflight');
    assert.deepEqual([f.world.get('0,64,0').name, f.world.get('1,64,0').name], ['stone', 'stone']);
});
