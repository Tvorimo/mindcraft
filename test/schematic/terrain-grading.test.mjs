import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { describeSchematicRecovery, executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { createSchematicScanContext } from '../../src/agent/library/schematic/planner.js';
import { captureSchematicAttemptIdentity } from '../../src/agent/library/schematic/site-validation.js';
import { evaluateSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';
import { planTerrainGradingSite } from '../../src/agent/library/schematic/terrain-grading.js';

class Vec3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }
const key = ({ x, y, z }) => `${x},${y},${z}`;
const tag = 'minecraft:natural_terrain';
const definitions = Object.fromEntries(['air', 'stone', 'dirt', 'water', 'chest', 'sand', 'gravel'].map((name, stateId) => [name, {
    name, stateId, id: stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block',
    tags: name === 'dirt' || name === 'stone' ? [tag] : ['sand', 'gravel'].includes(name) ? [tag, 'minecraft:gravity'] : [],
}]));
const registry = { blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };

function block(name) {
    const definition = definitions[name];
    return definition && { name, stateId: definition.stateId, diggable: true, hardness: 1,
        boundingBox: definition.boundingBox, tags: definition.tags, getProperties: () => ({}) };
}

function fixture(surfaces = [63], { sizeX = surfaces.length, initial, fillItems = 64 } = {}) {
    const world = new Map();
    const reads = [];
    const edits = [];
    let readsAtFirstEdit = null;
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', gameMode: 'survival' };
    bot._client = new EventEmitter();
    bot.entity = { position: { x: 20.5, y: 64, z: 20.5 } };
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.inventory = { items: () => [
        ...(fillItems ? [{ name: 'dirt', count: fillItems }] : []), { name: 'stone', count: 64 },
    ] };
    bot.blockAt = (position) => { reads.push(key(position)); return world.get(key(position)) ?? block('air'); };
    const origin = { x: 0, y: 64, z: 0 };
    const size = { x: sizeX, y: 1, z: 1 };
    const low = 60;
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= sizeX; x++) {
        const surface = surfaces[x] ?? 63;
        for (let y = low; y <= surface; y++) world.set(`${x},${y},${z}`, block('dirt'));
    }
    world.set('20,63,20', block('stone'));
    for (const [position, name] of initial ?? []) world.set(key(position), block(name));
    const schematic = { version: bot.version, origin, size, cells: Array.from({ length: sizeX }, (_, x) => ({
        index: x, position: { x, y: 64, z: 0 }, name: 'stone', stateId: definitions.stone.stateId, properties: {},
    })) };
    const common = {
        Vec3Class: Vec3, config: {}, placementOptions: { mode: 'grading' }, now: () => 0, yieldControl: async () => {},
        validateDigTool: ({ block: target }) => target?.diggable === true,
        digObstruction: ({ position }) => {
            readsAtFirstEdit ??= reads.length;
            edits.push(['cut', key(position)]);
            world.set(key(position), block('air'));
        },
        placeCell: ({ cell, position }) => {
            readsAtFirstEdit ??= reads.length;
            edits.push([cell.index >= sizeX ? 'fill' : 'place', key(position)]);
            world.set(key(position), block(cell.name));
        },
        onSiteSelected: () => { readsAtFirstEdit = reads.length; },
        cleanup: () => {},
    };
    return { bot, world, reads, edits, schematic, common, get readsAtFirstEdit() { return readsAtFirstEdit; } };
}

test('grading evaluation routes terrain reads through the shared context and remains read-only', async () => {
    const f = fixture([63]);
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'grading', Vec3Class: Vec3, scanContext, now: () => 0, yieldControl: async () => {},
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
        validateDigTool: () => true,
    });

    assert.equal(candidate.complete, true);
    assert.equal(candidate.search.reads, scanContext.stats.reads);
    assert.equal(f.reads.length, scanContext.stats.reads);
    assert.deepEqual(f.edits, []);
});

