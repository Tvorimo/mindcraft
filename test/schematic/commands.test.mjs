import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';
import { buildCommand, executeCommand, getCommand, getCommandSpec } from '../../src/agent/commands/index.js';
import { cancelSchematicBuild, initializeSchematicMemorySelection } from '../../src/agent/commands/actions.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';

const concat = (...parts) => Buffer.concat(parts);
const execFileAsync = promisify(execFile);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));
const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));

function syntheticSchematic({ width = 1, height = 1, depth = 1, airMargins = false, shoppingSummary = null,
    targetName = 'stone', offset = null, anchor = null } = {}) {
    const palette = compound('Palette', airMargins
        ? [tag(3, 'minecraft:air', int(0)), tag(3, `minecraft:${targetName}`, int(1))]
        : [tag(3, `minecraft:${targetName}`, int(0))]);
    const blockData = new Array(width * height * depth).fill(0);
    if (airMargins) blockData[Math.floor(blockData.length / 2)] = 1;
    const metadataEntries = [];
    if (shoppingSummary !== null) metadataEntries.push(compound('MindcraftShoppingList', [
        tag(3, 'SchemaVersion', int(1)), tag(8, 'TargetVersion', string('1.21.6')),
        tag(3, 'DataVersion', int(1234)), tag(9, 'Entries', concat(byte(10), int(shoppingSummary.length),
            ...shoppingSummary.map(({ state, count }) => concat(
                tag(8, 'State', string(state)), tag(3, 'Count', int(count)), byte(0))))),
    ]));
    if (anchor) metadataEntries.push(intArray('MindcraftAnchor', anchor));
    const metadata = metadataEntries.length ? [compound('Metadata', metadataEntries)] : [];
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(width)), tag(2, 'Height', short(height)), tag(2, 'Length', short(depth)),
        tag(3, 'PaletteMax', int(airMargins ? 2 : 1)), palette, byteArray('BlockData', blockData),
        ...(offset ? [intArray('Offset', offset)] : []), ...metadata]);
}

class TestVec3 extends Vec3 {
    offset(x, y, z) { return new TestVec3(this.x + x, this.y + y, this.z + z); }
    floored() { return new TestVec3(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)); }
}

function makeBot({ interruptFirstPlacement = false } = {}) {
    const air = { name: 'air', stateId: 0, states: [], schematicStates: [{ stateId: 0, properties: {} }] };
    const stone = { name: 'stone', stateId: 1, states: [], drops: [1], schematicStates: [{ stateId: 1, properties: {} }] };
    const shortGrass = { name: 'short_grass', stateId: 2, states: [], schematicStates: [{ stateId: 2, properties: {} }] };
    const dirt = { name: 'dirt', stateId: 3, defaultState: 3, states: [], boundingBox: 'block',
        schematicStates: [{ stateId: 3, properties: {} }] };
    const stoneItem = { id: 1, name: 'stone' };
    const registry = { version: { dataVersion: 1234 }, items: [undefined, stoneItem], itemsByName: { stone: stoneItem },
        blocksByName: { air, stone, short_grass: shortGrass, dirt }, blocksByStateId: { 0: air, 1: stone, 2: shortGrass, 3: dirt } };
    const world = new Map();
    const key = (position) => `${position.x},${position.y},${position.z}`;
    const makeBlock = (name, position) => ({ name, stateId: name === 'stone' ? 1 : name === 'short_grass' ? 2 : name === 'dirt' ? 3 : 0, position,
        diggable: true, hardness: 1, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) });
    const bot = new EventEmitter();
    bot.world = {};
    bot._client = new EventEmitter();
    bot.game = { dimension: 'overworld', gameMode: 'survival' };
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.entity = { position: new TestVec3(0.5, 64, 0.5) };
    bot.health = 20;
    bot.lastDamageTime = 0;
    bot.interrupt_code = false;
    bot.in_combat = false;
    bot.oxygenLevel = 20;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.modes = { isOn: () => false };
    bot.inventory = { findInventoryItem: (name) => name === 'stone' ? { name: 'stone' } : null };
    bot.equip = async () => {};
    bot.lookAt = async () => {};
    bot.blockAt = (position) => world.get(key(position)) ?? makeBlock('air', new TestVec3(position.x, position.y, position.z));
    bot.dig = (block) => world.set(key(block.position), makeBlock('air', block.position));
    world.set('0,63,0', makeBlock('stone', new TestVec3(0, 63, 0)));
    let placements = 0;
    bot.placeBlock = (support, face) => {
        const position = new TestVec3(support.position.x + face.x, support.position.y + face.y, support.position.z + face.z);
        world.set(key(position), makeBlock('stone', position));
        placements++;
        if (interruptFirstPlacement && placements === 1) {
            bot.in_combat = true;
            bot.interrupt_code = true;
        }
    };
    return { bot, world, get placements() { return placements; } };
}

