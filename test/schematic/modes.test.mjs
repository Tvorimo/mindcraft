import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { describeSchematicRecovery, executeBalancedSchematic, executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { assertSchematicEditDoesNotRemoveBotSupport, captureSchematicBlockState,
    isSafeDestructiveSiteCell, isSafeGradingSiteCell, isSchematicBotSupportPosition } from '../../src/agent/library/schematic/site-validation.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'cave_air', 'stone', 'short_grass', 'dirt', 'chest', 'water'].map((name, stateId) =>
    [name, { name, stateId, boundingBox: ['air', 'cave_air'].includes(name) ? 'empty' : 'block' }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
};

function block(name) {
    const definition = definitions[name];
    if (!definition) return null;
    return { name, stateId: definition.stateId, diggable: true, hardness: 1,
        boundingBox: ['air', 'cave_air'].includes(name) ? 'empty' : 'block', getProperties: () => ({}) };
}

function fixture(cells, initial = 'air') {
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
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block(initial);
    };
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 },
        size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: index, y: 64, z: 0 }, name,
            stateId: definitions[name].stateId, properties: {} })) };
    const placed = [];
    const digs = [];
    const cleanupReasons = [];
    const common = {
        Vec3Class: Vec3,
        placeCell: ({ cell }) => { placed.push(cell.index); world.set(key(cell.position), block(cell.name)); },
        digObstruction: ({ position }) => { digs.push(key(position)); world.set(key(position), block('air')); },
        cleanup: ({ reason }) => { cleanupReasons.push(reason); },
        now: () => 0,
        yieldControl: async () => {},
    };
    return { bot, schematic, world, reads, placed, digs, cleanupReasons, common };
}

test('default delicate execution stays at the fixed origin and preserves full-grid air', async () => {
    const f = fixture(['stone', 'air', 'stone']);
    f.world.set('0,63,0', block('stone'));
    f.world.set('1,64,0', block('cave_air'));
    f.world.set('2,64,0', block('stone'));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {} });

    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'delicate');
    assert.deepEqual(result.origin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(f.placed, [0]);
    assert.deepEqual(f.digs, []);
    assert.ok(f.reads.every((coordinate) => ['-1,64,0', '0,63,0', '0,64,0', '1,64,0', '2,64,0'].includes(coordinate)));
});

test('delicate rejects occupied mismatch at the requested site despite legacy clear intent', async () => {
    const f = fixture(['stone', 'stone']);
    f.world.set('1,64,0', block('short_grass'));

    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        ...f.common, config: {}, clearSite: true,
        placementOptions: { radius: 4 },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });

    assert.deepEqual(f.reads, ['0,64,0', '1,64,0']);
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('delicate rejects occupied cells where the full schematic grid expects air', async () => {
    const f = fixture(['air', 'stone']);
    f.world.set('0,64,0', block('chest'));

    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {} }),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('delicate refuses a later unsupported target before placing an earlier supported target', async () => {
    const f = fixture(['stone', 'air', 'stone']);
    f.world.set('0,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        ...f.common, config: {},
        placeCell: ({ cell }) => {
            const supported = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]]
                .some(([dx, dy, dz]) => f.bot.blockAt({ x: cell.position.x + dx, y: cell.position.y + dy,
                    z: cell.position.z + dz })?.boundingBox === 'block');
            if (!supported) throw new Error('no solid adjacent support');
            f.placed.push(cell.index);
            f.world.set(key(cell.position), block(cell.name));
        },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
    assert.equal(f.world.has('0,64,0'), false);
});

test('delicate preflight accepts support from an earlier planned full block', async () => {
    const f = fixture(['stone', 'stone', 'stone']);
    f.world.set('0,63,0', block('stone'));
    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {} });
    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed, [0, 1, 2]);
    assert.deepEqual(f.digs, []);
});

test('delicate cannot use a later planned block as support for the first placement', async () => {
    const f = fixture(['stone', 'stone']);
    f.world.set('1,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {} }),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('delicate can use an exact existing later cell as support without replacing it', async () => {
    const f = fixture(['stone', 'stone']);
    f.world.set('1,64,0', block('stone'));
    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {} });
    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed, [0]);
    assert.deepEqual(f.digs, []);
});

