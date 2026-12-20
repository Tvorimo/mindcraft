import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { planRaiseSchematicSite, raisePlannerLimits, revalidateRaiseSchematicSite } from '../../src/agent/library/schematic/raise-planner.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'dirt', 'stone', 'chest', 'cave_air'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name.endsWith('air') ? 'empty' : 'block', diggable: true }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name, position) {
    const definition = definitions[name];
    if (!definition) return null;
    return { ...definition, position: new Vec3(position.x, position.y, position.z),
        getProperties: () => ({}), properties: {} };
}

function fixture({ originY = 64, groundY = 61, groundName = 'dirt', cells = ['stone'] } = {}) {
    const world = new Map();
    const reads = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', minY: 0, height: 128 };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(0.5, 60, 2.5), eyeHeight: 1.62, width: 0.6, height: 1.8 };
    bot.entities = { 1: bot.entity };
    bot.version = '1.21.6';
    bot.registry = { ...registry, dimensionsByName: { ...registry.dimensionsByName } };
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block('air', position);
    };
    world.set(`2,${groundY},2`, block(groundName, { x: 2, y: groundY, z: 2 }));
    const schematic = { version: '1.21.6', origin: { x: 2, y: originY, z: 2 },
        size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: 2 + index, y: originY, z: 2 },
            name, stateId: definitions[name].stateId, properties: {} })) };
    const placed = [];
    const digs = [];
    const common = {
        Vec3Class: Vec3,
        placeCell: ({ cell, position }) => {
            placed.push({ name: cell.name, position: { ...position } });
            world.set(key(position), block(cell.name, position));
        },
        digObstruction: ({ position }) => { digs.push(key(position)); world.set(key(position), block('air', position)); },
        now: () => 0,
        yieldControl: async () => {},
    };
    return { bot, schematic, world, reads, placed, digs, common };
}

test('raise selects the lowest safe higher Y at fixed X/Z and never digs', async () => {
    const f = fixture({ groundY: 61 });
    f.world.set('2,64,2', block('dirt', { x: 2, y: 64, z: 2 }));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, clearSite: true,
        placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'raise');
    assert.deepEqual(result.origin, { x: 2, y: 65, z: 2 });
    assert.deepEqual(f.placed, [{ name: 'stone', position: { x: 2, y: 65, z: 2 } }]);
    assert.deepEqual(f.digs, []);
    assert.ok(f.reads.includes('2,65,2'));
});

test('raise lays only the air foundation bottom-up, then the full schematic, with no recovery authority', async () => {
    const f = fixture({ groundY: 61 });

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, clearSite: true,
        isTemporaryInterruption: () => true, placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed.map(({ name, position }) => [name, position.y]), [
        ['dirt', 62], ['dirt', 63], ['stone', 64],
    ]);
    assert.deepEqual(f.digs, []);
    assert.equal(result.recovery, null);
    assert.equal(raisePlannerLimits.maxFootprint, 256);
    assert.equal(raisePlannerLimits.maxHeight, 64);
    assert.equal(raisePlannerLimits.maxRise, 32);
    assert.equal(raisePlannerLimits.maxGroundDepth, 32);
    assert.equal(raisePlannerLimits.maxPlannedEdits, 4096);
    assert.equal(raisePlannerLimits.maxWorldReads, 100000);
    assert.equal(raisePlannerLimits.maxDurationMs, 2000);
    assert.equal(raisePlannerLimits.maxEntities, 4096);
});

test('raise preserves registered alternate air states in the declared grid', async () => {
    const f = fixture({ groundY: 63, cells: ['stone', 'air'] });
    f.world.set('3,63,2', block('dirt', { x: 3, y: 63, z: 2 }));
    f.world.set('3,64,2', block('cave_air', { x: 3, y: 64, z: 2 }));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed, [{ name: 'stone', position: { x: 2, y: 64, z: 2 } }]);
    assert.deepEqual(f.digs, []);
});

test('raise refuses changed ground during fresh preflight before any edit', async () => {
    const f = fixture({ groundY: 61 });
    const candidate = await planRaiseSchematicSite(f.bot, f.schematic, f.common);
    f.world.set('2,61,2', block('chest', { x: 2, y: 61, z: 2 }));

    await assert.rejects(revalidateRaiseSchematicSite(f.bot, candidate, f.common), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('raise refuses occupied foundation space, unknown dimension bounds, and unreachable edits before mutation', async (t) => {
    await t.test('occupied foundation', async () => {
        const f = fixture({ groundY: 61 });
        f.world.set('2,62,2', block('chest', { x: 2, y: 62, z: 2 }));
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
            placementOptions: { mode: 'raise' } }), { code: 'SCHEMATIC_NO_SITE' });
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });
    await t.test('unverified bounds', async () => {
        const f = fixture();
        delete f.bot.registry.dimensionsByName.overworld;
        await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, { Vec3Class: Vec3, now: () => 0 }),
            { code: 'SCHEMATIC_RAISE_NOT_ENABLED' });
        assert.deepEqual(f.reads, []);
    });
    await t.test('out of reach', async () => {
        const f = fixture({ groundY: 61 });
        f.world.set('2,64,2', block('stone', { x: 2, y: 64, z: 2 }));
        f.bot.entity.position = new Vec3(40.5, 60, 40.5);
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
            placementOptions: { mode: 'raise' } }), { code: 'SCHEMATIC_NO_SITE' });
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });
});
