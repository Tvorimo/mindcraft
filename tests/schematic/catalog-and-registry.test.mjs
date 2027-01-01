// Tests configuration, catalogs, registries, NBT, schematic formats, and transforms.

await import('../agent/schematic-evidence.test.mjs');

// Original source: config.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const { EventEmitter } = await import('node:events');
    const { spawnSync } = await import('node:child_process');
    const runtimeSettings = (await import('../../settings.js')).default;
    const agentSettingsModule = await import('../../src/agent/settings.js');
    const agentSettings = agentSettingsModule.default;
    const { setSettings } = agentSettingsModule;
    const { DEFAULT_SCHEMATICS_DIR, RUNTIME_ROOT, resolveSchematicsDirectory } = await import('../../src/agent/library/schematic/config.js');
    const { discoverSchematics } = await import('../../src/agent/library/schematic/catalog.js');
    const { createActiveRegistryAdapter, requireExactJavaRelease } = await import('../../src/agent/library/schematic/registry.js');
    const { parseSchematicHarnessArgs, parseRconConfig, parseInclusiveBounds, isWithinInclusiveBounds,
        runAllowlistedRconCommand, inclusiveFillChunks, preflightSchematicHarnessOptions,
        attestOwnEntityNonOperator, prepareOwnEntityAttestation, initializeSchematicHarnessBot,
        waitForSchematicEvaluationChunks, runHarness, createHarnessStatus,
        MAX_RCON_FILL_VOLUME, MAX_RCON_CLEANUP_VOLUME } =
        await import('../agent/schematic.js');
    const Vec3 = (await import('vec3')).Vec3;

    test('schematic agent CLI parsing is import-safe and requires an exact pack/name selector', () => {
        assert.throws(() => parseSchematicHarnessArgs([]), /--pack and --name are required/);
        const options = parseSchematicHarnessArgs(['--pack', 'pack-a', '--name', 'build-a']);
        assert.equal(options.username, 'ProbeBuilder');
        assert.equal(options.orientation, 'north');
        assert.equal(options.elevation, 0);
        assert.equal(options.mode, 'delicate');
        assert.deepEqual(parseRconConfig({ MC_RCON_PASSWORD: 'test' }), {
            host: 'host.docker.internal', port: 25_575, password: 'test',
        });
        assert.deepEqual(parseSchematicHarnessArgs(['--help']).help, true);
        assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--teleport', '1,2,3'], {}),
            /MC_RCON|RCON/);
        assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--rcon-cleanup',
            '--bounds', '0,0,0:1,1,1'], {}), /MC_RCON|RCON/);
        assert.deepEqual(parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--teleport', '1,2,3'],
            { MC_RCON_HOST: 'example', MC_RCON_PORT: '25575', MC_RCON_PASSWORD: 'test' }).teleport, { x: 1, y: 2, z: 3 });
        assert.deepEqual(parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--bounds',
            '-114,156,40:-14,256,140'], {}).bounds, {
            min: { x: -114, y: 156, z: 40 }, max: { x: -14, y: 256, z: 140 },
        });
        assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--mode', 'unsafe']), /--mode/);
        assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--rcon-cleanup']), /requires explicit --bounds/);
        assert.throws(() => parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--rcon-cleanup',
            '--bounds', '0,0,0:101,101,101'], {}), /cleanup volume/);
        const cleanupOptions = parseSchematicHarnessArgs(['--pack', 'p', '--name', 'n', '--rcon-cleanup',
            '--bounds', '-114,156,40:-14,256,140'],
        { MC_RCON_PASSWORD: 'test' });
        assert.equal(preflightSchematicHarnessOptions(cleanupOptions), cleanupOptions);
        assert.equal(cleanupOptions.rconCleanup, true);
        assert.deepEqual(parseRconConfig({ MC_RCON_HOST: 'example.test', MC_RCON_PORT: '12345', MC_RCON_PASSWORD: 'test' }), {
            host: 'example.test', port: 12345, password: 'test',
        });
        for (const env of [
            { MC_RCON_HOST: '', MC_RCON_PASSWORD: 'secret' },
            { MC_RCON_HOST: ' example.test ', MC_RCON_PASSWORD: 'secret' },
            ...['', '0', '65536', 'invalid'].map((MC_RCON_PORT) => ({ MC_RCON_PORT, MC_RCON_PASSWORD: 'secret' })),
        ]) {
            assert.throws(() => parseRconConfig(env), (error) => {
                assert.match(error.message, /valid RCON host\/port settings/);
                assert.equal(error.message.includes(env.MC_RCON_PASSWORD), false);
                return true;
            });
        }
        const help = spawnSync(process.execPath, ['tests/agent/schematic.js', '--help'], { encoding: 'utf8', timeout: 5000 });
        assert.equal(help.status, 0, help.stderr);
        assert.match(help.stdout, /--bounds minX,minY,minZ:maxX,maxY,maxZ/);
        assert.match(help.stdout, /--host <host>/);
        assert.match(help.stdout, /--port <port>/);
    });

    test('schematic harness waits for bounded transformed footprint columns before evaluation', async () => {
        const botSocket = new EventEmitter();
        const loadedColumns = new Set();
        const requested = [];
        const world = new EventEmitter();
        world.getColumnAt = (position) => {
            const key = `${Math.floor(position.x / 16)},${Math.floor(position.z / 16)}`;
            requested.push(key);
            return loadedColumns.has(key) ? {} : null;
        };
        const bot = { entity: { position: { x: 15, y: 64, z: 15 } }, version: '1.21.6', game: { dimension: 'overworld' },
            world, _client: { socket: botSocket, end: () => botSocket.emit('close') }, quit: () => {} };
        const options = { username: 'ProbeBuilder', host: 'localhost', port: 25565, origin: { x: 15, y: 64, z: 15 },
            bounds: parseInclusiveBounds('0,0,0:31,255,31'), pack: 'pack', name: 'name', orientation: 'north',
            elevation: 0, mode: 'delicate', rconCleanup: false };
        let evaluations = 0;
        const dependencies = { initializeBot: () => bot,
            prepareAttestation: () => ({ attest: async () => {}, close: () => {} }), waitForSpawn: async () => {},
            loadSchematic: () => ({ schematic: { origin: options.origin, size: { x: 1, y: 1, z: 1 } } }),
            evaluateSite: () => { evaluations++; throw new Error('evaluation reached'); }, closeTimeoutMs: 5, chunkWaitTimeoutMs: 100 };
        const run = runHarness(options, createHarnessStatus(), dependencies);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(evaluations, 0);
        assert.deepEqual([...new Set(requested)], ['0,0', '0,1', '1,0', '1,1']);
        for (const key of ['0,0', '1,0', '0,1']) {
            const [chunkX, chunkZ] = key.split(',').map(Number);
            loadedColumns.add(key);
            world.emit('chunkColumnLoad', new Vec3(chunkX * 16, 0, chunkZ * 16));
        }
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(evaluations, 0);
        loadedColumns.add('1,1');
        world.emit('chunkColumnLoad', new Vec3(16, 0, 16));
        await assert.rejects(run, /evaluation reached/);
        assert.equal(evaluations, 1);
        assert.equal(world.listenerCount('chunkColumnLoad'), 0);
    });

    test('chunk readiness catches load events during recheck and after an unloaded recheck', async () => {
        const duringCheck = new EventEmitter();
        let hasDuringColumn = false;
        duringCheck.getColumnAt = (position) => {
            if (!hasDuringColumn) {
                hasDuringColumn = true;
                duringCheck.emit('chunkColumnLoad', new Vec3(0, 0, 0));
            }
            return hasDuringColumn ? {} : null;
        };
        await waitForSchematicEvaluationChunks({ world: duringCheck }, { origin: { x: 0, y: 0, z: 0 },
            size: { x: 1, y: 1, z: 1 } }, { mode: 'clearing', timeoutMs: 50 });
        assert.equal(duringCheck.listenerCount('chunkColumnLoad'), 0);

        const afterCheck = new EventEmitter();
        let loaded = false;
        afterCheck.getColumnAt = () => loaded ? {} : null;
        const waiting = waitForSchematicEvaluationChunks({ world: afterCheck }, { origin: { x: 0, y: 0, z: 0 },
            size: { x: 1, y: 1, z: 1 } }, { mode: 'clearing', timeoutMs: 50 });
        await new Promise((resolve) => setImmediate(resolve));
        loaded = true;
        afterCheck.emit('chunkColumnLoad', new Vec3(0, 0, 0));
        await waiting;
        assert.equal(afterCheck.listenerCount('chunkColumnLoad'), 0);
    });

    test('chunk readiness times out and removes its listener when a required column stays unloaded', async () => {
        const world = new EventEmitter();
        world.getColumnAt = () => null;
        await assert.rejects(waitForSchematicEvaluationChunks({ world }, { origin: { x: 0, y: 0, z: 0 },
            size: { x: 1, y: 1, z: 1 } }, { mode: 'clearing', timeoutMs: 10 }), /timed out waiting for 1/);
        assert.equal(world.listenerCount('chunkColumnLoad'), 0);
    });

    test('schematic server and RCON hosts accept DNS and IP literals and reject malformed values', () => {
        const args = ['--pack', 'pack-a', '--name', 'build-a'];
        const previousAgentSettings = { ...agentSettings };
        const previousRuntimeSettings = { ...runtimeSettings };
        for (const host of ['localhost', 'host.docker.internal', 'mc-1.Example.com.', '123.example', '127.0.0.1',
            '255.255.255.255', '::1', '2001:db8::1', `${'a'.repeat(63)}.example`]) {
            assert.equal(parseSchematicHarnessArgs([...args, '--host', host], {}).host, host);
            assert.equal(parseRconConfig({ MC_RCON_HOST: host, MC_RCON_PASSWORD: 'secret' }).host, host);
        }
        for (const host of ['', ' ', '\t\n', ' host', 'host ', 'host name', 'host\tname', 'host\0name', 'host\u0085name',
            'host\n.example', 'host/name', 'host\\name', '.example', 'example..com', '-host', 'host-', 'bad_.example',
            `${'a'.repeat(64)}.example`, `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}`,
            '256.1.1.1', '1.2.3.999', '01.2.3.4', '127.1', '1.2.3', '1.2.3.4.5',
            'host:25565', '[::1]', '2001:db8:::1']) {
            assert.throws(() => parseSchematicHarnessArgs([...args, '--host', host], { MC_RCON_PASSWORD: 'secret' }),
                (error) => {
                    assert.match(error.message, /--host/);
                    assert.equal(error.message.includes('secret'), false);
                    return true;
                }, `host ${JSON.stringify(host)} should be rejected`);
            assert.throws(() => parseRconConfig({ MC_RCON_HOST: host, MC_RCON_PASSWORD: 'secret' }),
                (error) => {
                    assert.match(error.message, /RCON/);
                    assert.equal(error.message.includes('secret'), false);
                    return true;
                }, `RCON host ${JSON.stringify(host)} should be rejected`);
            assert.throws(() => parseSchematicHarnessArgs([...args, '--teleport', '1,2,3'],
                { MC_RCON_HOST: host, MC_RCON_PASSWORD: 'secret' }), /RCON/);
        }
        assert.throws(() => parseRconConfig({ MC_RCON_HOST: 42, MC_RCON_PASSWORD: 'secret' }), /RCON/);
        assert.deepEqual(agentSettings, previousAgentSettings);
        assert.deepEqual(runtimeSettings, previousRuntimeSettings);
    });

    test('schematic server defaults and explicit targets reach bot initialization without connecting', () => {
        const previousAgentSettings = { ...agentSettings };
        try {
            setSettings({ host: 'previous.example', port: 1234, marker: 'unchanged' });
            const expectedSettings = { ...agentSettings };
            const cases = [
                { args: [], host: runtimeSettings.host, port: runtimeSettings.port },
                { args: ['--host', 'host.docker.internal', '--port', '25565'], host: 'host.docker.internal', port: 25565 },
                { args: ['--host', '127.0.0.1'], host: '127.0.0.1', port: runtimeSettings.port },
                { args: ['--host', '::1'], host: '::1', port: runtimeSettings.port },
            ];
            for (const { args, host, port } of cases) {
                const options = parseSchematicHarnessArgs(['--pack', 'pack-a', '--name', 'build-a', ...args]);
                assert.equal(options.host, host);
                assert.equal(options.port, port);
                const bot = initializeSchematicHarnessBot(options, (username) => {
                    assert.equal(username, options.username);
                    assert.equal(agentSettings.host, host);
                    assert.equal(agentSettings.port, port);
                    return { host: agentSettings.host, port: agentSettings.port };
                });
                assert.deepEqual(bot, { host, port });
                assert.deepEqual(agentSettings, expectedSettings);
            }
            const failure = new Error('initialization failed');
            assert.throws(() => initializeSchematicHarnessBot({ username: 'ProbeBuilder', host: 'other.example', port: 5555 }, () => {
                assert.equal(agentSettings.host, 'other.example');
                assert.equal(agentSettings.port, 5555);
                throw failure;
            }), (error) => error === failure);
            assert.deepEqual(agentSettings, expectedSettings);
            setSettings({ marker: 'host and port absent' });
            initializeSchematicHarnessBot({ username: 'ProbeBuilder', host: 'example.test', port: 25565 }, () => ({}));
            assert.deepEqual(agentSettings, { marker: 'host and port absent' });
            assert.throws(() => initializeSchematicHarnessBot({ username: 'ProbeBuilder', host: 'example.test', port: 25565 }, () => {
                throw failure;
            }), (error) => error === failure);
            assert.deepEqual(agentSettings, { marker: 'host and port absent' });
        } finally {
            setSettings(previousAgentSettings);
        }
    });

    test('real bot initialization forwards selected options without a socket or settings leakage', () => {
        const script = `
            import assert from 'node:assert/strict';
            import { EventEmitter } from 'node:events';
            import { registerHooks } from 'node:module';
            globalThis.fakeCreateBot = (options) => {
                const bot = new EventEmitter();
                bot.options = { ...options };
                bot._client = new EventEmitter();
                bot._client.write = () => {};
                bot.loadPlugin = () => {};
                return bot;
            };
            registerHooks({ resolve(specifier, context, next) {
                if (specifier === 'mineflayer' && context.parentURL?.endsWith('/src/utils/mcdata.js')) {
                    return { url: 'data:text/javascript,export const createBot = globalThis.fakeCreateBot', shortCircuit: true };
                }
                return next(specifier, context);
            } });
            const { default: settings, setSettings } = await import('./src/agent/settings.js');
            const { initializeSchematicHarnessBot } = await import('./tests/agent/schematic.js');
            setSettings({ host: 'previous.example', port: 1234, auth: 'offline' });
            const before = { ...settings };
            const bot = initializeSchematicHarnessBot({ username: 'ProbeBuilder', host: '::1', port: 25566 });
            assert.deepEqual(settings, before);
            assert.equal(bot.options.username, 'ProbeBuilder');
            assert.equal(bot.options.host, '::1');
            assert.equal(bot.options.port, 25566);
            assert.equal(bot.options.auth, 'offline');
        `;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script],
            { cwd: process.cwd(), encoding: 'utf8', timeout: 5000 });
        assert.equal(result.status, 0, result.stderr);
    });

    test('inclusive harness bounds include their maximum corner and reject out-of-range targets', () => {
        const bounds = parseInclusiveBounds('-2,4,8:3,9,12');
        assert.equal(isWithinInclusiveBounds({ x: -2, y: 4, z: 8 }, bounds), true);
        assert.equal(isWithinInclusiveBounds({ x: 3, y: 9, z: 12 }, bounds), true);
        assert.equal(isWithinInclusiveBounds({ x: 4, y: 9, z: 12 }, bounds), false);
        assert.deepEqual(parseInclusiveBounds('-30000000,-30000000,-30000000:30000000,30000000,30000000'), {
            min: { x: -30000000, y: -30000000, z: -30000000 },
            max: { x: 30000000, y: 30000000, z: 30000000 },
        });
        assert.deepEqual(parseInclusiveBounds('1,1,1:1,1,1').min, { x: 1, y: 1, z: 1 });
        for (const value of ['0,0,0:-1,1,1', '0,0,0:1,-1,1', '0,0,0:1,1,-1']) {
            assert.throws(() => parseInclusiveBounds(value), /minimums/);
        }
        for (const value of [undefined, '', '0,0,0,1,1,1', '0,0:0,1,1', '0,0,0:1,1',
            '0,0,0:1,1,1:2,2,2', '0,0,0::1,1,1']) {
            assert.throws(() => parseInclusiveBounds(value), /--bounds must be/);
        }
        for (const value of ['0,,0:1,1,1', '0,0,0:1.0,1,1', '0,0,0:1, 1,1', '0,0,0:+1,1,1']) {
            assert.throws(() => parseInclusiveBounds(value), /must be an integer/);
        }
        for (const value of ['-30000001,0,0:1,1,1', '0,0,0:30000001,1,1', '0,0,0:9007199254740992,1,1']) {
            assert.throws(() => parseInclusiveBounds(value), /outside the supported coordinate range/);
        }
    });

    test('own-entity operator attestation accepts only non-op evidence and fails closed', () => {
        const packet = (entityId, entityStatus) => ({ entityId, entityStatus });
        const own = { entityId: 7, packets: [packet(7, 24)] };
        assert.equal(attestOwnEntityNonOperator(own), 'own-entity status 24');
        assert.equal(attestOwnEntityNonOperator({ ...own, packets: [packet(8, 28), packet(7, 24)] }), 'own-entity status 24');
        for (const status of [25, 26, 27, 28]) {
            assert.throws(() => attestOwnEntityNonOperator({ ...own, packets: [packet(7, 24), packet(7, status)] }), /operator permission/);
        }
        for (const packets of [[packet(8, 24)], [packet(7, 22)], [packet(7, 23)], [packet(7, 29)]]) {
            assert.throws(() => attestOwnEntityNonOperator({ entityId: 7, packets }), /could not be established/);
        }
        assert.throws(() => attestOwnEntityNonOperator({ packets: [packet(7, 24)] }), /could not be established/);
        assert.throws(() => attestOwnEntityNonOperator({ declaredCommands: ['help', 'say'] }), /could not be established/);
        assert.throws(() => attestOwnEntityNonOperator({ declaredCommands: ['custom-command'] }), /could not be established/);
        assert.throws(() => attestOwnEntityNonOperator({ declaredCommands: ['help', 'minecraft:op'] }), /operator-only/);
        assert.throws(() => attestOwnEntityNonOperator({ ...own, declaredCommands: ['help', 'op'] }), /operator-only/);
        assert.throws(() => attestOwnEntityNonOperator(), /could not be established/);
    });

    test('attestation captures own packets before entity initialization and removes listeners', async () => {
        const client = new EventEmitter();
        const bot = { _client: client };
        const attestation = prepareOwnEntityAttestation(bot, 20);
        client.emit('entity_status', { entityId: 8, entityStatus: 24 });
        client.emit('entity_status', { entityId: 7, entityStatus: 24 });
        bot.entity = { id: 7 };
        assert.equal(await attestation.attest(), 'own-entity status 24');
        assert.equal(client.listenerCount('entity_status'), 0);
        assert.equal(client.listenerCount('declare_commands'), 0);

        const rejected = prepareOwnEntityAttestation(bot, 10);
        client.emit('entity_status', { entityId: 7, entityStatus: 24 });
        client.emit('declare_commands', { rootIndex: 0, nodes: [{ children: [1] }, { name: 'minecraft:op' }] });
        await assert.rejects(rejected.attest(), /operator-only/);
        assert.equal(client.listenerCount('entity_status'), 0);
        assert.equal(client.listenerCount('declare_commands'), 0);

        const ambiguous = prepareOwnEntityAttestation(bot, 10);
        client.emit('entity_status', { entityId: 8, entityStatus: 24 });
        client.emit('declare_commands', { rootIndex: 0, nodes: [{ children: [1] }, { name: 'help' }] });
        await assert.rejects(ambiguous.attest(), /could not be established/);
        assert.equal(client.listenerCount('entity_status'), 0);
        assert.equal(client.listenerCount('declare_commands'), 0);

        const operator = prepareOwnEntityAttestation(bot, 10);
        client.emit('entity_status', { entityId: 7, entityStatus: 28 });
        await assert.rejects(operator.attest(), /operator permission/);
        assert.equal(client.listenerCount('entity_status'), 0);
        assert.equal(client.listenerCount('declare_commands'), 0);
    });

    test('command-spec import failure replies with an empty list without unhandled rejection', () => {
        const script = `
            import assert from 'node:assert/strict';
            import { registerHooks } from 'node:module';
            const handlers = new Map();
            globalThis.testSocket = {
                on(name, fn) { handlers.set(name, fn); if (name === 'connect') queueMicrotask(fn); },
                emit(name, ...args) { if (name === 'get-settings') args.at(-1)({ settings: {} }); }
            };
            registerHooks({ resolve(specifier, context, next) {
                if (context.parentURL?.endsWith('/src/agent/mindserver_proxy.js')) {
                    if (specifier === 'socket.io-client') return { url: 'data:text/javascript,export const io = () => globalThis.testSocket', shortCircuit: true };
                    if (specifier === './commands/index.js') throw new Error('simulated import failure');
                }
                return next(specifier, context);
            } });
            const { serverProxy } = await import('./src/agent/mindserver_proxy.js');
            await serverProxy.connect('test', 1);
            let calls = 0;
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('missing response')), 1000);
                handlers.get('get-commands')((commands) => { calls++; clearTimeout(timer); assert.deepEqual(commands, []); resolve(); });
            });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(calls, 1);
        `;
        const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script],
            { cwd: process.cwd(), encoding: 'utf8', timeout: 5000 });
        assert.equal(result.status, 0, result.stderr);
    });

    test('RCON harness accepts only self-creative, bounded self-teleport, and volume-limited air fills', async () => {
        const bounds = parseInclusiveBounds('0,0,0:63,31,63');
        const commands = [];
        const rcon = { run: (command) => { commands.push(command); return Promise.resolve('ok'); } };
        const context = { username: 'ProbeBuilder', bounds };
        assert.equal(await runAllowlistedRconCommand(rcon, 'gamemode creative ProbeBuilder', context), 'ok');
        assert.equal(await runAllowlistedRconCommand(rcon, 'tp ProbeBuilder 63 31 63', context), 'ok');
        assert.equal(await runAllowlistedRconCommand(rcon, 'fill 0 0 0 31 31 31 air', context), 'ok');
        for (const command of ['list', 'gamemode survival ProbeBuilder', 'gamemode creative OtherPlayer',
            'op ProbeBuilder', 'tp OtherPlayer 1 2 3', 'tp ProbeBuilder 64 0 0',
            'fill 0 0 0 32 31 31 air', 'fill 0 0 0 63 31 63 stone']) {
            await assert.rejects(runAllowlistedRconCommand(rcon, command, context));
        }
        assert.equal(commands.length, 3);
        const chunks = [...inclusiveFillChunks(parseInclusiveBounds('0,0,0:32,0,0'))];
        assert.equal(chunks.length, 2);
        assert.ok(chunks.every(({ from, to }) => (to.x - from.x + 1) <= MAX_RCON_FILL_VOLUME));
        assert.deepEqual(chunks.at(-1), { from: { x: 32, y: 0, z: 0 }, to: { x: 32, y: 0, z: 0 } });

        const requestedBounds = parseInclusiveBounds('-114,156,40:-14,256,140');
        const requestedVolume = 101 ** 3;
        assert.equal(requestedVolume, 1_030_301);
        assert.ok(requestedVolume <= MAX_RCON_CLEANUP_VOLUME);
        const cleanupChunks = [...inclusiveFillChunks(requestedBounds)];
        assert.equal(cleanupChunks.length, 64);
        assert.equal(cleanupChunks.reduce((volume, { from, to }) => volume +
            (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1), 0), requestedVolume);
        assert.ok(cleanupChunks.every(({ from, to }) =>
            (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1) <= MAX_RCON_FILL_VOLUME));
    });

    test('SCHEMATICS_DIR environment value overrides configuration', () => {
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: 'external-content' },
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'external-content'));
    });

    test('configured relative paths resolve from the runtime root', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'configured-content'));
    });

    test('default content path is rooted at the runtime repository rather than the working directory', () => {
        const alternateRuntimeRoot = path.join(RUNTIME_ROOT, 'test-fixture-runtime-root');
        assert.equal(DEFAULT_SCHEMATICS_DIR, path.join(RUNTIME_ROOT, 'schematics', 'packs'));
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: {},
            projectRoot: alternateRuntimeRoot,
        }), path.join(alternateRuntimeRoot, 'schematics', 'packs'));
    });

    test('blank overrides fall through to the tracked runtime pack directory', () => {
        assert.equal(resolveSchematicsDirectory({ env: {}, config: {} }), DEFAULT_SCHEMATICS_DIR);
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: '   ' },
            config: { schematics_dir: '' },
        }), DEFAULT_SCHEMATICS_DIR);
    });

    test('the empty default pack directory stays empty and never searches the former scratch path', async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-default-root-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const defaultDirectory = path.join(root, 'schematics', 'packs');
        const formerDirectory = path.join(root, 'tmp', 'schematics');
        await fs.mkdir(defaultDirectory, { recursive: true });
        await fs.writeFile(path.join(defaultDirectory, '.gitkeep'), '');
        await fs.mkdir(formerDirectory, { recursive: true });
        await fs.mkdir(path.join(formerDirectory, 'legacy-pack', 'legacy-schematic'), { recursive: true });

        const catalog = await discoverSchematics({ env: {}, config: {}, projectRoot: root });
        assert.equal(catalog.directory, defaultDirectory);
        assert.deepEqual(catalog.entries, []);
        assert.equal(catalog.warnings[0].code, 'empty-directory');
    });

    test('the former scratch directory remains selectable explicitly through settings', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'tmp/schematics' },
        }), path.join(RUNTIME_ROOT, 'tmp', 'schematics'));
    });

    test('absolute overrides are preserved', () => {
        const absoluteDirectory = path.resolve(RUNTIME_ROOT, '..', 'external-schematics');
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: absoluteDirectory },
            config: {},
        }), absoluteDirectory);
    });

    test('exact Java release validation rejects aliases and non-release identifiers', () => {
        assert.equal(requireExactJavaRelease('1.21.6'), '1.21.6');
        assert.equal(requireExactJavaRelease('1.21'), '1.21');
        assert.equal(requireExactJavaRelease('1.8.9'), '1.8.9');
        assert.equal(requireExactJavaRelease('9.123.45'), '9.123.45');
        for (const version of ['auto', 'latest', '1.21.x', '1.21.6-pre1', '24w14a', '767',
            '01.21', '1.021', '1.21.6.1', '1.21\n', '', null]) {
            assert.throws(() => requireExactJavaRelease(version), /exact Java release required/);
        }
    });

    test('active registry adapter retains the bot registry identity and reads its own entries', () => {
        const stone = { name: 'stone', id: 1 };
        const registry = {
            blocksByName: Object.assign(Object.create({ inherited: { name: 'wrong' } }), { stone }),
            blocksByStateId: [stone],
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

        assert.equal(adapter.release, '1.21.6');
        assert.equal(adapter.registry, registry);
        assert.equal(adapter.getBlockByName('stone'), stone);
        assert.equal(adapter.getBlockByName('inherited'), undefined);
        assert.equal(adapter.getBlockByStateId(0), stone);
        assert.equal(adapter.getBlockByStateId(-1), undefined);
        assert.equal(Object.isFrozen(adapter), true);
    });

    test('active registry adapter accepts an exact two-component release', () => {
        const registry = {};
        const adapter = createActiveRegistryAdapter({ version: '1.21', registry });
        assert.equal(adapter.release, '1.21');
        assert.equal(adapter.registry, registry);
    });

    test('active registry adapter rejects a missing or invalid bot release or registry', () => {
        for (const version of [undefined, 'auto', '1.21.x', '1.21\n']) {
            assert.throws(() => createActiveRegistryAdapter({ version, registry: {} }), /exact Java release required/);
        }
        assert.throws(() => createActiveRegistryAdapter({ version: '1.21.6' }), /active bot registry required/);
    });
})();

