import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createSchematicScanContext } from '../../src/agent/library/schematic/planner.js';
import { evaluateSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';
import { findSchematicSites, schematicFinderMaximumTier } from '../../src/agent/library/schematic/site-finder.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest', 'dirt'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1 }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function makeBlock(name, position) {
    const definition = definitions[name];
    return { ...definition, position: new Vec3(position.x, position.y, position.z), properties: {}, getProperties: () => ({}) };
}

function fixture({ target = 'stone', originBlock = 'air', maxWorldReads = 250_000 } = {}) {
    const world = new Map();
    const reads = [];
    const sideEffects = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', minY: 0, height: 128 };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(10.5, 65, 10.5), eyeHeight: 1.62, width: 0.6, height: 1.8 };
    bot.entities = { 1: bot.entity };
    bot.registry = registry;
    bot.version = '1.21.6';
    bot.interrupt_code = false;
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? makeBlock('air', position);
    };
    bot.dig = () => sideEffects.push('dig');
    bot.placeBlock = () => sideEffects.push('place');
    bot.equip = () => sideEffects.push('equip');
    world.set('0,64,0', makeBlock(originBlock, { x: 0, y: 64, z: 0 }));
    const schematic = { origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name: target,
            stateId: definitions[target].stateId, properties: {} }] };
    const scanContext = createSchematicScanContext(bot, { maxWorldReads, now: () => 0, yieldControl: async () => {} });
    return { bot, schematic, world, reads, sideEffects, scanContext };
}

const commonOptions = (f, more = {}) => ({ Vec3Class: Vec3, scanContext: f.scanContext,
    now: () => 0, yieldControl: async () => {}, ...more });

test('maximum-tier mapping includes the clearing horizontal tier and orders all six tiers', () => {
    assert.deepEqual(schematicFinderMaximumTier, {
        delicate: 1, clearing: 3, raise: 4, grading: 5, destructive: 6,
    });
});

test('options=1 immediately returns the first complete site at the lightest tier, read-only', async () => {
    const f = fixture({ target: 'stone', originBlock: 'air' });
    const journal = { append: () => f.sideEffects.push('journal') };
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 1, maxTier: 'destructive', selection: 'exhaustive', journal,
        requestConsent: () => f.sideEffects.push('consent'),
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.stoppedAtTier, 1);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'delicate');
    assert.deepEqual(result.candidates[0].origin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(f.sideEffects, [], 'finder must not edit, journal, equip, or acquire consent');
    assert.equal(f.reads.length, 1);
});

test('clearing maximum includes horizontal clearing and options collect spaced cross-tier alternatives', async () => {
    const f = fixture({ originBlock: 'chest' });
    f.world.set('-2,64,0', makeBlock('poppy', { x: -2, y: 64, z: 0 }));
    f.world.set('2,64,0', makeBlock('poppy', { x: 2, y: 64, z: 0 }));
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 2, maxTier: 'clearing', radius: 3, strategy: 'all', minSpacing: 2,
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.candidates.length, 2);
    assert.ok(result.candidates.every(({ recommendedMode }) => recommendedMode === 'clearing'));
    assert.deepEqual(result.candidates.map(({ index }) => index), [1, 2]);
    const [first, second] = result.candidates.map(({ origin }) => origin);
    assert.ok(Math.hypot(first.x - second.x, first.z - second.z) >= 2);
    assert.equal(new Set(result.candidates.map(({ origin }) => key(origin))).size, 2);
    assert.equal(result.candidates[0].stats.tier, 3);
});

test('horizontal grading includes the requested origin before spaced disk candidates', async (t) => {
    for (const modifier of ['search', 'horizontalSearch']) {
        await t.test(modifier, async () => {
            const f = fixture();
            f.bot.inventory = { items: () => [{ name: 'stone', count: 64 }, { name: 'dirt', count: 64 }] };
            for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
                const surface = x === 0 && z === 0 ? 62 : 63;
                for (let y = 60; y <= surface; y++) {
                    const position = { x, y, z };
                    f.world.set(key(position), { ...makeBlock('dirt', position), tags: ['minecraft:natural_terrain'] });
                }
            }
            f.world.set('10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 }));
            const originEvaluation = await evaluateSchematicSite(f.bot, f.schematic, commonOptions(f, { policy: 'grading' }));
            assert.equal(originEvaluation.site.grading.fills.length, 1);
            // Isolate tier 5: the lighter policies use readSnapshot, while grading uses readWorld.
            const scanContext = { ...f.scanContext,
                get stats() { return f.scanContext.stats; },
                readSnapshot() { throw Object.assign(new Error('lighter tier refused'), { code: 'SCHEMATIC_SITE_UNSAFE' }); },
            };
            const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
                scanContext, [modifier]: true, options: 2, maxTier: 'grading', radius: 2, strategy: 'all', minSpacing: 2,
            }));

            assert.equal(result.status, 'found');
            assert.deepEqual(result.candidates.map(({ recommendedMode }) => recommendedMode), ['grading', 'grading']);
            assert.deepEqual(result.candidates[0].origin, f.schematic.origin);
            assert.equal(result.candidates[0].evaluation.site.grading.fills.length, 1);
            assert.ok(Math.hypot(result.candidates[1].origin.x, result.candidates[1].origin.z) >= 2);
            assert.deepEqual(f.sideEffects, []);
        });
    }
});

test('budget exhaustion returns only completed options with structured truncation', async () => {
    const f = fixture({ target: 'stone', originBlock: 'air', maxWorldReads: 1 });
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 2, maxTier: 'clearing', radius: 2, strategy: 'all', minSpacing: 2,
    }));

    assert.equal(result.status, 'fewer_than_requested');
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'delicate');
    assert.equal(result.complete, false);
    assert.equal(result.truncation.code, 'SCHEMATIC_SITE_BUDGET');
    assert.equal(result.truncation.reason, 'read_budget');
});

test('cancellation refuses discovery instead of publishing a partial result', async () => {
    const f = fixture();
    f.bot.interrupt_code = true;
    await assert.rejects(findSchematicSites(f.bot, f.schematic, commonOptions(f, { options: 3 })),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(f.sideEffects, []);
});

test('destructive options carry a warning requiring explicit confirmation', async () => {
    const f = fixture({ target: 'dirt', originBlock: 'stone' });
    // Keep every lighter policy from treating the existing structure as a safe site.
    f.bot.entity.position = new Vec3(10.5, 65, 10.5);
    f.world.set('10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 }));
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 1, maxTier: 'destructive', radius: 0, gradingMaxReads: 64,
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'destructive');
    assert.equal(result.candidates[0].requiresDemolitionConfirmation, true);
    assert.match(result.candidates[0].warnings.join(' '), /explicit confirmation/i);
    assert.deepEqual(f.sideEffects, []);
});