function fakeAgent(bot, rootDir) {
    const agent = {
        bot,
        _schematicCommandSource: 'test-player',
        schematicOperationMemory: createSchematicOperationMemory({ rootDir, warn: () => {} }),
        consentPrompts: 0,
        requestSchematicClearConsent() { this.consentPrompts++; return true; },
        requestSchematicContinuationConsent() { this.consentPrompts++; return true; },
        actions: {
            async runAction(_label, action) {
                bot.output ??= '';
                bot.output = '';
                await action();
                const message = bot.output;
                bot.output = '';
                return { message: `Action output:\n${message}`, interrupted: bot.interrupt_code, timedout: false };
            },
        },
    };
    return agent;
}

async function withCatalogue(t, callback, schematic = syntheticSchematic()) {
    const original = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-commands-'));
    t.after(async () => {
        if (original === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    process.env.SCHEMATICS_DIR = root;
    const entryDirectory = path.join(root, 'synthetic-pack', 'test-hall');
    await fs.mkdir(entryDirectory, { recursive: true });
    const filePath = path.join(entryDirectory, '1.21.6.schem');
    await fs.writeFile(filePath, schematic);
    return callback({ root, filePath });
}

test('schematic commands list validated native declared dimensions without occupied bounds', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const query = getCommand('!listSchematics');
        const action = getCommand('buildSchematic');
        assert.equal(typeof query?.perform, 'function');
        assert.equal(typeof action?.perform, 'function');
        assert.equal(getCommandSpec().find((command) => command.name === 'listSchematics')?.action, false);
        assert.equal(getCommandSpec().find((command) => command.name === 'buildSchematic')?.action, true);

        const listed = await query.perform({});
        assert.ok(listed.includes(`${root}/synthetic-pack/test-hall/1.21.6.schem`));
        assert.match(listed, /synthetic-pack\/test-hall@1\.21\.6 \(sponge; 3x2x4;/);
        assert.doesNotMatch(listed, /occupied|bounds/i);
        const missing = await executeCommand(fakeAgent(makeBot().bot, root), buildCommand('buildSchematic', { pack: 'absent', name: 'hall' }));
        assert.match(missing, /Schematic build failed: schematic variant unavailable: absent\/hall@1\.21\.6/);
    }, syntheticSchematic({ width: 3, height: 2, depth: 4, airMargins: true }));
});

test('registered site discovery is read-only and its remembered option is freshly built by name', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        const agent = fakeAgent(fixture.bot, root);
        const finder = getCommand('!findSchematicSite');
        assert.equal(typeof finder?.perform, 'function');
        assert.equal(getCommandSpec().find((command) => command.name === 'findSchematicSite')?.action, true);

        const result = await executeCommand(agent,
            buildCommand('!findSchematicSite', { pack: 'synthetic-pack', name: 'test-hall' }));
        assert.match(result, /#1 \(0, 64, 0\) \[delicate\]/);
        assert.match(result, /read-only; no blocks were changed/);
        assert.equal(fixture.placements, 0);
        assert.equal(fixture.world.has('0,64,0'), false);
        assert.deepEqual((await agent.schematicOperationMemory.read()).record, null,
            'discovery must not write the durable operation journal');

        const selected = await executeCommand(agent, buildCommand('!buildSchematic', { option: 1 }));
        assert.match(selected, /completed \(1 confirmed cells\)/);
        assert.equal(fixture.placements, 1);
        assert.deepEqual((await agent.schematicOperationMemory.read()).record, {
            schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6', format: 'sponge',
            origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate',
        });
    });
});

