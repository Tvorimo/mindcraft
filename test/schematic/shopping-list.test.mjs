import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList } from '../../src/agent/library/schematic/registry.js';
import { buildCommand, executeCommand, getCommand } from '../../src/agent/commands/index.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';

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
    addBlock('cobblestone', [{}], [6]);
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

test('header summary quantities aggregate exact registry item requirements and inventory stacks', () => {
    const { adapter } = materialRegistry();
    const result = previewSchematicShoppingList({ entries: [
        { state: 'minecraft:stone', count: 4 }, { state: 'minecraft:cobblestone', count: 2 },
    ] }, adapter, [
        { type: 5, name: 'stone', count: 1 }, { type: 5, name: 'stone', count: 2 },
        { type: 6, name: 'cobblestone', count: 5 },
    ]);

    assert.deepEqual(result, { items: [
        { itemId: 5, itemName: 'stone', required: 4, available: 3, shortfall: 1 },
        { itemId: 6, itemName: 'cobblestone', required: 2, available: 5, shortfall: 0 },
    ], unresolved: [] });
    assert.equal(previewSchematicShoppingList({ entries: [
        { state: 'minecraft:stone', count: 4 }, { state: 'minecraft:unknown_drop', count: 1 },
    ] }, adapter, []), null, 'one unsupported mapping invalidates the entire summary result');
});

const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const compoundList = (name, entries) => tag(9, name,
    concat(byte(10), int(entries.length), ...entries.map((children) => concat(...children, byte(0)))));
function stoneSchematic({ summary = null, states = ['stone'] } = {}) {
    const paletteStates = [...new Set(states)];
    const palette = compound('Palette', paletteStates.map((state, index) => tag(3, `minecraft:${state}`, int(index))));
    const metadata = summary === null ? [] : [compound('Metadata', [compound('MindcraftShoppingList', [
        tag(3, 'SchemaVersion', int(1)), tag(8, 'TargetVersion', string('1.21.6')),
        tag(3, 'DataVersion', int(1234)), compoundList('Entries', summary.map(({ state, count }) => [
            tag(8, 'State', string(state)), tag(3, 'Count', int(count)),
        ])),
    ])])];
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(states.length)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(paletteStates.length)), palette,
        tag(7, 'BlockData', concat(int(states.length), Buffer.from(states.map((state) => paletteStates.indexOf(state))))), ...metadata]);
}

async function readStoneSchematic(options = {}) {
    const tree = (await parseBoundedNbt(stoneSchematic(options), 'big')).parsed;
    const { adapter } = materialRegistry();
    return readValidatedSchematicTree(tree, '1.21.6', 'sponge', {
        registry: { release: '1.21.6', registry: adapter.registry },
    });
}

async function invokePreview(t, schematic, { inventory = [{ type: 5, name: 'stone', count: 3 }], replaceAfterRead = false } = {}) {
    const original = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-shopping-fallback-'));
    t.after(async () => {
        if (original === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    process.env.SCHEMATICS_DIR = root;
    const directory = path.join(root, 'test-pack', 'single-stone');
    await fs.mkdir(directory, { recursive: true });
    const filePath = path.join(directory, '1.21.6.schem');
    await fs.writeFile(filePath, schematic);
    const { adapter } = materialRegistry();
    let inventoryCalls = 0;
    const bot = {
        version: '1.21.6', registry: adapter.registry, game: { gameMode: 'survival' },
        entity: { position: { x: 1, y: 64, z: 1 } },
        inventory: { items() {
            inventoryCalls++;
            if (replaceAfterRead) fsSync.writeFileSync(filePath, Buffer.from('replacement after the single validated read'));
            return inventory;
        } },
        output: '',
        blockAt() { assert.fail('preview must not read or mutate world blocks'); },
        placeBlock() { assert.fail('preview must not place blocks'); },
    };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };
    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'test-pack', name: 'single-stone',
    }));
    return { result, inventoryCalls };
}

test('shopping metadata reader exposes exact summaries and reports whole-summary fallback for stale quantities', async () => {
    const valid = await readStoneSchematic({ summary: [{ state: 'minecraft:stone', count: 1 }] });
    assert.deepEqual(valid.shoppingList, {
        targetVersion: '1.21.6', dataVersion: 1234,
        entries: [{ state: 'minecraft:stone', count: 1 }],
    });
    assert.deepEqual(valid.warnings, []);

    const stale = await readStoneSchematic({ summary: [{ state: 'minecraft:cobblestone', count: 1 }] });
    assert.equal(stale.shoppingList, undefined);
    assert.deepEqual(stale.warnings.map(({ code }) => code), ['shopping-list-invalid']);
    assert.match(stale.warnings[0].reason, /frequencies/);
    assert.deepEqual(stale.indices, [0], 'wire structure remains available for the existing full-grid path');
});

