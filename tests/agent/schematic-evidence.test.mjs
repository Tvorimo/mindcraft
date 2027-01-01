import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { main, parseSchematicHarnessArgs, runHarness } from './schematic.js';

function args(extra = []) {
    return parseSchematicHarnessArgs(['--pack', 'pack', '--name', 'name', '--origin', '0,64,0', ...extra]);
}

function offline(dependencies = {}) {
    const bot = { entity: { position: { x: 0, y: 64, z: 0 } }, game: { dimension: 'overworld', gameMode: 'creative' },
        inventory: { items: () => [] }, quit() {} };
    return {
        bot,
        options: args(['--bounds', '0,64,0:0,64,0']),
        status: { status: 'running', result: 'running', phase: 'arguments' },
        dependencies: {
            initializeBot: () => bot,
            prepareAttestation: () => ({ attest: async () => {}, close: () => {} }),
            waitForSpawn: async () => {},
            waitForEvaluationChunks: async () => {},
            createSchematicCreativeItemAllocator: () => ({ ensureCreativeItem: () => {}, cleanup: async () => {} }),
            loadSchematic: () => ({ schematic: {}, source: Buffer.from('source'),
                entry: { pack: 'pack', name: 'name', version: '1', format: 'schem', path: 'name.schem' } }),
            evaluateSite: () => ({ site: { plan: { origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
                cells: [{ position: { x: 0, y: 64, z: 0 } }] } } }),
            createReachAccessAdapter: () => async () => {},
            createOperationMemory: () => ({}),
            executeSchematic: () => ({ status: 'completed' }),
            ...dependencies,
        },
    };
}

async function statusLog(t) {
    const directory = await fs.mkdtemp(path.resolve('tmp/schematic-evidence-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return path.join(directory, 'status.log');
}

test('CLI retains placement options and rejects unsafe cleanup geometry', () => {
    const options = parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--mode', 'raise', '--orientation', 'west',
        '--elevation', '4', '--teleport', '1,65,1', '--anchor', '1,63,1', '--bounds', '0,64,0:2,66,2', '--rcon-cleanup'],
    { MC_RCON_PASSWORD: 'test' });
    assert.equal(options.mode, 'raise');
    assert.equal(options.orientation, 'west');
    assert.deepEqual(options.teleport, { x: 1, y: 65, z: 1 });
    assert.deepEqual(args(['--bounds', '-1,0,-1:1,2,1']).bounds.max, { x: 1, y: 2, z: 1 });
    assert.throws(() => args(['--rcon-cleanup']), /explicit bounds/);
    assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--anchor', '0,64,0', '--bounds', '0,64,0:0,64,0', '--rcon-cleanup'],
        { MC_RCON_PASSWORD: 'test' }), /anchor must be outside/);
});

test('production pipeline emits completed success only after executor cleanup', async () => {
    const f = offline({ executeSchematic: (_bot, _schematic, execution) => {
        assert.equal(typeof execution.ensureAccess, 'function');
        assert.equal(typeof execution.placeCell, 'function');
        return { status: 'completed' };
    } });
    await runHarness(f.options, f.status, f.dependencies);
    assert.equal(f.status.status, 'completed');
    assert.equal(f.status.result, 'success');
    assert.equal(f.status.unresolvedTemporaryCount, 0);
});

test('failed execution reports known unresolved temporary blocks without claiming zero', async () => {
    const f = offline({
        placeSchematicCell: ({ onTemporaryPlaced, position }) => onTemporaryPlaced({ position }),
        executeSchematic: async (_bot, _schematic, execution) => {
            await execution.placeCell({ temporary: true, position: { x: 0, y: 64, z: 0 } });
            throw new Error('placement interrupted');
        },
    });
    await assert.rejects(runHarness(f.options, f.status, f.dependencies), /placement interrupted/);
    assert.equal(f.status.status, 'failed');
    assert.equal(f.status.result, 'failure');
    assert.equal(f.status.unresolvedTemporaryCount, 1);
});