test('remembered builds preserve discovered grid minima across anchors, offsets, and rotation', async (t) => {
    await withCatalogue(t, async ({ root, filePath }) => {
        const cases = [
            { label: 'authored anchor', orientation: 'north', anchor: [1, 0, 1] },
            { label: 'authored offset', orientation: 'north', offset: [2, 0, -1] },
            { label: 'rotated anchored offset', orientation: 'east', anchor: [1, 0, 1], offset: [2, 0, -1] },
        ];
        for (const scenario of cases) {
            await t.test(scenario.label, async () => {
                await fs.writeFile(filePath, syntheticSchematic({ width: 3, height: 1, depth: 3,
                    anchor: scenario.anchor ?? null, offset: scenario.offset ?? null }));
                const fixture = makeBot();
                fixture.bot.entity.position = new TestVec3(12.5, 64, 12.5);
                const solid = (x, y, z) => ({ name: 'stone', stateId: 1, position: new TestVec3(x, y, z),
                    diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
                for (let x = -20; x <= 30; x++) for (let z = -20; z <= 30; z++) {
                    fixture.world.set(`${x},63,${z}`, solid(x, 63, z));
                }
                const agent = fakeAgent(fixture.bot, root);
                const discovered = await executeCommand(agent, buildCommand('!findSchematicSite', {
                    pack: 'synthetic-pack', name: 'test-hall', orientation: scenario.orientation,
                    x: 12, y: 64, z: 12,
                }));
                const match = /#1 \((-?\d+), (-?\d+), (-?\d+)\) \[delicate\]/.exec(discovered);
                assert.ok(match, discovered);
                const gridMinimum = { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };

                const built = await executeCommand(agent, buildCommand('!buildSchematic', { option: 1 }));

                assert.match(built, /completed \(9 confirmed cells\)/);
                assert.equal(fixture.placements, 9);
                assert.equal(fixture.world.get(`${gridMinimum.x},${gridMinimum.y},${gridMinimum.z}`)?.name, 'stone',
                    'the remembered option must build at the discovered transformed grid minimum');
            });
        }
    }, syntheticSchematic({ width: 3, height: 1, depth: 3 }));
});

test('registered direct builds route policy search through the shared planner', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        fixture.world.set('0,64,0', { name: 'dirt', stateId: 3, position: new TestVec3(0, 64, 0),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        fixture.world.set('-1,63,0', { name: 'stone', stateId: 1, position: new TestVec3(-1, 63, 0),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        const agent = fakeAgent(fixture.bot, root);
        const command = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall',
            mode: 'delicate', search: true, radius: 1, strategy: 'all' });

        assert.equal(command.error, undefined);
        assert.ok(Object.hasOwn(getCommand('!buildSchematic').params, 'search'));
        const result = await executeCommand(agent, command);

        assert.match(result, /completed \(1 confirmed cells\)/);
        assert.equal(fixture.world.get('-1,64,0')?.name, 'stone');
        assert.equal(fixture.world.get('0,64,0')?.name, 'dirt', 'direct search must not replace the rejected origin');
        assert.equal(fixture.placements, 1);
    });
});

test('registered clearing build does not relocate when horizontal search is disabled', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        fixture.world.set('0,64,0', { name: 'dirt', stateId: 3, position: new TestVec3(0, 64, 0),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        fixture.world.set('-1,63,0', { name: 'stone', stateId: 1, position: new TestVec3(-1, 63, 0),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        const agent = fakeAgent(fixture.bot, root);
        const command = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall',
            mode: 'clearing', radius: 1, strategy: 'all', search: false });

        assert.equal(command.error, undefined);
        const result = await executeCommand(agent, command);

        assert.match(result, /Schematic build failed:/);
        assert.equal(fixture.world.get('0,64,0')?.name, 'dirt', 'the requested origin obstruction remains untouched');
        assert.equal(fixture.world.has('-1,64,0'), false, 'disabled search must not build at a nearby valid site');
        assert.equal(fixture.placements, 0);
    });
});

