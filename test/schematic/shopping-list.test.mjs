import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createActiveRegistryAdapter, previewSchematicMaterials } from '../../src/agent/library/schematic/registry.js';
import { buildCommand, executeCommand, getCommand } from '../../src/agent/commands/index.js';

function materialRegistry() {
    const items = [];
    const itemsByName = Object.create(null);
    const addItem = (id, name) => {
        const item = { id, name };
        items[id] = item;
        itemsByName[name] = item;
        return item;
    };
    addItem(5, 'stone');
    addItem(6, 'cobblestone');
    const blocksByName = Object.create(null);
    const blocksByStateId = [];
    const addBlock = (name, states, drops) => {
        const definition = { name, states: [], drops, schematicStates: [] };
        definition.schematicStates = states.map((properties) => {
            const stateId = blocksByStateId.length;
            const state = { stateId, properties };
            blocksByStateId[stateId] = definition;
            return state;
        });
        blocksByName[name] = definition;
        return definition;
    };
    addBlock('air', [{}], []);
    addBlock('stone', [{}], [5]);
    addBlock('oak_log', [{ axis: 'x' }, { axis: 'y' }], [6]);
    addBlock('oak_door', [{ half: 'lower' }, { half: 'upper' }], [7]);
    addBlock('unknown_drop', [{}], [999]);
    const registry = { version: { dataVersion: 1234 }, items, itemsByName, blocksByName, blocksByStateId };
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });
    const cell = (name, properties = {}) => {
        const definition = blocksByName[name];
        const state = definition.schematicStates.find((candidate) =>
            Object.entries(candidate.properties).every(([key, value]) => properties[key] === value) &&
            Object.keys(properties).length === Object.keys(candidate.properties).length);
        return { name, stateId: state.stateId, properties: { ...properties } };
    };
    return { adapter, cell };
}

test('material preview groups only exact active-registry gatherable identities and leaves variants unresolved', () => {
    const { adapter, cell } = materialRegistry();
    const cells = [cell('stone'), cell('stone'), cell('oak_log', { axis: 'y' }),
        cell('oak_door', { half: 'lower' }), cell('unknown_drop'), cell('air')];
    const sourceSnapshot = structuredClone(cells);
    const result = previewSchematicMaterials({ cells }, adapter, [
        { type: 5, name: 'stone', count: 1 }, { type: 5, name: 'stone', count: 2 },
        { type: 6, name: 'stone', count: 100 }, { type: 999, name: 'stone', count: 100 },
    ]);

    assert.deepEqual(result.items, [{ itemId: 5, itemName: 'stone', required: 2, available: 3, shortfall: 0 }]);
    assert.deepEqual(result.unresolved.map(({ state }) => state), ['oak_door[half=lower]', 'oak_log[axis=y]', 'unknown_drop']);
    assert.ok(result.unresolved.every(({ reason }) => reason));
    assert.deepEqual(cells, sourceSnapshot, 'preview does not rewrite schematic source states');
});

const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
function stoneSchematic() {
    const palette = compound('Palette', [tag(3, 'minecraft:stone', int(0))]);
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(1)), palette, tag(7, 'BlockData', concat(int(1), byte(0)))]);
}

test('preview command returns inventory shortfall without touching world or inventory', async (t) => {
    const original = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-shopping-'));
    t.after(async () => {
        if (original === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    process.env.SCHEMATICS_DIR = root;
    const directory = path.join(root, 'test-pack', 'single-stone');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, '1.21.6.schem'), stoneSchematic());

    const { adapter, cell } = materialRegistry();
    const registry = adapter.registry;
    const stone = registry.blocksByName.stone;
    const bot = {
        version: '1.21.6', registry, game: { gameMode: 'survival' },
        entity: { position: { x: 1, y: 64, z: 1 } },
        inventory: { items: () => [{ type: 5, name: 'stone', count: 3 }] },
        output: '',
        blockAt() { assert.fail('preview must not read or mutate world blocks'); },
        placeBlock() { assert.fail('preview must not place blocks'); },
    };
    let inventoryCalls = 0;
    bot.inventory.items = () => { inventoryCalls++; return [{ type: 5, name: 'stone', count: 3 }]; };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };

    const command = getCommand('!previewSchematicMaterials');
    assert.equal(typeof command?.perform, 'function');
    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'test-pack', name: 'single-stone',
    }));
    assert.match(result, /required 1, available 3, shortfall 0/);
    assert.match(result, /non-destructive/);
    assert.equal(inventoryCalls, 1);
    assert.equal(stone.name, 'stone');
    assert.deepEqual(cell('stone').properties, {});

    for (const [x, expected] of [[NaN, /target coordinates must all be finite/],
        [Infinity, /target coordinates must all be finite/], [Number.MAX_VALUE, /invalid origin\.x/]]) {
        bot.entity.position.x = x;
        const invalid = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
            pack: 'test-pack', name: 'single-stone',
        }));
        assert.match(invalid, expected);
        assert.equal(inventoryCalls, 1, 'invalid origin must be rejected before reading inventory');
    }
});