// Original source: catalog.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const { discoverSchematics, selectSchematic, selectSchematicByPrefix } = await import('../../src/agent/library/schematic/catalog.js');
    const { RUNTIME_ROOT } = await import('../../src/agent/library/schematic/config.js');

    const byte = (value) => Buffer.from([value & 0xff]);
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const string = (value) => {
        const data = Buffer.from(value);
        const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length);
        return Buffer.concat([length, data]);
    };
    const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
    const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
    const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

    async function createFixture(t) {
        const tempParent = path.join(RUNTIME_ROOT, 'tmp');
        await fs.mkdir(tempParent, { recursive: true });
        const root = await fs.mkdtemp(path.join(tempParent, 'schematic-catalog-test-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        return root;
    }

    async function addSchematic(root, pack, name, release, extension = '.schem') {
        const file = path.join(root, pack, name, `${release}${extension}`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const document = extension === '.schematic'
            ? compound('', [tag(3, 'DataVersion', int(1234)), tag(2, 'Width', short(1)),
                tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                byteArray('Blocks', [1]), byteArray('Data', [0])])
            : compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
                tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
                byteArray('BlockData', [0])]);
        await fs.writeFile(file, document);
        return file;
    }

    test('environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases', async (t) => {
        const root = await createFixture(t);
        const environmentDirectory = path.join(root, 'environment');
        const configuredDirectory = path.join(root, 'configured');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.20.4');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.21.6');
        await addSchematic(environmentDirectory, 'pack-beta', 'tower', '1.21');
        await addSchematic(configuredDirectory, 'ignored-pack', 'wrong-source', '1.21.6');

        const catalog = await discoverSchematics({
            env: { SCHEMATICS_DIR: environmentDirectory },
            config: { schematics_dir: configuredDirectory },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(environmentDirectory));
        assert.deepEqual(catalog.entries.map(({ pack, name, version }) => `${pack}/${name}@${version}`), [
            'pack-alpha/house@1.20.4',
            'pack-alpha/house@1.21.6',
            'pack-beta/tower@1.21',
        ]);
        assert.deepEqual(catalog.warnings, []);
        assert.equal(selectSchematic(catalog, { pack: 'pack-alpha', name: 'house', version: '1.21.6' }).version, '1.21.6');
    });

    test('configured relative paths resolve through the shared directory configuration', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-three', 'bridge', '1.20');
        const relative = path.relative(RUNTIME_ROOT, root);

        const catalog = await discoverSchematics({
            env: {},
            config: { schematics_dir: relative },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(root));
        assert.equal(catalog.entries[0].pack, 'pack-three');
    });

    test('missing and empty optional directories return distinct structured warnings', async (t) => {
        const root = await createFixture(t);
        const missing = await discoverSchematics({ env: { SCHEMATICS_DIR: path.join(root, 'missing') }, config: {}, projectRoot: RUNTIME_ROOT });
        const empty = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.deepEqual(missing.entries, []);
        assert.equal(missing.warnings[0].code, 'missing-directory');
        assert.deepEqual(empty.entries, []);
        assert.equal(empty.warnings[0].code, 'empty-directory');
    });

    test('selection honors pack, exact release and format without fallback', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schematic');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20.4' }), /ambiguous/);
        assert.equal(selectSchematic(catalog, {
            pack: 'pack-one', name: 'hall', version: '1.20.4', format: 'mcedit',
        }).format, 'mcedit');
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20' }), /unavailable/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: 'latest' }), /exact Java release required/);
        assert.throws(() => selectSchematic(catalog, { pack: '../pack-one', name: 'hall', version: '1.20.4' }), /safe pack name required/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: '../hall', version: '1.20.4' }), /safe schematic name required/);
    });

    test('catalog ingress rejects symlink roots, pack paths and schematic files', async (t) => {
        const root = await createFixture(t);
        const outside = path.join(root, 'outside');
        await addSchematic(outside, 'pack-outside', 'house', '1.21.6');
        const content = path.join(root, 'content');
        await fs.mkdir(content);
        const linkedRoot = path.join(root, 'linked-root');
        await fs.symlink(content, linkedRoot, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: linkedRoot }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);

        const linkedPack = path.join(content, 'pack-link');
        await fs.symlink(outside, linkedPack, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
        await fs.unlink(linkedPack);

        const packPath = path.join(content, 'pack-file');
        const assetPath = path.join(packPath, 'house');
        await fs.mkdir(assetPath, { recursive: true });
        await fs.symlink(path.join(outside, 'pack-outside', 'house', '1.21.6.schem'), path.join(assetPath, '1.21.6.schem'));
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
    });

    test('catalog ingress rejects version aliases instead of treating them as variants', async (t) => {
        const root = await createFixture(t);
        const alias = path.join(root, 'pack-one', 'house', 'latest.schem');
        await fs.mkdir(path.dirname(alias), { recursive: true });
        await fs.writeFile(alias, 'not a release variant');

        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT }), /exact Java release required/);
    });


    test('catalog validates each configured root and child path once', async (t) => {
        const root = await createFixture(t);
        const file = await addSchematic(root, 'pack-two', 'tower', '1.20.4');
        const asset = path.dirname(file);
        const pack = path.dirname(asset);
        const ignored = path.join(asset, 'notes.txt');
        await fs.writeFile(ignored, 'not a schematic');
        const calls = new Map();
        const lstat = fs.lstat.bind(fs);
        t.mock.method(fs, 'lstat', (candidate, ...args) => {
            calls.set(candidate, (calls.get(candidate) ?? 0) + 1);
            return lstat(candidate, ...args);
        });

        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.equal(catalog.entries.length, 1);
        for (const candidate of [root, pack, asset, file, ignored]) {
            assert.equal(calls.get(candidate), 1, `expected one lstat for ${candidate}`);
        }
    });

    test('catalog rejects symlink ancestors, asset directories and ignored or dangling entries', async (t) => {
        const root = await createFixture(t);
        const content = path.join(root, 'content');
        const pack = path.join(content, 'pack-two');
        const asset = path.join(pack, 'tower');
        await fs.mkdir(asset, { recursive: true });
        const options = (directory) => ({ env: { SCHEMATICS_DIR: directory }, config: {}, projectRoot: RUNTIME_ROOT });
        const linkedAncestor = path.join(root, 'linked-ancestor');
        await fs.symlink(content, linkedAncestor, 'dir');
        await assert.rejects(discoverSchematics(options(path.join(linkedAncestor, 'pack-two'))), /symbolic link/);

        const linkedAsset = path.join(pack, 'linked-asset');
        await fs.symlink(asset, linkedAsset, 'dir');
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
        await fs.unlink(linkedAsset);

        const ignoredLink = path.join(asset, 'notes.txt');
        await fs.symlink(path.join(root, 'missing'), ignoredLink);
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
    });

    test('numeric filename prefixes are pack-scoped strings with leading zeros preserved', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack1', '02_bee_hot_air_balloon', '1.21.6');
        await addSchematic(root, 'pack1', '020_wrong_prefix', '1.21.6');
        await addSchematic(root, 'pack1', '2_without_zero', '1.21.6');
        await addSchematic(root, 'pack2', '02_other_pack', '1.21.6');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        const selected = selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '02' });
        assert.equal(selected.pack, 'pack1');
        assert.equal(selected.name, '02_bee_hot_air_balloon');
        assert.equal(selected.version, '1.21.6');
        assert.equal(selected.format, 'sponge');
        assert.equal(selectSchematic(catalog, {
            pack: 'pack1', name: '02_bee_hot_air_balloon', version: '1.21.6',
        }).name, '02_bee_hot_air_balloon');
        assert.equal(selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '2' }).name, '2_without_zero');
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '03' }), /no schematic filename/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'missing-pack', prefix: '02' }), /in pack missing-pack/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: 2 }), /prefix required as a string/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: '../pack1', prefix: '02' }), /safe pack name required/);
    });

    test('numeric prefix resolution refuses filename collisions and lists actionable variants', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '04_pagoda', '1.20.4');
        await addSchematic(root, 'pack-one', '04_tower', '1.20.4');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '04' }), (error) => {
            assert.match(error.message, /ambiguous/);
            assert.match(error.message, /specify a release and\/or format/);
            assert.match(error.message, /04_pagoda@1\.20\.4 \(sponge\)/);
            assert.match(error.message, /04_tower@1\.20\.4 \(sponge\)/);
            return true;
        });
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '04', release: '1.20.4', format: 'sponge',
        }), /ambiguous/);
    });

    test('numeric prefix collisions across releases and formats require explicit filters', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '07_gazebo', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', '07_gazebo', '1.21.6', '.schem');
        await addSchematic(root, 'pack-one', '07_bridge', '1.21.6', '.schem');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '07' }), /ambiguous.*specify a release and\/or format/);
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', format: 'sponge',
        }), /ambiguous/);
        const releaseSelected = selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.20.4', format: 'sponge',
        });
        assert.equal(releaseSelected.name, '07_gazebo');
        assert.equal(releaseSelected.version, '1.20.4');
        assert.equal(releaseSelected.format, 'sponge');
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.19', format: 'sponge',
        }), /no schematic filename.*release 1\.19.*format sponge/);

        const formatRoot = await createFixture(t);
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schem');
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schematic');
        const formatCatalog = await discoverSchematics({ env: { SCHEMATICS_DIR: formatRoot }, config: {}, projectRoot: RUNTIME_ROOT });
        assert.throws(() => selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6',
        }), /ambiguous.*specify a release and\/or format/);
        assert.equal(selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6', format: 'mcedit',
        }).format, 'mcedit');
    });
})();

