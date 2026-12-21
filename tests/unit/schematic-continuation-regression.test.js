import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { continueRememberedSchematic } from '../../src/agent/library/schematic/continuation.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

function fixture() {
    const definitions = Object.fromEntries(['air', 'stone'].map((name, stateId) => [name, {
        name, stateId, schematicStates: [{ stateId, properties: {} }],
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false, pathfinder: { setGoal() {} }, stopDigging() {} });
    let reads = 0;
    let loads = 0;
    let writes = 0;
    let afterRead = () => {};
    bot.blockAt = () => {
        reads++;
        afterRead();
        return { name: 'air', stateId: 0, diggable: true, boundingBox: 'empty', getProperties: () => ({}) };
    };
    const record = { schemaVersion: 1, pack: 'local', name: 'test', release: '1.21.6', format: 'sponge',
        origin: { x: 10, y: 64, z: 20 }, orientation: 'north', mode: 'delicate' };
    const source = { version: '1.21.6', size: { x: 2, y: 1, z: 1 }, offset: { x: 0, y: 0, z: 0 },
        cells: Array.from({ length: 2 }, () => ({ name: 'stone', stateId: 1, properties: {} })) };
    const identity = {};
    return {
        bot,
        setAfterRead(callback) { afterRead = callback; },
        get reads() { return reads; },
        get loads() { return loads; },
        get writes() { return writes; },
        options: { bot, memory: { read: () => ({ record, identity }), isCurrent: () => true, delete: () => true },
            explicitRequest: true, explicitPolicy: 'ask', Vec3Class: Vec3,
            loadSchematic: () => { loads++; return { schematic: source, registry: createActiveRegistryAdapter(bot) }; },
            placeCell: () => { writes++; }, validateContinuationSupport: () => true,
            settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} },
    };
}

for (const [name, transition] of [
    ['world', (bot) => { bot.world = {}; }],
    ['dimension', (bot) => { bot.game.dimension = 'the_nether'; }],
]) {
    test(`continuation stops on a ${name} transition during its first world read`, async () => {
        const f = fixture();
        let prompts = 0;
        f.setAfterRead(() => transition(f.bot));
        await assert.rejects(continueRememberedSchematic({ ...f.options,
            requestConfirmation: () => { prompts++; return true; } }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.reads, 1, 'no further world reads after the transition');
        assert.equal(prompts, 0);
        assert.equal(f.loads, 1, 'continuation does not automatically retry');
        assert.equal(f.writes, 0);
    });

    test(`continuation rejects a ${name} transition during confirmation before revalidation or placement`, async () => {
        const f = fixture();
        let prompts = 0;
        await assert.rejects(continueRememberedSchematic({ ...f.options,
            requestConfirmation: () => { prompts++; transition(f.bot); return true; } }),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.reads, 2, 'no revalidation reads after the transition');
        assert.equal(prompts, 1);
        assert.equal(f.loads, 1, 'continuation does not automatically retry');
        assert.equal(f.writes, 0);
    });
}
