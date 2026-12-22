import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { describeSchematicRecovery, executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { createSchematicScanContext } from '../../src/agent/library/schematic/planner.js';
import { planDestructiveSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const names = ['air', 'cave_air', 'stone', 'dirt', 'chest', 'bedrock'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
    name, stateId, boundingBox: ['air', 'cave_air'].includes(name) ? 'empty' : 'block',
}]));
const registry = { blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };

function block(name) {
    const definition = definitions[name];
    if (!definition) return null;
    return { name, stateId: definition.stateId, diggable: true, hardness: name === 'bedrock' ? -1 : 1,
        boundingBox: definition.boundingBox, getProperties: () => ({}) };
}

function fixture(cells, { initial = [], mode = 'destructive' } = {}) {
    const world = new Map(initial.map(([position, name]) => [key(position), block(name)]));
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = { position: { x: 10.5, y: 64, z: 10.5 } };
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    const reads = [];
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block('air');
    };
    world.set('10,63,10', block('stone'));
    const schematic = { version: bot.version, origin: { x: 0, y: 64, z: 0 }, size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: index, y: 64, z: 0 }, name,
            stateId: definitions[name].stateId, properties: {} })) };
    const edits = [];
    const toolChecks = [];
    const common = {
        Vec3Class: Vec3, config: {}, placementOptions: { mode }, now: () => 0, yieldControl: async () => {},
        destructiveIntent: true,
        validateDigTool: ({ block: target, position }) => { toolChecks.push(key(position)); return target?.diggable === true; },
        digObstruction: ({ position }) => { edits.push(['dig', key(position)]); world.set(key(position), block('air')); },
        placeCell: ({ cell, position }) => { edits.push(['place', key(position)]); world.set(key(position), block(cell.name)); },
        cleanup: () => {},
    };
    return { bot, schematic, world, reads, edits, toolChecks, common };
}

test('extracted destructive preflight uses the scan context and stays read-only', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await planDestructiveSchematicSite(f.bot, f.schematic,
        { Vec3Class: Vec3, scanContext });

    assert.equal(candidate.complete, true);
    assert.equal(scanContext.stats.reads, f.reads.length);
    assert.ok(f.reads.includes('0,65,0'), 'the non-blueprint top boundary must be checked');
    assert.ok(f.reads.includes('10,63,10'), 'live footing must be checked');
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.toolChecks, []);
});

test('destructive rebuild preflights and clears the complete box, including matching solids and authored air', async () => {
    const f = fixture(['stone', 'air', 'dirt'], { initial: [
        [{ x: 0, y: 64, z: 0 }, 'stone'],
        [{ x: 1, y: 64, z: 0 }, 'dirt'],
        [{ x: 2, y: 64, z: 0 }, 'stone'],
        [{ x: -1, y: 64, z: 0 }, 'chest'],
    ] });
    const result = await executeSchematic(f.bot, f.schematic, f.common);
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'destructive');
    assert.deepEqual(f.edits, [
        ['dig', '0,64,0'], ['dig', '1,64,0'], ['dig', '2,64,0'],
        ['place', '0,64,0'], ['place', '2,64,0'],
    ]);
    assert.deepEqual(f.toolChecks, ['0,64,0', '1,64,0', '2,64,0', '0,64,0', '1,64,0', '2,64,0']);
    assert.deepEqual(f.schematic.cells.map(({ name }, index) => f.world.get(`${index},64,0`).name), ['stone', 'air', 'dirt']);
    assert.equal(f.world.get('-1,64,0').name, 'chest');
    assert.ok(f.edits.every(([, position]) => ['0,64,0', '1,64,0', '2,64,0'].includes(position)));
    assert.deepEqual(result.editSummary, { completed: 5, uncertain: 0 });
});

test('a hazard at the last cell rejects the whole volume before consent, tools, or mutation', async () => {
    const f = fixture(['stone', 'stone'], { initial: [[{ x: 1, y: 64, z: 0 }, 'chest']] });
    let prompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, destructiveIntent: false,
        requestDestructiveConsent: () => { prompts++; return true; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(prompts, 0);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.toolChecks, []);
});

test('missing harvest tools fail before mutation and vegetation clearing intent is not destructive consent', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'stone']] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true,
        validateDigTool: () => false,
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.edits, []);

    let prompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true, destructiveIntent: false,
        requestDestructiveConsent: () => { prompts++; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(prompts, 1);
    assert.deepEqual(f.edits, []);
});

test('stale target, unsafe live footing, and outside top-boundary state stop edits', async (t) => {
    await t.test('target changed after preflight', async () => {
        const f = fixture(['stone', 'stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
        let changed = false;
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('0,64,0', block('stone')); changed = true; },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.equal(changed, true);
        assert.deepEqual(f.edits, []);
    });
    await t.test('footing changed before first edit', async () => {
        const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('10,63,10', block('air')); },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.deepEqual(f.edits, []);
    });
    await t.test('occupied outside top boundary', async () => {
        const f = fixture(['stone'], { initial: [
            [{ x: 0, y: 64, z: 0 }, 'dirt'], [{ x: 0, y: 65, z: 0 }, 'stone'],
        ] });
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
        assert.deepEqual(f.edits, []);
    });
});

test('cancellation or world replacement during consent grants no edit authority', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, destructiveIntent: false,
        requestDestructiveConsent: () => true,
        isDestructiveConsentCurrent: () => { f.bot.world = {}; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(f.edits, []);
});

test('a dispatched edit with an unverified postcondition remains uncertain and halts reconstruction', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    let handle;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        cleanup: ({ recovery }) => { handle = recovery; },
        digObstruction: () => { f.edits.push(['dig', '0,64,0']); },
    }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
    assert.deepEqual(f.edits, [['dig', '0,64,0']]);
    assert.equal(describeSchematicRecovery(handle).journal[0].outcome, 'uncertain');
    assert.equal(describeSchematicRecovery(handle).journal[0].kind, 'dig');
});