test('delicate does not simulate a non-full planned block as solid support', async () => {
    const f = fixture(['short_grass', 'stone']);
    const partial = { ...definitions.short_grass, boundingBox: 'empty' };
    f.bot.registry = { blocksByName: { ...registry.blocksByName, short_grass: partial },
        blocksByStateId: { ...registry.blocksByStateId, [partial.stateId]: partial } };
    f.world.set('0,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {} }),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('delicate freshly checks external support immediately before placement', async () => {
    const f = fixture(['stone']);
    f.world.set('0,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        onSiteSelected: () => { f.world.delete('0,63,0'); } }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('delicate stops before a later edit if its external support disappears', async () => {
    const f = fixture(['stone', 'air', 'stone']);
    f.world.set('0,63,0', block('stone'));
    f.world.set('2,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        settle: ({ cell }) => { if (cell.index === 0) f.world.delete('2,63,0'); } }),
    { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.placed, [0]);
    assert.deepEqual(f.digs, []);
});

test('delicate support preflight fails closed when its read budget is exhausted', async () => {
    const f = fixture(['stone']);
    f.world.set('0,63,0', block('stone'));
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, maxWorldReads: 1 }),
        { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('balanced dispatch keeps reviewed clearing behind complete preflight and exact snapshots', async () => {
    const f = fixture(['stone'], 'short_grass');
    const result = await executeSchematic(f.bot, f.schematic, {
        ...f.common,
        config: {},
        placementOptions: { mode: 'balanced', radius: 0 },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'balanced');
    assert.deepEqual(f.digs, ['0,64,0']);
    assert.deepEqual(f.placed, [0]);

    const protectedSite = fixture(['stone'], 'dirt');
    await assert.rejects(executeSchematic(protectedSite.bot, protectedSite.schematic, {
        ...protectedSite.common, config: {}, placementOptions: { mode: 'balanced', radius: 0 },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(protectedSite.digs, []);
    assert.deepEqual(protectedSite.placed, []);
});

test('balanced two-cell placement applies selected X or Z relocation exactly once', async (t) => {
    for (const scenario of [
        { name: 'negative X', extraBlock: null, origin: { x: -1, y: 64, z: 0 }, targets: ['-1,64,0', '0,64,0'] },
        { name: 'negative Z', extraBlock: '-1,64,0', origin: { x: 0, y: 64, z: -1 }, targets: ['0,64,-1', '1,64,-1'] },
    ]) {
        await t.test(scenario.name, async () => {
            const f = fixture(['stone', 'stone']);
            f.world.set('1,64,0', block('chest'));
            if (scenario.extraBlock) f.world.set(scenario.extraBlock, block('chest'));
            const writes = [];
            const settles = [];
            let readsAtSelection;
            const result = await executeSchematic(f.bot, f.schematic, {
                ...f.common, config: {},
                placementOptions: { mode: 'balanced', radius: 1, strategy: 'all', selection: 'first_valid' },
                onSiteSelected: () => { readsAtSelection = f.reads.length; },
                placeCell: ({ cell, position }) => {
                    assert.deepEqual(cell.position, position);
                    writes.push(key(position));
                    f.world.set(key(position), block(cell.name));
                },
                settle: ({ cell, position }) => {
                    assert.deepEqual(cell.position, position);
                    settles.push(key(position));
                },
            });
            assert.equal(result.status, 'completed');
            assert.deepEqual(result.origin, scenario.origin);
            assert.deepEqual(writes, scenario.targets);
            assert.deepEqual(settles, scenario.targets);
            assert.ok(f.reads.slice(readsAtSelection).every((position) => scenario.targets.includes(position)));
            assert.equal(f.world.get('1,64,0').name, 'chest');
        });
    }
});

test('balanced relocation clears, places and confirms only the selected footprint, including after recovery', async () => {
    const f = fixture(['stone', 'stone']);
    f.world.set('1,64,0', block('chest'));
    f.world.set('-1,64,0', block('short_grass'));
    const writes = [];
    const confirmations = [];
    let selected;
    const execution = {
        ...f.common,
        config: {},
        placementOptions: { mode: 'balanced', radius: 1, strategy: 'all', selection: 'first_valid' },
        onSiteSelected: ({ origin }) => { selected = origin; },
        digObstruction: ({ cell, position }) => {
            assert.deepEqual(cell.position, position);
            writes.push(['dig', key(position)]);
            f.world.set(key(position), block('air'));
        },
        placeCell: ({ cell, position }) => {
            assert.deepEqual(cell.position, position);
            writes.push(['place', key(position)]);
            f.world.set(key(position), block(cell.name));
        },
        settle: ({ cell, position }) => {
            assert.deepEqual(cell.position, position);
            confirmations.push(key(position));
            if (confirmations.length === 1) f.bot.interrupt_code = true;
        },
        isTemporaryInterruption: () => true,
    };

    const interrupted = await executeSchematic(f.bot, f.schematic, execution);
    assert.equal(interrupted.status, 'interrupted');
    assert.deepEqual(selected, { x: -1, y: 64, z: 0 });
    assert.deepEqual(interrupted.origin, selected);
    assert.deepEqual(describeSchematicRecovery(interrupted.recovery).origin, selected);
    assert.deepEqual(interrupted.completedWork, [0]);
    f.bot.interrupt_code = false;
    const result = await executeSchematic(f.bot, f.schematic, { ...execution, recovery: interrupted.recovery });

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.origin, selected);
    assert.deepEqual(result.completedWork, [0, 1]);
    assert.deepEqual(writes, [['dig', '-1,64,0'], ['place', '-1,64,0'], ['place', '0,64,0']]);
    assert.deepEqual(confirmations, ['-1,64,0', '0,64,0']);
    assert.equal(f.world.get('1,64,0').name, 'chest');
    assert.equal(f.world.has('-2,64,0'), false);
});

test('balanced relocation reports the selected obstruction position for consent', async () => {
    const f = fixture(['stone', 'stone']);
    f.world.set('1,64,0', block('chest'));
    f.world.set('-1,64,0', block('short_grass'));
    let reviewed;
    const result = await executeBalancedSchematic(f.bot, f.schematic, {
        ...f.common,
        planOptions: { radius: 1, strategy: 'all' },
        requestClearConsent: ({ obstructions }) => { reviewed = obstructions; return true; },
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(reviewed.map(({ position }) => key(position)), ['-1,64,0']);
    assert.deepEqual(f.digs, ['-1,64,0']);
    assert.equal(f.world.get('1,64,0').name, 'chest');
});

test('raise dispatch fails closed before inspection or mutation until its planner exists', () => {
    const f = fixture(['stone']);

    assert.throws(() => executeSchematic(f.bot, f.schematic, {
        ...f.common, config: {}, clearSite: true, placementOptions: { mode: 'raise' },
    }), { code: 'SCHEMATIC_RAISE_NOT_ENABLED' });

    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.digs, []);
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.cleanupReasons, []);
});

test('destructive and grading dispatch reach their safety preflights without unsafe mutations', async () => {
    const destructive = fixture(['stone']);
    destructive.bot.entity.position = { x: 50, y: 70, z: 50 };
    destructive.world.set('50,69,50', block('stone'));
    const result = await executeSchematic(destructive.bot, destructive.schematic, {
        ...destructive.common, config: {}, placementOptions: { mode: 'destructive' },
        validateDigTool: () => true,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'destructive');
    assert.deepEqual(destructive.placed, [0]);

    const grading = fixture(['stone']);
    await assert.rejects(executeSchematic(grading.bot, grading.schematic, {
        ...grading.common, config: {}, placementOptions: { mode: 'grading' }, clearSite: true,
    }), (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /footing/i.test(error.message));
    assert.deepEqual(grading.reads, []);
    assert.deepEqual(grading.digs, []);
    assert.deepEqual(grading.placed, []);
    assert.deepEqual(grading.cleanupReasons, ['SCHEMATIC_SITE_UNSAFE']);
});

test('new site classifiers keep destructive and grading permissions separate and fail closed on hazards', () => {
    const f = fixture(['stone']);
    f.bot.entity.position = { x: 50, y: 100, z: 50 };
    const safe = captureSchematicBlockState(f.bot, block('stone'), { x: 5, y: 64, z: 5 });
    assert.equal(isSafeDestructiveSiteCell(safe, { bot: f.bot }), true);
    assert.equal(isSafeGradingSiteCell(safe, { bot: f.bot, naturalContext: true, continuousSupport: true }), false,
        'material identity without registry-tag evidence is not proof of natural terrain');

    const taggedDefinition = { ...definitions.stone, tags: ['minecraft:base_stone_overworld'] };
    f.bot.registry = {
        blocksByName: { ...definitions, stone: taggedDefinition },
        blocksByStateId: { ...registry.blocksByStateId, [taggedDefinition.stateId]: taggedDefinition },
    };
    const tagged = captureSchematicBlockState(f.bot, block('stone'), { x: 5, y: 64, z: 5 });
    assert.equal(isSafeGradingSiteCell(tagged, { bot: f.bot, naturalContext: true, continuousSupport: true }), true);
    assert.equal(isSafeGradingSiteCell(tagged, { bot: f.bot, naturalContext: false, continuousSupport: true }), false);
    assert.equal(isSafeGradingSiteCell(tagged, { bot: f.bot, naturalContext: true, continuousSupport: false }), false);

    for (const name of ['chest', 'water']) {
        const hazard = captureSchematicBlockState(f.bot, block(name), { x: 5, y: 64, z: 5 });
        assert.equal(isSafeDestructiveSiteCell(hazard, { bot: f.bot }), false, `${name} remains protected`);
        assert.equal(isSafeGradingSiteCell(hazard, { bot: f.bot, naturalContext: true, continuousSupport: true }), false);
    }
    const taggedHazardDefinition = { ...definitions.stone, tags: ['minecraft:hazardous'] };
    f.bot.registry = {
        blocksByName: { ...definitions, stone: taggedHazardDefinition },
        blocksByStateId: { ...registry.blocksByStateId, [taggedHazardDefinition.stateId]: taggedHazardDefinition },
    };
    const taggedHazard = captureSchematicBlockState(f.bot, block('stone'), { x: 5, y: 64, z: 5 });
    assert.equal(isSafeDestructiveSiteCell(taggedHazard, { bot: f.bot }), false);

    const unbreakable = { ...safe, hardness: -1 };
    const waterlogged = { ...safe, properties: Object.freeze({ waterlogged: true }) };
    assert.equal(isSafeDestructiveSiteCell(unbreakable, { bot: f.bot }), false);
    assert.equal(isSafeGradingSiteCell(unbreakable, { bot: f.bot, naturalContext: true, continuousSupport: true }), false);
    assert.equal(isSafeDestructiveSiteCell(waterlogged, { bot: f.bot }), false);
    assert.equal(isSafeGradingSiteCell(waterlogged, { bot: f.bot, naturalContext: true, continuousSupport: true }), false);
    const attached = { ...safe, attached: '[{"id":"test"},null,null,null]' };
    assert.equal(isSafeDestructiveSiteCell(attached, { bot: f.bot }), false);
    assert.equal(isSafeGradingSiteCell(attached, { bot: f.bot, naturalContext: true, continuousSupport: true }), false);
});

test('new site policies protect bot footing and require verifiable live coordinates', () => {
    const f = fixture(['stone']);
    f.bot.entity.position = { x: 2.4, y: 65, z: -1.2 };
    const foot = { x: 2, y: 64, z: -2 };
    const other = { x: 2, y: 63, z: -2 };
    assert.equal(isSchematicBotSupportPosition(f.bot, foot), true);
    assert.equal(isSchematicBotSupportPosition(f.bot, other), false);
    assert.throws(() => assertSchematicEditDoesNotRemoveBotSupport(f.bot, foot),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(assertSchematicEditDoesNotRemoveBotSupport(f.bot, other), true);
    assert.equal(isSafeDestructiveSiteCell(captureSchematicBlockState(f.bot, block('stone'), foot),
        { bot: f.bot, position: foot }), false);
    assert.equal(isSafeGradingSiteCell(captureSchematicBlockState(f.bot, block('stone'), foot),
        { bot: f.bot, position: foot, naturalContext: true, continuousSupport: true }), false);
    assert.equal(isSchematicBotSupportPosition({}, foot), null);
    assert.throws(() => assertSchematicEditDoesNotRemoveBotSupport({}, foot),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
});
