import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { getSchematicRecoveryRecord } from '../../src/agent/library/schematic/recovery.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const names = ['air', 'stone', 'short_grass', 'dirt', 'chest', 'fern'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, { name, stateId }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
};
const key = ({ x, y, z }) => `${x},${y},${z}`;

function block(name) {
    const definition = definitions[name] ?? { stateId: 99 };
    return { name, stateId: definition.stateId, diggable: true, hardness: 1,
        boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
}

function fixture({ count = 1, initial = ['short_grass'] } = {}) {
    const world = new Map(initial.map((name, index) => [`${index},64,0`, block(name)]));
    const bot = {
        world: {}, game: { dimension: 'overworld' }, _client: { socket: {} }, entity: {}, version: '1.21.6',
        registry, health: 20, interrupt_code: false, blockAt(position) { return world.get(key(position)) ?? block('air'); },
    };
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: count, y: 1, z: 1 },
        cells: Array.from({ length: count }, (_, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name: 'stone', stateId: definitions.stone.stateId, properties: {} })) };
    const calls = { prompts: 0, digs: 0, placements: 0 };
    const common = {
        Vec3Class: Vec3, placementOptions: { mode: 'clearing', radius: 0, threshold: count + 1 }, now: () => 0,
        yieldControl: async () => {},
        requestClearConsent: () => { calls.prompts++; return true; },
        isClearSiteCurrent: () => true,
        digObstruction: ({ position }) => { calls.digs++; world.set(key(position), block('air')); },
        placeCell: ({ cell }) => { calls.placements++; world.set(key(cell.position), block(cell.name)); },
        cleanup: () => {},
    };
    return { bot, schematic, world, calls, common };
}

test('clearing mode clears only the reviewed plant after complete-volume preflight without a prompt', async () => {
    const f = fixture();
    const outcome = await executeSchematic(f.bot, f.schematic, f.common);
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
    assert.equal(f.world.get('0,64,0').name, 'stone');
});

test('initial clearSite intent is transient for this execution and skips the prompt', async () => {
    const f = fixture();
    await executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true });
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
});

test('unclassified obstruction anywhere in the declared volume rejects before prompt or first dig', async () => {
    const f = fixture({ count: 2, initial: ['short_grass', 'dirt'] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('protected, unknown, and unavailable cells reject the complete volume before any dig', async (t) => {
    for (const [label, name] of [['protected', 'chest'], ['unknown', 'not_registered'], ['unavailable', null]]) {
        await t.test(label, async () => {
            const f = fixture({ count: 2, initial: ['short_grass', 'air'] });
            if (name === null) {
                const read = f.bot.blockAt.bind(f.bot);
                f.bot.blockAt = (position) => position.x === 1 ? null : read(position);
            } else {
                f.world.set('1,64,0', block(name));
            }
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
            assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
        });
    }
});

test('clearing mode does not invoke a redundant consent callback', async () => {
    const f = fixture();
    await executeSchematic(f.bot, f.schematic, { ...f.common,
        requestClearConsent: () => { throw new Error('unexpected prompt'); },
    });
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
});

test('source, site, or world changes invalidate the one-build authorization', async (t) => {
    await t.test('world identity changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.bot.world = {}; },
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.calls.digs, 0);
    });
    await t.test('source/build identity changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            isClearSiteCurrent: () => false,
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.calls.digs, 0);
    });
    await t.test('site changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('0,64,0', block('dirt')); },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.equal(f.calls.digs, 0);
    });
});

test('selected obstruction is re-read immediately before digging', async () => {
    const f = fixture();
    const originalBlockAt = f.bot.blockAt.bind(f.bot);
    let reads = 0;
    f.bot.blockAt = (position) => {
        if (++reads === 5) return block('dirt');
        return originalBlockAt(position);
    };
    await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.equal(f.calls.digs, 0);
    assert.equal(f.calls.placements, 0);
});

