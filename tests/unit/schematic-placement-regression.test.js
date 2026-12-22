import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { planRaiseSchematicSite } from '../../src/agent/library/schematic/planner.js';
import { revalidateRaiseEdit } from '../../src/agent/library/schematic/raise-planner.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const naturalTag = 'minecraft:natural_terrain';
const definitions = Object.fromEntries(['air', 'dirt', 'stone'].map((name, stateId) => [name, {
    name, stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block',
    tags: name === 'air' ? [] : [naturalTag],
}]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name, position) {
    const definition = definitions[name];
    return { ...definition, position: new Vec3(position.x, position.y, position.z), diggable: true, hardness: 1,
        getProperties: () => ({}), properties: {} };
}

function raiseFixture() {
    const world = new Map([['2,61,2', block('dirt', { x: 2, y: 61, z: 2 })]]);
    let transitioned = false;
    let readsAfterTransition = 0;
    let reads = 0;
    const bot = new EventEmitter();
    Object.assign(bot, {
        world: {}, game: { dimension: 'overworld', minY: 0, height: 128 }, _client: new EventEmitter(),
        entity: { position: new Vec3(0.5, 60, 2.5), eyeHeight: 1.62, width: 0.6, height: 1.8 },
        entities: {}, version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) {
            reads++;
            if (transitioned) readsAfterTransition++;
            return world.get(key(position)) ?? block('air', position);
        },
        stopDigging() {},
    });
    const schematic = { version: '1.21.6', origin: { x: 2, y: 64, z: 2 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 2, y: 64, z: 2 }, name: 'stone', stateId: definitions.stone.stateId, properties: {} }] };
    return {
        bot,
        schematic,
        get reads() { return reads; },
        get readsAfterTransition() { return readsAfterTransition; },
        options: {
            Vec3Class: Vec3, config: {}, placementOptions: { mode: 'raise' }, now: () => 0, yieldControl: async () => {},
            placeCell: ({ cell, position }) => world.set(key(position), block(cell.name, position)),
            settle: () => { transitioned = true; bot.world = {}; },
        },
    };
}

function gradingFixture() {
    const world = new Map();
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) {
        for (let y = 60; y <= 61; y++) world.set(`${x},${y},${z}`, block('dirt', { x, y, z }));
    }
    world.set('20,63,20', block('stone', { x: 20, y: 63, z: 20 }));
    let transitioned = false;
    let readsAfterTransition = 0;
    const bot = new EventEmitter();
    Object.assign(bot, {
        world: {}, game: { dimension: 'overworld', gameMode: 'survival' }, _client: new EventEmitter(),
        entity: { position: { x: 20.5, y: 64, z: 20.5 } }, version: '1.21.6', registry, health: 20,
        interrupt_code: false, inventory: { items: () => [{ name: 'dirt', count: 64 }, { name: 'stone', count: 64 }] },
        blockAt(position) {
            if (transitioned) readsAfterTransition++;
            return world.get(key(position)) ?? block('air', position);
        },
        stopDigging() {},
    });
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name: 'stone', stateId: definitions.stone.stateId, properties: {} }] };
    return {
        bot,
        schematic,
        get readsAfterTransition() { return readsAfterTransition; },
        options: {
            Vec3Class: Vec3, config: {}, placementOptions: { mode: 'grading' }, now: () => 0, yieldControl: async () => {},
            validateDigTool: () => true, digObstruction: () => {},
            placeCell: ({ cell, position }) => world.set(key(position), block(cell.name, position)),
            settle: ({ cell }) => {
                if (cell.name === 'dirt' && !transitioned) {
                    transitioned = true;
                    bot.world = {};
                }
            },
        },
    };
}

test('raise stops before post-settle foundation reads after a world transition', async () => {
    const fixture = raiseFixture();

    await assert.rejects(executeSchematic(fixture.bot, fixture.schematic, fixture.options),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(fixture.readsAfterTransition, 0);
});

test('raise edit revalidation honors its supplied interruption callback before reading', async () => {
    const fixture = raiseFixture();
    const candidate = await planRaiseSchematicSite(fixture.bot, fixture.schematic, {
        Vec3Class: Vec3, now: () => 0, yieldControl: async () => {},
    });
    const readsBeforeValidation = fixture.reads;

    await assert.rejects(revalidateRaiseEdit(fixture.bot, candidate, {
        kind: 'foundation', cell: candidate.site.foundation[0], position: candidate.site.foundation[0].position,
    }, { Vec3Class: Vec3, now: () => 0, isInterrupted: () => true }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(fixture.reads, readsBeforeValidation);
});

test('grading stops before post-settle fill reads after a world transition', async () => {
    const fixture = gradingFixture();

    await assert.rejects(executeSchematic(fixture.bot, fixture.schematic, fixture.options),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(fixture.readsAfterTransition, 0);
});