test('valid header preview avoids cell expansion and per-voxel registry scanning', async (t) => {
    const original = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-shopping-header-'));
    t.after(async () => {
        if (original === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    process.env.SCHEMATICS_DIR = root;
    const directory = path.join(root, 'test-pack', 'single-stone');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, '1.21.6.schem'), stoneSchematic({
        summary: [{ state: 'minecraft:stone', count: 1 }],
    }));

    const { adapter } = materialRegistry();
    const registry = adapter.registry;
    const blocksByName = registry.blocksByName;
    let blockNameTableReads = 0;
    Object.defineProperty(registry, 'blocksByName', { configurable: true, get() {
        blockNameTableReads++;
        return blocksByName;
    } });
    let inventoryCalls = 0;
    const bot = {
        version: '1.21.6', registry, game: { gameMode: 'survival' },
        entity: { position: { x: 1, y: 64, z: 1 } },
        inventory: { items() { inventoryCalls++; return [{ type: 5, name: 'stone', count: 3 }]; } },
        output: '',
        blockAt() { assert.fail('preview must not read or mutate world blocks'); },
        placeBlock() { assert.fail('preview must not place blocks'); },
    };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };

    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'test-pack', name: 'single-stone',
    }));
    assert.match(result, /required 1, available 3, shortfall 0/);
    assert.equal(inventoryCalls, 1);
    assert.equal(blockNameTableReads, 3,
        'one lookup validates the wire palette, one resolves the summary state, and one proves its drop; expansion/scanning adds lookups');
});

test('third-party preview falls back to the validated grid without rereading after the inventory snapshot', async (t) => {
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
    const filePath = path.join(directory, '1.21.6.schem');
    await fs.writeFile(filePath, stoneSchematic());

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
    bot.inventory.items = () => {
        inventoryCalls++;
        fsSync.writeFileSync(filePath, Buffer.from('replacement after the single validated read'));
        return [{ type: 5, name: 'stone', count: 3 }];
    };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };

    const command = getCommand('!previewSchematicMaterials');
    assert.equal(typeof command?.perform, 'function');
    for (const [x, expected] of [[NaN, /target coordinates must all be finite/],
        [Infinity, /target coordinates must all be finite/], [Number.MAX_VALUE, /invalid origin\.x/]]) {
        bot.entity.position.x = x;
        const invalid = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
            pack: 'test-pack', name: 'single-stone',
        }));
        assert.match(invalid, expected);
        assert.equal(inventoryCalls, 0, 'invalid origin must be rejected before reading inventory');
    }
    bot.entity.position.x = 1;
    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'test-pack', name: 'single-stone',
    }));
    assert.match(result, /required 1, available 3, shortfall 0/);
    assert.match(result, /non-destructive/);
    assert.equal(inventoryCalls, 1);
    assert.equal(stone.name, 'stone');
    assert.deepEqual(cell('stone').properties, {});
});

test('malformed and unresolvable summaries fall back to the entire grid without partial counts or rereads', async (t) => {
    await t.test('same-volume stale summary', async (t) => {
        const { result, inventoryCalls } = await invokePreview(t, stoneSchematic({
            states: ['stone', 'stone'], summary: [{ state: 'minecraft:stone', count: 1 }],
        }), { replaceAfterRead: true });
        assert.match(result, /required 2, available 3, shortfall 0/);
        assert.equal(inventoryCalls, 1);
    });
    await t.test('one valid and one unsupported item mapping', async (t) => {
        const { result, inventoryCalls } = await invokePreview(t, stoneSchematic({
            states: ['stone', 'unknown_drop'], summary: [
                { state: 'minecraft:stone', count: 1 }, { state: 'minecraft:unknown_drop', count: 1 },
            ],
        }), { replaceAfterRead: true });
        assert.match(result, /required 1, available 3, shortfall 0/);
        assert.match(result, /Unresolved states[\s\S]*unknown_drop/);
        assert.equal(inventoryCalls, 1);
    });
});