test('remembered destructive discovery remains advisory until separate explicit consent', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        fixture.bot.entity.position = new TestVec3(10.5, 64, 10.5);
        fixture.bot.game.gameMode = 'creative';
        fixture.bot.game.minY = 0;
        fixture.bot.game.height = 128;
        fixture.bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: 0, height: 128 } };
        fixture.world.set('10,63,10', { name: 'stone', stateId: 1, position: new TestVec3(10, 63, 10),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        fixture.world.set('0,64,0', { name: 'stone', stateId: 1, position: new TestVec3(0, 64, 0),
            diggable: true, hardness: 1, boundingBox: 'block', getProperties: () => ({}) });
        const agent = fakeAgent(fixture.bot, root);
        agent.demolitionPrompts = 0;
        agent.requestSchematicConsent = () => { agent.demolitionPrompts++; return false; };

        const discovered = await executeCommand(agent, buildCommand('!findSchematicSite', {
            pack: 'synthetic-pack', name: 'test-hall', x: 0, y: 64, z: 0,
            options: 1, maxTier: 'destructive', radius: 0,
        }));
        assert.match(discovered, /\[destructive\]/);
        assert.match(discovered, /requires separate demolition confirmation/i);
        assert.equal(agent.demolitionPrompts, 0, 'read-only discovery cannot acquire demolition consent');
        assert.equal(fixture.placements, 0);
        assert.equal(fixture.world.get('0,64,0').name, 'stone');

        const selected = await executeCommand(agent, buildCommand('!buildSchematic', { option: 1 }));
        assert.match(selected, /consent was declined/i);
        assert.equal(agent.demolitionPrompts, 1, 'selection must request separate explicit approval');
        assert.equal(fixture.placements, 0, 'declined consent cannot mutate the discovered footprint');
        assert.equal(fixture.world.get('0,64,0').name, 'stone');
    }, syntheticSchematic({ targetName: 'dirt' }));
});

test('prefix collisions are refused at command resolution without selecting a fallback', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const second = path.join(root, 'synthetic-pack', '02_other');
        const first = path.join(root, 'synthetic-pack', '02_pagoda');
        const prefixLookalike = path.join(root, 'synthetic-pack', '020_not_a_match');
        await fs.mkdir(first, { recursive: true });
        await fs.mkdir(second, { recursive: true });
        await fs.mkdir(prefixLookalike, { recursive: true });
        await fs.writeFile(path.join(first, '1.21.6.schem'), syntheticSchematic());
        await fs.writeFile(path.join(second, '1.21.6.schem'), syntheticSchematic());
        await fs.writeFile(path.join(prefixLookalike, '1.21.6.schem'), syntheticSchematic());
        const agent = fakeAgent(makeBot().bot, root);

        const result = await executeCommand(agent, buildCommand('!findSchematicSite', {
            pack: 'synthetic-pack', prefix: '02',
        }));

        assert.match(result, /prefix 02 is ambiguous/i);
        assert.doesNotMatch(result, /#1 \(/, 'ambiguous selectors must not fall back to one matching asset');
        assert.equal(agent.schematicSiteMemory, undefined, 'candidate memory remains owned by the runtime session boundary');
    });
});

test('remembered option selection rejects stale world snapshots without relocating or mutating', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        const agent = fakeAgent(fixture.bot, root);
        await executeCommand(agent, buildCommand('!findSchematicSite', { pack: 'synthetic-pack', name: 'test-hall' }));
        fixture.world.set('0,64,0', { name: 'stone', stateId: 1, position: new TestVec3(0, 64, 0),
            diggable: true, boundingBox: 'block', getProperties: () => ({}) });

        const result = await executeCommand(agent, buildCommand('!buildSchematic', { option: 1 }));
        assert.match(result, /remembered site changed|unsafe|changed/i);
        assert.equal(fixture.placements, 0);
        assert.equal(fixture.world.get('0,64,0').name, 'stone');

        const repeated = await executeCommand(agent, buildCommand('!buildSchematic', { option: 1 }));
        assert.match(repeated, /remembered site options are unavailable|find sites again/i,
            'a stale selection cannot be replayed after failed fresh revalidation');
        assert.equal(fixture.placements, 0);
        assert.equal(fixture.world.get('0,64,0').name, 'stone');
    });
});