test('an allowlisted plant changing to another after review is never dug', async (t) => {
    for (const [label, changedRead] of [['volume revalidation', 4], ['immediate dig read', 5]]) {
        for (const explicit of [false, true]) await t.test(`${label}, clearSite ${explicit}`, async () => {
            const f = fixture();
            const originalBlockAt = f.bot.blockAt.bind(f.bot);
            let reads = 0;
            f.bot.blockAt = (position) => {
                if (++reads === changedRead) f.world.set('0,64,0', block('fern'));
                return originalBlockAt(position);
            };
            await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: explicit }),
                { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
            assert.equal(f.world.get('0,64,0').name, 'fern');
        });
    }
});

test('a later reviewed plant changing to another stops before that plant is dug', async () => {
    const f = fixture({ count: 2, initial: ['short_grass', 'short_grass'] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placeCell: ({ cell }) => {
            f.calls.placements++;
            f.world.set(key(cell.position), block(cell.name));
            f.world.set('1,64,0', block('fern'));
        },
    }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
    assert.equal(f.world.get('1,64,0').name, 'fern');
});

test('interrupted clearing retains only the original reviewed states', async (t) => {
    for (const scenario of ['unchanged plant', 'changed plant', 'changed plant with refreshed candidate']) await t.test(scenario, async () => {
        const f = fixture({ count: 2, initial: ['short_grass', 'short_grass'] });
        f.bot = Object.assign(new EventEmitter(), f.bot);
        f.bot._client = Object.assign(new EventEmitter(), { socket: {} });
        f.common.placeCell = ({ bot, cell }) => {
            f.calls.placements++;
            f.world.set(key(cell.position), block(cell.name));
            if (cell.index === 0) bot.interrupt_code = true;
        };
        const paused = await executeSchematic(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
        assert.equal(paused.status, 'interrupted');
        assert.deepEqual(paused.completedWork, [0]);
        f.bot.interrupt_code = false;
        if (scenario !== 'unchanged plant') f.world.set('1,64,0', block('fern'));
        if (scenario === 'changed plant with refreshed candidate') {
            const record = getSchematicRecoveryRecord(paused.recovery);
            const snapshots = [...record.candidate.site.snapshots];
            snapshots[1] = Object.freeze({ ...snapshots[1], name: 'fern', stateId: definitions.fern.stateId });
            record.candidate = Object.freeze({ ...record.candidate, site: Object.freeze({ ...record.candidate.site,
                snapshots: Object.freeze(snapshots) }) });
        }
        const resumed = executeSchematic(f.bot, f.schematic, { ...f.common, recovery: paused.recovery });
        if (scenario !== 'unchanged plant') {
            await assert.rejects(resumed, { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
            assert.equal(f.world.get('1,64,0').name, 'fern');
        } else {
            assert.equal((await resumed).status, 'completed');
            assert.deepEqual(f.calls, { prompts: 0, digs: 2, placements: 2 });
        }
    });
});

test('a dig that does not produce air is unconfirmed and prevents placement', async () => {
    const f = fixture();
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        ...f.common, digObstruction: () => { f.calls.digs++; },
    }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
    assert.equal(f.calls.digs, 1);
    assert.equal(f.calls.placements, 0);
});

test('clearing consent and clearSite never authorize a destructive rebuild', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('20,79,20', block('stone'));
    let destructivePrompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, clearSite: true, destructiveIntent: false,
        validateDigTool: () => true,
        requestDestructiveConsent: () => { destructivePrompts++; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(destructivePrompts, 1);
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('the common destructive preflight rejects hazards before either consent lifecycle runs', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('0,64,0', block('chest'));
    f.world.set('20,79,20', block('stone'));
    let clearPrompts = 0;
    let demolitionPrompts = 0;

    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, clearSite: true, destructiveIntent: false,
        requestClearConsent: () => { clearPrompts++; return true; },
        requestDestructiveConsent: () => { demolitionPrompts++; return true; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(clearPrompts, 0);
    assert.equal(demolitionPrompts, 0);
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('destructive human approval is separate, one-shot, and applies only to the current attempt', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('20,79,20', block('stone'));
    let promptContext;
    const result = await executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, destructiveIntent: false,
        validateDigTool: () => true,
        requestDestructiveConsent: (context) => { promptContext = context; return true; },
        isDestructiveConsentCurrent: () => true,
    });
    assert.equal(result.status, 'completed');
    assert.equal(promptContext.occupied, 1);
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
});