// Original source: registry.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const minecraftData = (await import('minecraft-data')).default;
    const { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList, resolveCanonicalBlockStates } = await import('../../src/agent/library/schematic/registry.js');
    const { loadRememberedSchematic, reconstructSchematicGridMinimum } = await import('../../src/agent/library/schematic/continuation.js');
    const { transformSchematic } = await import('../../src/agent/library/schematic/transforms.js');

    const activeRegistry = minecraftData('1.21.6');
    const byte = (value) => Buffer.from([value & 0xff]);
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const string = (value) => {
        const data = Buffer.from(value);
        const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length);
        return Buffer.concat([length, data]);
    };
    const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
    const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
    const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

    function stateTag(state, index) {
        return tag(3, state, int(index));
    }

    test('active minecraft-data registry derives the zero-property stone_bricks state', () => {
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
        const stoneBricks = activeRegistry.blocksByName.stone_bricks;
        const cell = { name: 'stone_bricks', stateId: stoneBricks.defaultState, properties: {} };

        assert.deepEqual(stoneBricks.states, []);
        assert.deepEqual(previewSchematicMaterials({ cells: [cell] }, adapter, null), {
            items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 1, available: null, shortfall: null }],
            unresolved: [],
        });
        assert.deepEqual(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:stone_bricks', count: 3 },
        ] }, adapter, null), {
            items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 3, available: null, shortfall: null }],
            unresolved: [],
        });
    });

    test('active minecraft-data registry decodes oak_door enum and bool properties in state ID order', () => {
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
        const oakDoor = activeRegistry.blocksByName.oak_door;
        const cell = {
            name: 'oak_door',
            stateId: oakDoor.maxStateId,
            properties: { facing: 'east', half: 'lower', hinge: 'right', open: 'false', powered: 'false' },
        };
        const preview = previewSchematicMaterials({ cells: [cell] }, adapter, null);

        assert.deepEqual(oakDoor.states.map(({ type }) => type), ['enum', 'enum', 'enum', 'bool', 'bool']);
        assert.equal(preview.unresolved.length, 1);
        assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');
        assert.equal(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:oak_door[facing=east,half=lower,hinge=right,open=false,powered=false]', count: 1 },
        ] }, adapter, null), null);
    });

    test('active registry rejects derived states when the metadata range disagrees with its properties', () => {
        const source = activeRegistry.blocksByName.stone_bricks;
        const definition = { ...source, maxStateId: source.maxStateId + 1 };
        const blocksByStateId = { ...activeRegistry.blocksByStateId };
        blocksByStateId[source.defaultState] = definition;
        const registry = {
            ...activeRegistry,
            blocksByName: { ...activeRegistry.blocksByName, stone_bricks: definition },
            blocksByStateId,
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });
        const result = previewSchematicMaterials({ cells: [
            { name: 'stone_bricks', stateId: source.defaultState, properties: {} },
        ] }, adapter, null);

        assert.equal(result.items.length, 0);
        assert.equal(result.unresolved[0].reason, 'active canonical block state is unavailable');
        assert.equal(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:stone_bricks', count: 1 },
        ] }, adapter, null), null);
    });

    test('explicit schematicStates remain authoritative when registry metadata is also present', () => {
        const item = { id: 4, name: 'stone_bricks' };
        const definition = {
            name: 'stone_bricks', minStateId: 12, maxStateId: 13, states: [], drops: [item.id],
            schematicStates: [{ stateId: 12, properties: {} }],
        };
        const items = [];
        items[item.id] = item;
        const registry = {
            blocksByName: { stone_bricks: definition }, blocksByStateId: { 12: definition },
            items, itemsByName: { stone_bricks: item },
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

        assert.deepEqual(previewSchematicMaterials({ cells: [
            { name: 'stone_bricks', stateId: 12, properties: {} },
        ] }, adapter, null).items, [
            { itemId: 4, itemName: 'stone_bricks', required: 1, available: null, shortfall: null },
        ]);
    });

    test('metadata-derived states work through remembered continuation and build transforms', async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-registry-continuation-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const release = '1.21.6';
        const stoneBricks = activeRegistry.blocksByName.stone_bricks;
        const oakDoor = activeRegistry.blocksByName.oak_door;
        const doorState = resolveCanonicalBlockStates(oakDoor).at(-1);
        const paletteState = `minecraft:oak_door[${Object.entries(doorState.properties)
            .map(([name, value]) => `${name}=${value}`).join(',')}]`;
        const document = compound('', [
            tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(activeRegistry.version.dataVersion)),
            tag(2, 'Width', short(2)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
            tag(3, 'PaletteMax', int(2)),
            compound('Palette', [stateTag('minecraft:stone_bricks', 0), stateTag(paletteState, 1)]),
            byteArray('BlockData', [0, 1]),
        ]);
        const filePath = path.join(root, 'registry-pack', 'mixed-blocks', `${release}.schem`);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, document);
        const record = { schemaVersion: 1, pack: 'registry-pack', name: 'mixed-blocks', release,
            format: 'sponge', origin: { x: 10, y: 64, z: 20 }, orientation: 'east', mode: 'delicate' };
        const bot = { version: release, registry: activeRegistry };
        const loaded = await loadRememberedSchematic(record, { bot, catalogOptions: {
            env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: root,
        } });
        const preview = previewSchematicMaterials(loaded.schematic, loaded.registry, null);

        assert.deepEqual(loaded.schematic.cells.map(({ name }) => name), ['stone_bricks', 'oak_door']);
        assert.equal(loaded.schematic.cells[0].stateId, stoneBricks.defaultState);
        assert.equal(loaded.schematic.cells[1].stateId, doorState.stateId);
        assert.equal(preview.items[0].itemName, 'stone_bricks');
        assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');

        const stoneOnlySchematic = { ...loaded.schematic, size: { x: 1, y: 1, z: 1 },
            cells: [loaded.schematic.cells[0]] };
        const buildTransform = transformSchematic(stoneOnlySchematic, {
            operations: ['rotate90'], origin: { x: 0, y: 0, z: 0 }, registry: loaded.registry,
        });
        const continuation = reconstructSchematicGridMinimum(stoneOnlySchematic, record, loaded.registry);
        assert.deepEqual(buildTransform.cells.map(({ name }) => name), ['stone_bricks']);
        assert.deepEqual(continuation.cells.map(({ name }) => name), ['stone_bricks']);
    });
})();
