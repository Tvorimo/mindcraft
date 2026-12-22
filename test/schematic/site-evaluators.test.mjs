import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createSchematicScanContext } from '../../src/agent/library/schematic/planner.js';
import { evaluateSchematicSite, planDestructiveSchematicSite, schematicSiteEvaluatorPolicies } from '../../src/agent/library/schematic/site-evaluators.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'dirt', 'chest', 'poppy'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1 }]));

function fixture(name = 'stone') {
    const reads = [];
    const edits = [];
    const world = new Map([
        ['0,64,0', makeBlock(name, { x: 0, y: 64, z: 0 })],
        ['10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 })],
    ]);
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(10.5, 65, 10.5) };
    bot.version = '1.21.6';
    bot.registry = {
        blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    };
    bot.blockAt = (position) => {
        reads.push(pointKey(position));
        return world.get(pointKey(position)) ?? makeBlock('air', position);
    };
    const schematic = { origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name, stateId: definitions[name].stateId, properties: {} }] };
    return { bot, schematic, reads, edits, world };
}

function makeBlock(name, position) {
    return { ...definitions[name], position: new Vec3(position.x, position.y, position.z),
        getProperties: () => ({}), properties: {} };
}

function context(f, maxWorldReads = 20) {
    return createSchematicScanContext(f.bot, { maxWorldReads, now: () => 0, yieldControl: async () => {} });
}

test('all five policies are exposed through one evaluator boundary', () => {
    assert.deepEqual(schematicSiteEvaluatorPolicies, ['delicate', 'clearing', 'raise', 'grading', 'destructive']);
});

test('policy evaluation reuses context snapshots without duplicating world reads or mutating', async () => {
    const f = fixture();
    const scanContext = context(f, 1);
    const delicate = await evaluateSchematicSite(f.bot, f.schematic, { policy: 'delicate', Vec3Class: Vec3, scanContext });
    const clearing = await evaluateSchematicSite(f.bot, f.schematic,
        { policy: 'clearing', Vec3Class: Vec3, scanContext, radius: 0, threshold: 1 });

    assert.equal(delicate.complete, true);
    assert.equal(clearing.complete, true);
    assert.equal(scanContext.stats.reads, 1);
    assert.deepEqual(f.reads, ['0,64,0']);
    assert.deepEqual(f.edits, []);
});

test('delicate discovery requires solid placement support and charges proof reads to the shared context', async () => {
    const f = fixture();
    f.world.set('0,64,0', makeBlock('air', { x: 0, y: 64, z: 0 }));
    f.world.set('-1,64,0', makeBlock('stone', { x: -1, y: 64, z: 0 }));
    const scanContext = context(f, 2);

    const result = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'delicate', Vec3Class: Vec3, scanContext,
    });

    assert.equal(result.complete, true);
    assert.equal(scanContext.stats.reads, 2);
    assert.deepEqual(f.reads, ['0,64,0', '-1,64,0']);
    assert.deepEqual(f.edits, []);

    const unsupported = fixture();
    unsupported.world.set('0,64,0', makeBlock('air', { x: 0, y: 64, z: 0 }));
    await assert.rejects(evaluateSchematicSite(unsupported.bot, unsupported.schematic, {
        policy: 'delicate', Vec3Class: Vec3, scanContext: context(unsupported, 8),
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(unsupported.edits, []);
});

test('grading evaluator checks cut-tool availability from inventory without equipping', async () => {
    const f = fixture();
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= 1; x++) {
        for (let y = 60; y <= (x === 0 && z === 0 ? 65 : 63); y++) {
            const position = { x, y, z };
            f.world.set(pointKey(position), { ...makeBlock('dirt', position), tags: ['minecraft:natural_terrain'] });
        }
    }
    const canHarvest = (itemType) => itemType === 42;
    for (const y of [64, 65]) f.world.set(`0,${y},0`, { ...makeBlock('dirt', { x: 0, y, z: 0 }),
        tags: ['minecraft:natural_terrain'], canHarvest, harvestTools: { 42: true } });
    f.bot.inventory = { items: () => [{ name: 'stone', type: 1, count: 64 }, { name: 'iron_pickaxe', type: 42, count: 1 }] };
    let equipCalls = 0;
    f.bot.equip = () => { equipCalls++; };
    f.bot.tool = { equipForBlock: () => { equipCalls++; } };

    const result = await evaluateSchematicSite(f.bot, f.schematic, { policy: 'grading', Vec3Class: Vec3,
        scanContext: context(f, 256), gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 256 });

    assert.equal(result.site.grading.cuts.length, 2);
    assert.equal(equipCalls, 0);
    assert.deepEqual(f.edits, []);
});

test('destructive preflight reads the complete footprint and boundary without mutation or consent', async () => {
    const f = fixture();
    const scanContext = context(f, 3);
    const result = await planDestructiveSchematicSite(f.bot, f.schematic,
        { Vec3Class: Vec3, scanContext });

    assert.equal(result.complete, true);
    assert.deepEqual(f.reads, ['0,64,0', '0,65,0', '10,64,10']);
    assert.equal(result.site.snapshots.length, 1);
    assert.deepEqual(f.edits, []);
});

test('destructive preflight rejects hazards before consent or any execution side effect', async () => {
    const f = fixture('chest');
    const scanContext = context(f, 3);

    await assert.rejects(planDestructiveSchematicSite(f.bot, f.schematic,
        { Vec3Class: Vec3, scanContext }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.reads, ['0,64,0', '0,65,0', '10,64,10']);
    assert.deepEqual(f.edits, []);
});
