import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'cave_air', 'stone', 'short_grass', 'dirt', 'chest'].map((name, stateId) =>
    [name, { name, stateId }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
};

function block(name) {
    const definition = definitions[name];
    if (!definition) return null;
    return { name, stateId: definition.stateId, diggable: true,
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
    f.world.set('1,64,0', block('cave_air'));
    f.world.set('2,64,0', block('stone'));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {} });

    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'delicate');
    assert.deepEqual(result.origin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(f.placed, [0]);
    assert.deepEqual(f.digs, []);
    assert.ok(f.reads.every((coordinate) => ['0,64,0', '1,64,0', '2,64,0'].includes(coordinate)));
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

test('raise dispatch fails closed before inspection or mutation until its planner exists', async () => {
    const f = fixture(['stone']);

    assert.throws(() => executeSchematic(f.bot, f.schematic, {
        ...f.common, config: {}, clearSite: true, placementOptions: { mode: 'raise' },
    }), { code: 'SCHEMATIC_RAISE_NOT_ENABLED' });

    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.digs, []);
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.cleanupReasons, []);
});