test('schematic listing rejects malformed native dimensions instead of displaying unvalidated metadata', async (t) => {
    await withCatalogue(t, async () => {
        const query = getCommand('!listSchematics');
        await assert.rejects(query.perform({}), /Invalid Sponge v2 schematic: Width must be a positive short dimension/);
    }, syntheticSchematic({ width: 0 }));
});

test('catalogue-to-build command resumes only eligible recovery on the original synthetic source', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot({ interruptFirstPlacement: true });
        const agent = fakeAgent(fixture.bot, root);
        const command = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall' });
        assert.equal(command.error, undefined);

        const paused = await executeCommand(agent, command);
        assert.match(paused, /paused after 1 confirmed cells/);
        assert.equal(fixture.placements, 1);

        fixture.bot.interrupt_code = false;
        fixture.bot.in_combat = false;
        const resumed = await executeCommand(agent, command);
        assert.match(resumed, /completed \(1 confirmed cells\)/);
        assert.equal(fixture.placements, 1, 'the retained completed cell is not placed twice');
    });
});

test('explicit cancellation drops pending recovery instead of reviving it on a repeated command', async (t) => {
    await withCatalogue(t, async ({ filePath, root }) => {
        const fixture = makeBot({ interruptFirstPlacement: true });
        const agent = fakeAgent(fixture.bot, root);
        agent.self_prompter = { isActive: () => false };
        agent.clearBotLogs = () => { fixture.bot.output = ''; };
        agent.actions.stop = async () => {};
        agent.actions.cancelResume = () => {};
        const command = buildCommand('buildSchematic', { pack: 'synthetic-pack', name: 'test-hall' });
        const paused = await executeCommand(agent, command);
        assert.match(paused, /paused after/);

        const stopped = await executeCommand(agent, buildCommand('!stop'));
        assert.match(stopped, /Agent stopped/);
        fixture.bot.interrupt_code = false;
        fixture.bot.in_combat = false;
        await fs.writeFile(filePath, Buffer.from('not an NBT document'));
        const rejected = await executeCommand(agent, command);
        assert.match(rejected, /Schematic build failed: .*NBT/i);
        assert.equal(fixture.placements, 1);
    });
});

test('fresh-agent startup snapshots persisted memory so explicit stop removes only that selection', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const record = { schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6',
            format: 'sponge', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate' };
        await fs.mkdir(path.join(root, 'tmp'));
        await fs.writeFile(path.join(root, 'tmp', 'last_schematic_op.json'), JSON.stringify(record));
        const fixture = makeBot();
        const agent = fakeAgent(fixture.bot, root);
        agent.self_prompter = { isActive: () => false };
        agent.clearBotLogs = () => {};
        agent.actions.stop = async () => {};
        agent.actions.cancelResume = () => {};

        await initializeSchematicMemorySelection(agent, {});
        assert.equal(fixture.placements, 0);
        assert.equal(agent.consentPrompts, 0);
        assert.match(await executeCommand(agent, buildCommand('!stop')), /Agent stopped/);
        assert.equal((await agent.schematicOperationMemory.read()).record, null);
        assert.equal(fixture.placements, 0);
        assert.equal(agent.consentPrompts, 0);
    });
});