test('an unconfirmed temporary placement cannot produce a successful result', async () => {
    const f = offline({ placeSchematicCell: () => {}, executeSchematic: async (_bot, _schematic, execution) => {
        await execution.placeCell({ temporary: true, position: { x: 0, y: 64, z: 0 } });
        return { status: 'completed' };
    } });
    await assert.rejects(runHarness(f.options, f.status, f.dependencies), /did not clean/);
    assert.equal(f.status.unresolvedTemporaryCount, null);
    assert.equal(f.status.phase, 'execution');
});

test('failed non-operator attestation prevents RCON and execution', async () => {
    let rconCreated = false;
    const f = offline({ prepareAttestation: () => ({ attest: () => Promise.reject(new Error('operator permission detected')), close: () => {} }),
        createRcon: () => { rconCreated = true; } });
    f.options.rconCleanup = true;
    await assert.rejects(runHarness(f.options, f.status, f.dependencies), /operator permission/);
    assert.equal(rconCreated, false);
    assert.equal(f.status.phase, 'attestation');
    assert.equal(f.status.unresolvedTemporaryCount, 0);
});

test('bounded RCON cleanup and emitted evidence remain scoped and secret-safe', async (t) => {
    const secret = 'evidence-secret-481';
    const statusLogPath = await statusLog(t);
    const f = offline({
        createRcon: () => ({ connect: () => Promise.resolve(), close() {}, command: (command) => {
            if (command.startsWith('minecraft:fill ')) fCommands.push(command);
            if (command.startsWith('gamemode ')) return "Set ProbeBuilder's game mode to Creative Mode";
            return 'Successfully filled 1 block(s)';
        } }),
    });
    const fCommands = [];
    const output = [];
    await main(['--pack', 'pack', '--name', 'name', '--origin', '0,64,0', '--bounds', '0,64,0:0,64,0', '--rcon-cleanup'], {
        env: { MC_RCON_PASSWORD: secret }, dependencies: { ...f.dependencies, statusLogPath }, emit: (line) => output.push(line),
    });
    const evidence = JSON.parse(output.at(-1));
    assert.deepEqual(fCommands, ['minecraft:fill 0 64 0 0 64 0 air']);
    assert.equal(evidence.status, 'completed');
    assert.equal(evidence.result, 'success');
    assert.equal(evidence.unresolvedTemporaryCount, 0);
    assert.deepEqual(evidence.rconCleanup, { attempted: 1, confirmed: 1, errors: 0 });
    assert.equal((await fs.readFile(statusLogPath, 'utf8')).includes(secret), false);
});

test('failure evidence redacts credentials and leaves unresolved temporary count unknown', async (t) => {
    const secret = 'private-rcon-credential-582';
    const statusLogPath = await statusLog(t);
    const f = offline({
        placeSchematicCell: () => { throw new Error(`placement failed password=${secret}`); },
        executeSchematic: (_bot, _schematic, execution) => execution.placeCell({ temporary: true, position: { x: 0, y: 64, z: 0 } }),
    });
    const output = [];
    await assert.rejects(main(['--pack', 'pack', '--name', 'name', '--origin', '0,64,0'], {
        env: { MC_RCON_PASSWORD: secret }, dependencies: { ...f.dependencies, statusLogPath }, emit: (line) => output.push(line),
    }), /placement failed/);
    const evidence = JSON.parse(output.at(-1));
    assert.equal(evidence.status, 'failed');
    assert.equal(evidence.result, 'failure');
    assert.equal(evidence.unresolvedTemporaryCount, null);
    assert.equal(evidence.error.includes(secret), false);
    assert.equal(evidence.error.includes('[redacted]'), true);
    assert.equal((await fs.readFile(statusLogPath, 'utf8')).includes(secret), false);
});