test('grading cut-tool availability is checked from inventory without equipping', async () => {
    const f = fixture([65]);
    const cut = { ...block('dirt'), position: { x: 0, y: 65, z: 0 }, harvestTools: { 42: true },
        canHarvest: (itemType) => itemType === 42 };
    f.world.set('0,65,0', cut);
    for (const z of [-1, 0, 1]) f.world.set(`-1,64,${z}`, block('dirt'));
    f.bot.inventory.items = () => [{ name: 'stone', type: 1, count: 64 }, { name: 'iron_pickaxe', type: 42, count: 1 }];
    let equipCalls = 0;
    f.bot.equip = () => { equipCalls++; };
    f.bot.tool = { equipForBlock: () => { equipCalls++; } };

    const plan = await planTerrainGradingSite(f.bot, f.schematic, {
        Vec3Class: Vec3, attemptIdentity: captureSchematicAttemptIdentity(f.bot),
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128, now: () => 0,
    });

    assert.deepEqual(plan.site.grading.cuts.map(({ position }) => position.y).sort((a, b) => a - b), [64, 65]);
    assert.equal(equipCalls, 0, 'read-only grading validation must not equip the available tool');
    assert.deepEqual(f.edits, []);

    f.bot.inventory.items = () => [{ name: 'stone', type: 1, count: 64 }];
    await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, {
        Vec3Class: Vec3, attemptIdentity: captureSchematicAttemptIdentity(f.bot),
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128, now: () => 0,
    }), /Required digging tool is unavailable/);
    assert.equal(equipCalls, 0, 'missing harvest tools are refused without attempting to equip');
});

test('grading read allowance remains cumulative across candidate evaluations sharing a scan context', async () => {
    const f = fixture([63]);
    for (let x = -1; x <= 2; x++) for (let z = -1; z <= 1; z++) {
        for (let y = 60; y <= 63; y++) f.world.set(`${x},${y},${z}`, block('dirt'));
    }
    const scanContext = createSchematicScanContext(f.bot, { maxWorldReads: 100, now: () => 0, yieldControl: async () => {} });
    const gradingOptions = { policy: 'grading', Vec3Class: Vec3, scanContext, now: () => 0, yieldControl: async () => {},
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 70, gradingMaxEdits: 128 };
    await evaluateSchematicSite(f.bot, f.schematic, gradingOptions);
    const shifted = { ...f.schematic, origin: { x: 1, y: 64, z: 0 },
        cells: f.schematic.cells.map((cell) => ({ ...cell, position: { ...cell.position, x: cell.position.x + 1 } })) };

    await assert.rejects(evaluateSchematicSite(f.bot, shifted, gradingOptions), { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.equal(scanContext.stats.reads, 70, 'later candidates cannot reset gradingMaxReads');
    assert.equal(f.edits.length, 0);
});

test('grading evaluator accepts a configured allowance above the shared read ceiling', async () => {
    const f = fixture([63]);
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'grading', Vec3Class: Vec3, scanContext, now: () => 0, yieldControl: async () => {},
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 300_000, gradingMaxEdits: 128,
        validateDigTool: () => true,
    });

    assert.equal(candidate.complete, true);
    assert.equal(scanContext.maxWorldReads, 250_000);
    assert.equal(candidate.search.reads, scanContext.stats.reads);
    assert.deepEqual(f.edits, []);
});

test('grading fixes X/Z/elevation and orders cuts and stable fills deterministically', async () => {
    const f = fixture([65, 63, 61]);
    const result = await executeSchematic(f.bot, f.schematic, f.common);
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'grading');
    assert.deepEqual(result.origin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(f.edits, [
        ['cut', '0,65,0'], ['cut', '0,64,0'],
        ['fill', '2,62,0'], ['fill', '2,63,0'],
        ['place', '0,64,0'], ['place', '1,64,0'], ['place', '2,64,0'],
    ]);
    assert.ok(f.edits.every(([, point]) => /^\d+,\d+,0$/.test(point)));
    assert.equal(f.world.get('0,64,0').name, 'stone');
    assert.equal(f.world.get('2,63,0').name, 'dirt');
    const firstEditReads = f.reads.slice(0, f.readsAtFirstEdit);
    assert.equal(new Set(firstEditReads).size, firstEditReads.length, 'preflight reads each bounded cell once');
});