test('stale fresh-agent stop and replacement cannot delete a newer published generation', async (t) => {
    for (const reason of ['explicit-stop', 'replacement']) await t.test(reason, async (t) => {
        await withCatalogue(t, async ({ root }) => {
            const record = { schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6',
                format: 'sponge', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate' };
            await fs.mkdir(path.join(root, 'tmp'));
            await fs.writeFile(path.join(root, 'tmp', 'last_schematic_op.json'), JSON.stringify(record));
            const agent = fakeAgent(makeBot().bot, root);
            await initializeSchematicMemorySelection(agent, {});

            const writer = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            const latest = { ...record, name: 'new-operation' };
            assert.equal(await writer.update(writer.beginOperation(), latest), true);
            cancelSchematicBuild(agent, reason);
            assert.deepEqual((await writer.read()).record, latest);
        });
    });
});

test('startup with continuation off does not inspect journal metadata', async () => {
    let reads = 0;
    await initializeSchematicMemorySelection({ schematicOperationMemory: { read() { reads++; } } },
        { schematic_continuation_policy: 'off' });
    assert.equal(reads, 0);
});

test('a stale startup snapshot cannot remove a journal published by another process', async (t) => {
    for (const sameRecord of [false, true]) await t.test(sameRecord ? 'identical record' : 'different record', async (t) => {
        await withCatalogue(t, async ({ root }) => {
            const record = { schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6',
                format: 'sponge', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate' };
            await fs.mkdir(path.join(root, 'tmp'));
            await fs.writeFile(path.join(root, 'tmp', 'last_schematic_op.json'), JSON.stringify(record));
            const agent = fakeAgent(makeBot().bot, root);
            await initializeSchematicMemorySelection(agent, {});
            const latest = sameRecord ? record : { ...record, name: 'other-process' };
            const modulePath = fileURLToPath(new URL('../../src/agent/library/schematic/operation-memory.js', import.meta.url));
            await execFileAsync(process.execPath, ['--input-type=module', '-e',
                'const {createSchematicOperationMemory} = await import(process.argv[1]); const memory = createSchematicOperationMemory({rootDir: process.argv[2], warn: () => {}}); if (!await memory.update(memory.beginOperation(), JSON.parse(process.argv[3]))) process.exit(1);',
                modulePath, root, JSON.stringify(latest)]);
            cancelSchematicBuild(agent, 'explicit-stop');
            assert.deepEqual((await agent.schematicOperationMemory.read()).record, latest);
        });
    });
});

test('build action keeps full placement behavior when valid shopping metadata is present', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        fixture.world.set('4,63,-2', { name: 'stone', stateId: 1, position: new TestVec3(4, 63, -2),
            diggable: true, boundingBox: 'block', getProperties: () => ({}) });
        const agent = fakeAgent(fixture.bot, root);
        const command = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall',
            orientation: 'east', x: 4.9, y: 64.8, z: -1.2, mode: 'delicate' });
        assert.equal(command.error, undefined);
        await executeCommand(agent, command);

        const { record } = await agent.schematicOperationMemory.read();
        assert.deepEqual(record, {
            schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6', format: 'sponge',
            origin: { x: 4, y: 64, z: -2 }, orientation: 'east', mode: 'delicate',
        });
        const build = getCommand('!buildSchematic');
        assert.ok(['mode', 'orientation', 'x', 'y', 'z', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth']
            .every((name) => Object.hasOwn(build.params, name)));
        assert.equal(getCommand('!continueSchematic')?.perform instanceof Function, true);
        assert.match(await executeCommand(agent, buildCommand('!continueSchematic', { continuationPolicy: 'off' })), /refused by off policy/);
        const partial = buildCommand('!buildSchematic', { pack: 'p', name: 'n', x: 1 });
        assert.match(partial.error, /requires all coordinate parameters together/);
        assert.match(buildCommand('!buildSchematic', { pack: 'p', name: 'n', x: Infinity, y: 0, z: 0 }).error, /must be finite/);
    }, syntheticSchematic({ shoppingSummary: [{ state: 'minecraft:stone', count: 1 }] }));
});

test('explicit continue action uses remembered selection and asks once after read-only analysis', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        const agent = fakeAgent(fixture.bot, root);
        const build = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall' });
        await executeCommand(agent, build);
        fixture.world.delete('0,64,0');

        const continued = await executeCommand(agent, buildCommand('!continueSchematic'));
        assert.match(continued, /continuation completed for synthetic-pack\/test-hall@1\.21\.6/);
        assert.equal(agent.consentPrompts, 1);
        assert.equal(fixture.placements, 2);
    });
});