test('exact read, vertical, and edit limits are accepted while overflow rejects before mutation', async () => {
    const baseline = fixture([65, 63, 61]);
    const prepared = await planTerrainGradingSite(baseline.bot, baseline.schematic, {
        Vec3Class: Vec3, attemptIdentity: captureSchematicAttemptIdentity(baseline.bot),
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
        validateDigTool: () => true, now: () => 0,
    });
    const exactReads = prepared.search.reads;
    const exact = fixture([65, 63, 61]);
    await executeSchematic(exact.bot, exact.schematic, { ...exact.common, config: {
        schematic_placement_mode: 'grading', schematic_grading_max_cut: 2, schematic_grading_max_fill: 2,
        schematic_grading_max_reads: exactReads, schematic_grading_max_edits: 4,
    }, placementOptions: {} });
    assert.equal(exact.edits.length, 7);

    for (const config of [
        { schematic_placement_mode: 'grading', schematic_grading_max_cut: 2, schematic_grading_max_fill: 2,
            schematic_grading_max_reads: exactReads - 1, schematic_grading_max_edits: 4 },
        { schematic_placement_mode: 'grading', schematic_grading_max_cut: 2, schematic_grading_max_fill: 2,
            schematic_grading_max_reads: exactReads, schematic_grading_max_edits: 3 },
    ]) {
        const rejected = fixture([65, 63, 61]);
        await assert.rejects(executeSchematic(rejected.bot, rejected.schematic, { ...rejected.common, config, placementOptions: {} }),
            { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.deepEqual(rejected.edits, []);
    }

    const cutAtCap = fixture([65]);
    // Give the capped cut a supported natural slope instead of an isolated ridge.
    for (const z of [-1, 0, 1]) cutAtCap.world.set(`-1,64,${z}`, block('dirt'));
    await executeSchematic(cutAtCap.bot, cutAtCap.schematic,
        { ...cutAtCap.common, placementOptions: { mode: 'grading', gradingMaxCut: 2 } });
    const overCut = fixture([66]);
    await assert.rejects(executeSchematic(overCut.bot, overCut.schematic,
        { ...overCut.common, placementOptions: { mode: 'grading', gradingMaxCut: 2 } }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(overCut.edits, []);

    const fillAtCap = fixture([61]);
    await executeSchematic(fillAtCap.bot, fillAtCap.schematic,
        { ...fillAtCap.common, placementOptions: { mode: 'grading', gradingMaxFill: 2 } });
    const overFill = fixture([60]);
    await assert.rejects(executeSchematic(overFill.bot, overFill.schematic,
        { ...overFill.common, placementOptions: { mode: 'grading', gradingMaxFill: 2 } }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(overFill.edits, []);
});

test('equal-height edits use stable X-then-Z ordering', async () => {
    const f = fixture([65, 65, 63]);
    const candidate = await planTerrainGradingSite(f.bot, f.schematic, {
        Vec3Class: Vec3, attemptIdentity: captureSchematicAttemptIdentity(f.bot),
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
        validateDigTool: () => true, now: () => 0,
    });
    assert.deepEqual(candidate.site.grading.cuts.map(({ position }) => key(position)), [
        '0,65,0', '1,65,0', '0,64,0', '1,64,0',
    ]);
});

test('player-built or ambiguous terrain, cavities, fluids, and out-of-bound slopes fail the whole plan', async (t) => {
    await t.test('explicit player-built classification', async () => {
        const previous = definitions.dirt.tags;
        definitions.dirt.tags = ['minecraft:player_placed'];
        try {
            const f = fixture([65]);
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
            assert.deepEqual(f.edits, []);
        } finally { definitions.dirt.tags = previous; }
    });
    await t.test('ambiguous registry tags', async () => {
        const previous = definitions.dirt.tags;
        definitions.dirt.tags = [];
        try {
            const f = fixture([65]);
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /provenance|classification/i);
            assert.deepEqual(f.edits, []);
        } finally { definitions.dirt.tags = previous; }
    });
    await t.test('subsurface cavity', async () => {
        const f = fixture([63]);
        f.world.set('0,61,0', block('air'));
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /cavity|support/i);
        assert.deepEqual(f.edits, []);
    });
    await t.test('fluid in inspected terrain', async () => {
        const f = fixture([63]);
        f.world.set('0,62,0', block('water'));
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
        assert.deepEqual(f.edits, []);
    });
    await t.test('slope beyond vertical envelope', async () => {
        const f = fixture([66]);
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /exceeds gradingMaxCut/i);
        assert.deepEqual(f.edits, []);
    });
});

test('natural-tagged player constructions and unknown origin are not proof of natural terrain', async (t) => {
    for (const [description, surfaces] of [['wall', [65]], ['platform', [64, 64, 64]]]) {
        await t.test(description, async () => {
            const f = fixture(surfaces);
            // Player-placed blocks have the same state and registry tags as naturally generated dirt.
            for (let x = 0; x < surfaces.length; x++) for (let z = -1; z <= 1; z++) {
                for (let y = 64; y <= surfaces[x]; y++) f.world.set(`${x},${y},${z}`, block('dirt'));
            }
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /provenance|ambiguous/i);
            assert.deepEqual(f.edits, []);
        });
    }
});

test('gravity-affected cut and perimeter columns require verified support beyond the inspection floor', async (t) => {
    for (const [description, x, material] of [['cut', 0, 'sand'], ['perimeter', -1, 'gravel']]) {
        await t.test(description, async () => {
            const f = fixture([64]);
            // The lowest inspected cell is y=60; y=59 is unknown to the plan and air in this world.
            for (let y = 60; y <= 64; y++) f.world.set(`${x},${y},0`, block(material));
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /gravity|fall|support/i);
            assert.deepEqual(f.edits, []);
        });
    }
});

test('gravity dependencies are rechecked exactly before a cut', async () => {
    const f = fixture([65]);
    for (const z of [-1, 0, 1]) {
        f.world.set(`-1,64,${z}`, block('dirt'));
        f.world.set(`0,64,${z}`, block('sand'));
        f.world.set(`0,65,${z}`, block('sand'));
    }
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        onSiteSelected: () => f.world.set('0,64,0', block('stone')) }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.edits, []);
});