test('stop during fresh continuation invalidates its selected generation without approving work', async (t) => {
    for (const replace of [false, true]) await t.test(replace ? 'newer generation survives' : 'selected generation is removed', async (t) => {
        await withCatalogue(t, async ({ root }) => {
            const record = { schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6',
                format: 'sponge', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate' };
            await fs.mkdir(path.join(root, 'tmp'));
            await fs.writeFile(path.join(root, 'tmp', 'last_schematic_op.json'), JSON.stringify(record));
            const fixture = makeBot();
            const agent = fakeAgent(fixture.bot, root);
            let selected;
            const promptStarted = new Promise((resolve) => { selected = resolve; });
            let answer;
            agent.requestSchematicContinuationConsent = () => {
                selected();
                return new Promise((resolve) => { answer = resolve; });
            };
            const continuing = executeCommand(agent, buildCommand('!continueSchematic'));
            await promptStarted;
            const writer = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            const latest = { ...record, name: 'new-operation' };
            if (replace) assert.equal(await writer.update(writer.beginOperation(), latest), true);
            cancelSchematicBuild(agent, 'explicit-stop');
            answer(true);
            await continuing;
            assert.deepEqual((await writer.read()).record, replace ? latest : null);
            assert.equal(fixture.placements, 0);
        });
    });
});

test('a stop while continuation selection is pending invalidates only the selected snapshot', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const record = { schemaVersion: 1, pack: 'synthetic-pack', name: 'test-hall', release: '1.21.6',
            format: 'sponge', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate' };
        await fs.mkdir(path.join(root, 'tmp'));
        await fs.writeFile(path.join(root, 'tmp', 'last_schematic_op.json'), JSON.stringify(record));
        const fixture = makeBot();
        const agent = fakeAgent(fixture.bot, root);
        const memory = agent.schematicOperationMemory;
        let release;
        let started;
        const readStarted = new Promise((resolve) => { started = resolve; });
        const gate = new Promise((resolve) => { release = resolve; });
        agent.schematicOperationMemory = { ...memory, async read() {
            const snapshot = await memory.read();
            started();
            await gate;
            return snapshot;
        } };
        const continuing = executeCommand(agent, buildCommand('!continueSchematic'));
        await readStarted;
        cancelSchematicBuild(agent, 'explicit-stop');
        release();
        await continuing;
        assert.equal((await memory.read()).record, null);
        assert.equal(fixture.placements, 0);
        assert.equal(agent.consentPrompts, 0);
    });
});

test('effective clearing build mode clears reviewed vegetation without a redundant prompt', async (t) => {
    await withCatalogue(t, async ({ root }) => {
        const fixture = makeBot();
        fixture.world.set('0,64,0', { name: 'short_grass', stateId: 2, position: new TestVec3(0, 64, 0),
            diggable: true, boundingBox: 'block', getProperties: () => ({}) });
        const agent = fakeAgent(fixture.bot, root);
        const command = buildCommand('!buildSchematic', { pack: 'synthetic-pack', name: 'test-hall', mode: 'clearing', radius: 0 });
        await executeCommand(agent, command);
        assert.equal(agent.consentPrompts, 0);
        assert.equal(fixture.world.get('0,64,0').name, 'stone');
    });
});

test('registered schematic command metadata exposes the documented named options', () => {
    const specs = getCommandSpec();
    const build = specs.find((command) => command.name === 'buildSchematic');
    const finder = specs.find((command) => command.name === 'findSchematicSite');
    const preview = specs.find((command) => command.name === 'previewSchematicMaterials');
    const continuation = specs.find((command) => command.name === 'continueSchematic');

    assert.deepEqual(build.params.map(({ name }) => name), [
        'pack', 'name', 'format', 'clearSite', 'mode', 'orientation', 'x', 'y', 'z',
        'continuationPolicy', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth',
        'gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits', 'prefix', 'option', 'search',
    ]);
    assert.deepEqual(finder.params.map(({ name }) => name), [
        'pack', 'name', 'prefix', 'format', 'orientation', 'x', 'y', 'z', 'options', 'maxTier', 'search',
        'radius', 'strategy', 'step', 'bisectDepth', 'minSpacing',
        'gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits',
    ]);
    assert.deepEqual(preview.params.map(({ name }) => name), ['pack', 'name', 'format']);
    assert.deepEqual(continuation.params.map(({ name }) => name), ['continuationPolicy']);
    assert.ok(build.params.filter(({ name }) => ['x', 'y', 'z'].includes(name)).every(({ optional }) => optional));
    assert.match(build.description, /clearing/);
    assert.match(build.params.find(({ name }) => name === 'mode').description, /clearing/);
    assert.doesNotMatch(JSON.stringify(build), /balanced/i);
});