test('grading cut rechecks target, gravity dependency, and footing after async tool validation', async (t) => {
    for (const [description, changedPosition] of [
        ['target', '0,65,0'], ['gravity dependency', '0,64,0'], ['footing', '20,63,20'],
    ]) {
        await t.test(description, async () => {
            const f = fixture([65]);
            for (const z of [-1, 0, 1]) {
                f.world.set(`-1,64,${z}`, block('dirt'));
                f.world.set(`0,64,${z}`, block('sand'));
                f.world.set(`0,65,${z}`, block('sand'));
            }
            let selected = false;
            let validations = 0;
            let handle;
            await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
                onSiteSelected: () => { selected = true; },
                cleanup: ({ recovery }) => { handle = recovery; },
                validateDigTool: async () => {
                    if (selected) {
                        validations++;
                        await Promise.resolve();
                        f.world.set(changedPosition, block('air'));
                    }
                    return true;
                },
            }), { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.equal(validations, 1);
            assert.deepEqual(f.edits, []);
            assert.deepEqual(describeSchematicRecovery(handle).journal, []);
        });
    }
});

test('missing stable fill supply or cut tools rejects before the first edit', async (t) => {
    await t.test('fill inventory', async () => {
        const f = fixture([61], { fillItems: 1 });
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), /fill.*supply/i);
        assert.deepEqual(f.edits, []);
    });
    await t.test('dig tool', async () => {
        const f = fixture([65]);
        for (const z of [-1, 0, 1]) f.world.set(`-1,64,${z}`, block('dirt'));
        await assert.rejects(executeSchematic(f.bot, f.schematic,
            { ...f.common, validateDigTool: () => false }), /dig tool|tool became unavailable/i);
        assert.deepEqual(f.edits, []);
    });
});

test('fresh target and footing checks halt edits; uncertain cuts stop and a new call revalidates', async (t) => {
    await t.test('changed target after preflight', async () => {
        const f = fixture([65]);
        for (const z of [-1, 0, 1]) f.world.set(`-1,64,${z}`, block('dirt'));
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => f.world.set('0,65,0', block('stone')) }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.deepEqual(f.edits, []);
    });
    await t.test('changed live footing', async () => {
        const f = fixture([65]);
        for (const z of [-1, 0, 1]) f.world.set(`-1,64,${z}`, block('dirt'));
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => f.world.set('20,63,20', block('air')) }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.deepEqual(f.edits, []);
    });
    await t.test('uncertain cut and fresh revalidation', async () => {
        const f = fixture([65]);
        for (const z of [-1, 0, 1]) f.world.set(`-1,64,${z}`, block('dirt'));
        let handle;
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            cleanup: ({ recovery }) => { handle = recovery; }, digObstruction: () => { f.edits.push(['cut', '0,65,0']); },
        }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
        assert.deepEqual(f.edits, [['cut', '0,65,0']]);
        assert.equal(describeSchematicRecovery(handle).journal[0].outcome, 'uncertain');
        f.world.set('0,64,0', block('chest'));
        f.edits.length = 0;
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
        assert.deepEqual(f.edits, []);
    });
});
