import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers';
import process from 'node:process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Agent, checkHumanContinuationGrant, checkHumanContinuationSelection, checkHumanDestructiveGrant, checkHumanDestructiveSelection } from '../../src/agent/agent.js';
import { ActionManager } from '../../src/agent/action_manager.js';
import { setPendingSchematicCancellation } from '../../src/agent/schematic_consent_cancellation.js';
import convo from '../../src/agent/conversation.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';
import { createMindServer, getIO, registerAgent } from '../../src/mindcraft/mindserver.js';
import { setSettings } from '../../src/agent/settings.js';
import { trackOfflineChatConnection } from '../../src/utils/offline_chat_connection.js';
import { trackObservedGameplayConnection } from '../../src/utils/schematic/observed_gameplay_connection.js';
import { trackBotWorldLifecycle } from '../../src/utils/schematic/world_lifecycle.js';
import { markBotExposedToGeneratedCode } from '../../src/utils/schematic/unsafe_code_history.js';
import { buildSchematic, buildTrustedDestructiveSchematic, continueSchematic } from '../../src/utils/schematic/build_schematic.js';
import { loadSchematicBuilder } from '../../src/utils/schematic/builder_compat.js';
import { resolvePlacementOptions } from '../../src/utils/schematic/placement_options.js';
import { registerDelicateMismatchObserver, takeDelicateMismatchObserver } from '../../src/utils/schematic/delicate_mismatch_hook.js';

const require = createRequire(process.env.MINDCRAFT_TEST_MODULES || import.meta.url);
const protocolChat = require('minecraft-protocol/src/client/chat.js');
const mineflayerChat = require('mineflayer/lib/plugins/chat.js');
const nbt = require('prismarine-nbt');
const mcdata = require('minecraft-data')('1.21.4');
const sender = '11111111-1111-4111-8111-111111111111';
const config = { profile: { name: 'Andy' }, trusted_command_senders: ['Builder'], only_chat_with: [],
    known_bot_peers: ['Alice'], allow_insecure_coding: false, max_commands: 1, chat_ingame: false };
const literal = text => nbt.comp({ text: nbt.string(text) });
const packet = (message = 'Andy build file house.schem') => ({ message: literal(message), type: { chatType: 1 }, name: literal('Builder'), target: undefined });
// These cases exercise real pack1 assets, which the generic isolation copy must not contain.
const pack1Cases = [];
function pack1Test(name, run) {
    pack1Cases.push(name);
    if (process.env.SCHEMATIC_GENERIC_ISOLATION !== '1') test(name, run);
}

async function fixture(auth = 'offline', beforeLogin = () => {}, nativeClient = false) {
    setSettings(config);
    const client = nativeClient
        ? new (createRequire(require.resolve('mineflayer/lib/loader.js'))('minecraft-protocol').Client)(false, '1.21.4')
        : new EventEmitter();
    if (nativeClient) client.protocolState = 'play';
    else client.state = 'play';
    Object.assign(client, { version: '1.21.4', username: 'Andy', ended: false,
        socket: { destroyed: false }, write() {}, chat() {} });
    const bot = Object.assign(new EventEmitter(), { _client: client, registry: { ...mcdata,
        chatFormattingById: { 1: { name: 'minecraft:chat', formatString: '<%s> %s', parameters: ['sender', 'content'] },
            2: { name: 'minecraft:msg_command_incoming', formatString: '%s whispers to you: %s', parameters: ['sender', 'content'] } } },
        version: '1.21.4', world: {}, supportFeature: mcdata.supportFeature, autoEat: {}, modes: { flushBehaviorLog: () => '' },
        players: { Builder: { username: 'Builder', uuid: sender } }, uuidToUsername: { [sender]: 'Builder' }, game: { dimension: 'overworld' } });
    trackOfflineChatConnection(bot, auth);
    trackObservedGameplayConnection(bot);
    trackBotWorldLifecycle(bot);
    beforeLogin(client);
    client.emit('login', { enforcesSecureChat: false });
    protocolChat(client, {}); mineflayerChat(bot, {});
    const calls = { routes: [], stops: 0 };
    const agent = Object.assign(Object.create(Agent.prototype), { name: 'Andy', bot, blocked_actions: [], shut_up: false,
        checkTaskDone: async () => {}, isIdle: () => true, clearBotLogs() {}, openChat() {},
        routeResponse: (source, text) => Promise.resolve(calls.routes.push([source, text])),
        actions: { stop: () => calls.stops++, cancelResume() {}, cancelManagedResumeForUserCommand() {} },
        self_prompter: { handleUserPromptedCmd() {}, isActive: () => false, isPaused: () => false, shouldInterrupt: () => false },
        history: { add() {}, save() {}, getHistory: () => [] }, prompter: { promptConvo: () => Promise.resolve('hello') } });
    convo.initAgent(agent); convo.updateAgents([{ name: 'Andy', in_game: true }, { name: 'Alice', in_game: true }]);
    await agent._setupEventHandlers(null, null);
    let delivery;
    const handler = bot.listeners('chat')[0]; bot.removeListener('chat', handler);
    bot.on('chat', (...args) => { delivery = handler(...args); });
    return { agent, bot, client, calls, handler, async deliver(p) { delivery = null; client.emit('profileless_chat', p); await delivery; } };
}

test('literal profileless native event mints a private exact one-use schematic-only capability', async () => {
    const f = await fixture(); let probes = 0;
    const observations = []; let retained;
    globalThis.__offlineIngressProbe = ({ source, message, consume }) => {
        probes++; retained = consume;
        observations.push({ source, message, wrongSender: consume('Other'), wrongText: consume(source, message + ' '),
            first: consume(), second: consume() });
    };
    const p = packet(); await f.deliver(p);
    assert.equal(probes, 1); assert.deepEqual(observations[0], { source: 'Builder', message: 'Andy build file house.schem',
        wrongSender: false, wrongText: false, first: true, second: false });
    assert.match(f.calls.routes.at(-1)[1], /restricted/i);
    assert.equal(retained(), false, 'capability expires after handler');
    await f.deliver(p); assert.equal(probes, 1, 'packet object replay');
    const other = await fixture(); await other.deliver(p); assert.equal(probes, 1, 'packet object cannot transfer to another bot');
    delete globalThis.__offlineIngressProbe;
    await f.deliver(packet('Andy !stop')); assert.equal(f.calls.stops, 0, 'offline capability never authorizes commands');
    delete globalThis.__offlineIngressProbe;
});

test('equivalent packets are suppressed briefly, distinct messages and later retries work', async () => {
    const f = await fixture(); let capabilities = 0;
    let now = 1000; globalThis.__offlineReplayNow = () => now;
    globalThis.__offlineIngressProbe = ({ consume }) => {
        capabilities++; assert.equal(consume(), true); assert.equal(consume(), false);
    };
    const first = packet(), second = packet();
    assert.notEqual(first, second);
    assert.deepEqual(first, second);
    await f.deliver(first); await f.deliver(second);
    assert.equal(capabilities, 1);
    await f.deliver(packet('Andy build file other.schem'));
    assert.equal(capabilities, 2, 'different request is not suppressed');
    now += 4999; await f.deliver(packet()); assert.equal(capabilities, 2);
    now++; await f.deliver(packet()); assert.equal(capabilities, 3, 'intentional retry allowed at expiry');
    delete globalThis.__offlineIngressProbe; delete globalThis.__offlineReplayNow;
});

test('concurrent equal deliveries reserve at most one live ingress', async () => {
    const f = await fixture(); let capabilities = 0, entered = 0, release, bothEntered;
    const blocked = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { bothEntered = resolve; });
    f.agent.checkTaskDone = async () => { if (++entered === 2) bothEntered(); await blocked; };
    globalThis.__offlineIngressProbe = ({ consume }) => {
        capabilities++; assert.equal(consume(), true); assert.equal(consume(), false);
    };
    const first = f.deliver(packet()), second = f.deliver(packet());
    await started; release(); await Promise.all([first, second]);
    assert.equal(capabilities, 1);
    delete globalThis.__offlineIngressProbe;
});

test('duplicate filter is per sender and connection, and survives handler replacement', async () => {
    const f = await fixture(); let capabilities = 0;
    globalThis.__offlineIngressProbe = () => { capabilities++; };
    const otherId = '22222222-2222-4222-8222-222222222222';
    f.bot.players.Other = { username: 'Other', uuid: otherId };
    f.bot.uuidToUsername[otherId] = 'Other';
    setSettings({ ...config, trusted_command_senders: ['Builder', 'Other'] });
    await f.deliver(packet());
    await f.deliver({ ...packet(), name: literal('Other') });
    assert.equal(capabilities, 2, 'same text from another sender is distinct');
    await f.agent._setupEventHandlers(null, null);
    f.client.emit('profileless_chat', packet());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(capabilities, 2, 'handler replacement does not clear this connection cache');
    f.client.emit('end');
    const reconnected = await fixture();
    await reconnected.deliver(packet());
    assert.equal(capabilities, 3, 'new connection starts a new bounded window');
    delete globalThis.__offlineIngressProbe;
});

test('capacity and oversized messages fail closed without evicting live entries', async () => {
    const f = await fixture(); let capabilities = 0, now = 1000;
    globalThis.__offlineReplayNow = () => now;
    globalThis.__offlineIngressProbe = () => { capabilities++; };
    for (let i = 0; i < 256; i++) await f.deliver(packet(`Andy build file ${i}.schem`));
    assert.equal(capabilities, 256);
    await f.deliver(packet('Andy build file overflow.schem'));
    await f.deliver(packet('Andy build file 0.schem'));
    assert.equal(capabilities, 256, 'full cache fails closed and retains live entries');
    now += 5000;
    await f.deliver(packet('Andy build file overflow.schem'));
    assert.equal(capabilities, 257, 'expired entries release capacity');
    await f.deliver(packet('Andy ' + 'x'.repeat(1024)));
    assert.equal(capabilities, 257, 'oversized messages cannot create cache entries or capabilities');
    delete globalThis.__offlineIngressProbe; delete globalThis.__offlineReplayNow;
});

test('forged handlers, display, derived events, peers and socket relays cannot mint', async () => {
    const f = await fixture(); let probes = 0;
    globalThis.__offlineIngressProbe = () => { probes++; };
    await f.agent.handleMessage('Builder', 'Andy build file house.schem', null, {}, {});
    await f.handler('Builder', 'Andy build file house.schem', null, { with: [] });
    f.client.emit('playerChat', { formattedMessage: JSON.stringify({ text: 'Andy build file house.schem' }),
        senderName: JSON.stringify({ text: 'Builder' }), type: { chatType: 1 }, verified: false });
    await f.agent.respondFunc('Builder', 'Andy build file house.schem');
    await convo.receiveFromBot('Alice', { start: true, end: true, message: 'Andy build file house.schem' });
    createMindServer(false, 0, '127.0.0.1'); registerAgent(config, 0);
    serverProxy.setAgent(f.agent); await serverProxy.connect('Andy', 0);
    const attacker = getIO().connect(); attacker.dispatch('send-message', 'Andy', { from: 'Builder', message: 'Andy build file house.schem' });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(probes, 0); convo._stopMonitor(); delete globalThis.__offlineIngressProbe;
});


test('derived events emitted after the raw packet stack cannot borrow its provenance', async () => {
    const f = await fixture(); let probes = 0;
    globalThis.__offlineIngressProbe = () => { probes++; };
    const handlers = f.client.listeners('profileless_chat');
    for (const handler of handlers) f.client.removeListener('profileless_chat', handler);
    f.client.emit('profileless_chat', packet());
    f.client.emit('playerChat', { formattedMessage: JSON.stringify({ text: 'Andy build file house.schem' }),
        senderName: JSON.stringify({ text: 'Builder' }), type: { chatType: 1 }, verified: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(probes, 0); delete globalThis.__offlineIngressProbe;
});

test('online failure and encryption never downgrade, and malformed or ambiguous packets fail closed', async () => {
    let probes = 0; globalThis.__offlineIngressProbe = () => { probes++; };
    const online = await fixture('microsoft'); await online.deliver(packet());
    const encrypted = await fixture('offline', client => client.emit('encryption_begin', { shouldAuthenticate: true }));
    await encrypted.deliver(packet());
    const f = await fixture();
    const variants = [
        { ...packet(), type: { chatType: 2 } }, { ...packet(), type: { data: {} } },
        { ...packet(), target: literal('Alice') }, { ...packet(), name: nbt.comp({ text: nbt.string('Builder'), extra: nbt.string('x') }) },
        { ...packet(), message: nbt.comp({ translate: nbt.string('chat.type.text') }) },
        { ...packet(), name: literal('Other') },
    ];
    for (const p of variants) { try { await f.deliver(p); } catch { /* Malformed packets may also be rejected by the native parser. */ } }
    f.bot.players.builder = { username: 'builder', uuid: '22222222-2222-4222-8222-222222222222' };
    await f.deliver(packet()); delete f.bot.players.builder;
    f.bot.uuidToUsername['22222222-2222-4222-8222-222222222222'] = 'Builder';
    await f.deliver(packet());
    assert.equal(probes, 0); delete globalThis.__offlineIngressProbe;
});

test('world transitions, disconnect, connection replacement, unsafe code and peers revoke', async () => {
    for (const mutate of [
        f => f.client.emit('respawn', {}), f => f.bot.emit('world'), f => f.client.emit('end'),
        f => { f.client.socket.destroyed = true; }, f => { f.client.socket = { destroyed: false }; },
        f => { f.bot._client = new EventEmitter(); }, f => { f.agent.name = 'Alice'; },
        f => { delete f.bot.players.Builder; },
        f => markBotExposedToGeneratedCode(f.bot), f => setSettings({ ...config, allow_insecure_coding: true }),
        () => setSettings({ ...config, known_bot_peers: ['builder'] }),
        () => setSettings({ ...config, trusted_command_senders: [] }),
    ]) {
        const f = await fixture(); let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        f.agent.checkTaskDone = async () => { entered(); await new Promise(resolve => { release = resolve; }); };
        let consumed; globalThis.__offlineIngressProbe = ({ consume }) => { consumed = consume(); };
        const pending = f.deliver(packet()); await started; mutate(f); release(); await pending;
        assert.equal(consumed, false, mutate.toString());
    }
    delete globalThis.__offlineIngressProbe;
});

const continuation = 'Andy continue id 1 from group 1 of pack1 at 10 64 -5 facing east';
const syntheticSelection = (bytes = 'fixture', identity = 'fixture-provenance') => ({
    path: '/synthetic/house.mc1.21.4.schem', source: Buffer.from(bytes),
    provenance: { validationStatus: 'STRICT_VALIDATED', identity },
});
async function pendingFixture(request = continuation) {
    const f = await fixture();
    f.bot.output = '';
    f.bot.interrupt_code = false;
    f.agent.actions = new ActionManager(f.agent);
    f.calls.builder = [];
    globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
        f.calls.builder.push({ bot, name, x, y, z, options });
        const check = claim => checkHumanContinuationGrant(options.continuationGrant, bot, name, x, y, z,
            options.placementOptions, options.allowNonvalidatedSchematic, options.requireStrictSchematicValidation, claim);
        assert.equal(check(true), true);
        assert.equal(check(true), false);
        assert.equal(check(false), true);
        assert.equal(checkHumanContinuationSelection(options.continuationGrant, syntheticSelection()), true);
        return true;
    };
    globalThis.__offlineSelection = () => syntheticSelection();
    await f.deliver(packet(request));
    const text = f.calls.routes.at(-1)?.[1] || '';
    const token = /confirm schematic ([0-9a-f]{32})/.exec(text)?.[1];
    assert.ok(token, text);
    return { ...f, token };
}
function cleanupConsentFixture() {
    delete globalThis.__offlineSelection;
    delete globalThis.__offlineConsentNow;
    delete globalThis.__consentTranslate;
    delete globalThis.__consentOutgoingTranslate;
    delete globalThis.__offlineContinue;
    delete globalThis.__offlineDestructive;
    delete globalThis.__offlineOrdinary;
    delete globalThis.__offlineRandomBytes;
}

function prepareOrdinary(f) {
    const Vec3 = require('vec3');
    f.bot.entity = { position: new Vec3(8.8, 63.5, -4.5) };
    f.bot.output = ''; f.bot.interrupt_code = false;
    f.agent.actions = new ActionManager(f.agent);
    return f;
}

test('native ordinary build captures the shared origin and pins the selection and options before action', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        let resolve, entered;
        const started = new Promise(done => { entered = done; });
        let selected = syntheticSelection();
        let selections = 0, builds = 0;
        let now = 100;
        globalThis.__offlineConsentNow = () => now;
        globalThis.__offlineSelection = async () => { selections++; entered(); await new Promise(done => { resolve = done; }); return selected; };
        globalThis.__offlineRandomBytes = () => { throw new Error('crypto unavailable'); };
        globalThis.__offlineOrdinary = async (bot, name, x, y, z, options) => {
            builds++;
            assert.equal(bot, f.bot); assert.equal(name, 'pack1:1:1');
            assert.deepEqual([x, y, z], [10, 63, -3]);
            assert.equal(options.placementOptions.mode, 'balanced');
            assert.equal(options.placementOptions.orientation, 'east');
            assert.equal(options.placementOptions.radius, 2);
            assert.equal(options.destructiveGrant, undefined);
            assert.equal(options.requireSelectionSnapshot, true);
            now += 120001;
            assert.equal(options.resumeSession.cancelled, false, 'a running ordinary build does not expire');
            selected = syntheticSelection('changed selector');
            const pinned = await options.resolvePath(name);
            assert.equal(pinned.source.toString(), 'fixture');
            pinned.source.fill(0);
            assert.equal((await options.resolvePath(name)).source.toString(), 'fixture');
            return true;
        };
        const pending = f.deliver(packet('Andy build file id 1 from group 1 of pack1 facing east using balanced mode radius=2'));
        await started;
        f.bot.entity.position = new (require('vec3'))(100, 70, 100);
        resolve(); await pending;
        assert.equal(selections, 1); assert.equal(builds, 1);
        assert.match(f.calls.routes.at(-1)[1], /Schematic build completed/);
    } finally { cleanupConsentFixture(); }
});

test('native ordinary build cancels while resolving on stop, replacement, or world change', async t => {
    try {
        for (const kind of ['stop', 'replacement', 'world']) await t.test(kind, async () => {
            const f = prepareOrdinary(await fixture());
            let release, entered, builds = 0;
            const started = new Promise(done => { entered = done; });
            globalThis.__offlineSelection = async () => { entered(); await new Promise(done => { release = done; }); return syntheticSelection(); };
            globalThis.__offlineOrdinary = () => { builds++; return true; };
            const pending = f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
            await started;
            if (kind === 'stop') await f.agent.actions.stop();
            if (kind === 'replacement') await f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            if (kind === 'world') f.bot.emit('world');
            release(); await pending;
            assert.equal(builds, 0);
        });
    } finally { cleanupConsentFixture(); }
});

test('native ordinary action retains cancellation after entry for stop and replacement', async t => {
    try {
        for (const kind of ['stop', 'replacement']) await t.test(kind, async () => {
            const f = prepareOrdinary(await fixture());
            f.bot.stopDigging = () => {}; f.bot.collectBlock = { cancelTask() {} };
            f.bot.pathfinder = { stop() {} }; f.bot.pvp = { stop() {} };
            globalThis.__offlineSelection = () => syntheticSelection();
            let entered, release, session, pinnedResolver;
            const started = new Promise(done => { entered = done; });
            globalThis.__offlineOrdinary = async (_bot, _name, _x, _y, _z, options) => {
                session = options.resumeSession; pinnedResolver = options.resolvePath; entered();
                await new Promise(done => { release = done; });
                return false;
            };
            const pending = f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
            await started;
            const stopping = kind === 'stop' ? f.agent.actions.stop()
                : f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            assert.equal(session.cancelled, true);
            assert.throws(pinnedResolver, /cancelled/);
            release(); await stopping; await pending;
            assert.ok(f.calls.routes.some(([, text]) => /Schematic build interrupted/.test(text)), JSON.stringify(f.calls.routes));
        });
    } finally { cleanupConsentFixture(); }
});

pack1Test('real indexed asset is selected once and handed to an ordinary native action', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        let calls = 0;
        globalThis.__offlineOrdinary = async (_bot, name, x, y, z, options) => {
            calls++;
            const selected = await options.resolvePath(name);
            assert.match(selected.path, /01_wardrobe_nether_portal\.mc1\.21\.4\.schem$/);
            assert.ok(selected.source.length > 100);
            assert.equal(selected.provenance.validationStatus, 'HISTORICAL_UNKNOWN');
            assert.deepEqual([x, y, z], [10, 63, -3]);
            return true;
        };
        await f.deliver(packet('Andy build id 1 from group 1 of pack1'));
        assert.equal(calls, 1, JSON.stringify(f.calls.routes));
        assert.match(f.calls.routes.at(-1)[1], /Schematic build completed/);
    } finally { cleanupConsentFixture(); }
});

pack1Test('real indexed asset reaches production reader and fails closed on unsupported blocks', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        setSettings({ ...config, schematic_continuation_policy: 'off' });
        f.bot.game = { gameMode: 'creative', dimension: 'overworld', minY: -64, height: 384 };
        f.bot.blockAt = () => null;
        f.bot.entities = {};
        let calls = 0;
        globalThis.__offlineOrdinary = (...args) => { calls++; return buildSchematic(...args); };
        await f.deliver(packet('Andy build id 1 from group 1 of pack1'));
        assert.equal(calls, 1);
        assert.match(f.calls.routes.at(-1)[1], /unsupported blocks/i);
        assert.doesNotMatch(f.calls.routes.at(-1)[1], /completed and verified/);
    } finally { cleanupConsentFixture(); }
});

test('ordinary native builds do not admit general commands or forged ingress', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        let builds = 0, selections = 0;
        globalThis.__offlineSelection = () => { selections++; return syntheticSelection(); };
        globalThis.__offlineOrdinary = () => { builds++; return true; };
        await f.agent.handleMessage('Builder', 'Andy build id 1 from group 1 of pack1', null, {}, {});
        await f.deliver(packet('Andy !stop'));
        await f.deliver(packet('Alice build id 1 from group 1 of pack1'));
        const bad = packet('Andy build id 1 from group 1 of pack1'); bad.target = literal('Andy');
        await f.deliver(bad);
        assert.equal(builds, 0); assert.equal(selections, 0);
    } finally { cleanupConsentFixture(); }
});

test('configured offline destructive mode uses its grant without generating a token', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        setSettings({ ...config, schematic_placement_mode: 'destructive' });
        globalThis.__offlineSelection = () => syntheticSelection();
        globalThis.__offlineRandomBytes = () => { throw new Error('crypto unavailable'); };
        let calls = 0;
        globalThis.__offlineDestructive = (bot, name, x, y, z, options) => {
            calls++;
            assert.deepEqual([x, y, z], [10, 63, -3]);
            assert.equal(checkHumanDestructiveGrant(options.destructiveGrant, bot, name, x, y, z,
                options.placementOptions, options.allowNonvalidatedSchematic, options.requireStrictSchematicValidation, true), true);
            return true;
        };
        await f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
        assert.equal(calls, 1);
        assert.match(f.calls.routes.at(-1)[1], /Destructive schematic build completed/);
    } finally { cleanupConsentFixture(); }
});

test('native ordinary request reaches the real builder using the pinned snapshot', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        setSettings({ ...config, schematic_continuation_policy: 'off' });
        const Vec3 = require('vec3'), Block = require('prismarine-block')('1.21.4');
        const stone = mcdata.blocksByName.stone.defaultState;
        Object.assign(f.bot, { game: { gameMode: 'creative', dimension: 'overworld', minY: -64, height: 384 },
            entities: {}, entity: { position: new Vec3(8.8, 63.5, -4.5), width: 0.6, height: 1.8 },
            blockAt(position) { const block = Block.fromStateId(stone, 0); block.position = position; return block; } });
        const schematic = { version: '1.21.4', size: new Vec3(1, 1, 1), offset: new Vec3(0, 0, 0),
            palette: [stone], blocks: [0], getBlock: () => Block.fromStateId(stone, 0) };
        globalThis.__offlineSelection = () => syntheticSelection();
        let reads = 0;
        globalThis.__offlineOrdinary = (bot, name, x, y, z, options) => buildSchematic(bot, name, x, y, z,
            { ...options, validateSource: source => { reads++; assert.equal(source.toString(), 'fixture'); }, readSchematic: () => schematic });
        await f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
        assert.equal(reads, 1);
        assert.match(f.calls.routes.at(-1)[1], /Schematic build completed/);
    } finally { cleanupConsentFixture(); }
});

test('native ordinary delicate mismatch advisory is scoped, read-only and fail-closed', async () => {
    try {
        const Vec3 = require('vec3'), version = '1.21.4';
        const data = require('minecraft-data')(version), Block = require('prismarine-block')(version);
        const key = p => `${p.x},${p.y},${p.z}`;
        for (const scenario of ['eligible', 'protected', 'matching', 'unloaded', 'cancelled', 'reentrant', 'microtask',
            'async-allowed', 'async-replacement', 'async-cancel', 'async-world']) {
            const f = prepareOrdinary(await fixture('offline', () => {}, true));
            const asynchronous = scenario.startsWith('async-');
            setSettings({ ...config, schematic_continuation_policy: 'off', chat_ingame: asynchronous });
            const writes = [], modes = [], slots = [];
            const world = new Map([['0,64,0', (asynchronous || ['eligible', 'unloaded', 'cancelled', 'reentrant', 'microtask'].includes(scenario)) ? 'dirt'
                : scenario === 'protected' ? 'iron_block' : 'stone'],
            ['1,64,0', scenario === 'unloaded' ? null : 'stone']]);
            const inventory = Object.assign(new EventEmitter(), { slots: Array(46).fill(null),
                items() { return this.slots.filter(Boolean); } });
            Object.assign(f.bot, { version, registry: { ...data, dimensionsByName: { overworld: { minY: -64, height: 384 } },
                chatFormattingById: f.bot.registry.chatFormattingById }, supportFeature: data.supportFeature,
                game: { gameMode: 'survival', dimension: 'overworld', minY: -64, height: 384 },
                entity: { position: new Vec3(-1.69, 64.5, -1.5), width: 0.6, height: 1.8 }, entities: {}, inventory,
                digTime: () => 0, async lookAt() {}, swingArm() {},
                blockAt(position) {
                    const name = world.has(key(position)) ? world.get(key(position)) : position.y <= 63 ? 'stone' : 'air';
                    if (name == null) return null;
                    const block = Block.fromStateId(data.blocksByName[name].defaultState, 0);
                    block.position = position; return block;
                },
                equip() { writes.push('equip'); },
                creative: { setInventorySlot(...args) { slots.push(args); } },
                pathfinder: { movements: {}, setMovements() {}, setGoal() {} },
                loadPlugin(plugin) { plugin(this); },
            });
            f.client.write = (...args) => writes.push(args);
            loadSchematicBuilder(f.bot);
            const stone = data.blocksByName.stone.defaultState;
            const schematic = { version, size: new Vec3(2, 1, 1), offset: new Vec3(0, 0, 0),
                palette: [stone], blocks: [0, 0], getBlock: () => Block.fromStateId(stone, 0) };
            globalThis.__offlineSelection = () => syntheticSelection();
            let builds = 0, reads = 0, laterObserver = 0, revokeLater, replacement;
            let releaseTranslation, enteredTranslation;
            const translating = new Promise(resolve => { enteredTranslation = resolve; });
            const chats = [];
            if (asynchronous) {
                f.agent.routeResponse = Agent.prototype.routeResponse;
                f.agent.openChat = Agent.prototype.openChat;
                f.bot.chat = text => chats.push(text);
                globalThis.__consentOutgoingTranslate = async value => {
                    enteredTranslation();
                    await new Promise(resolve => { releaseTranslation = resolve; });
                    return value;
                };
            }
            if (scenario === 'reentrant') f.bot.once('idle', () => {
                replacement = f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            });
            if (scenario === 'microtask') f.bot.once('idle', () => queueMicrotask(() => {
                replacement = f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            }));
            globalThis.__offlineOrdinary = async (bot, name, x, y, z, options) => {
                builds++;
                const result = await buildSchematic(bot, name, x, y, z, { ...options,
                    validateSource: source => { reads++; assert.equal(source.toString(), 'fixture'); },
                    readSchematic: () => schematic,
                    changeGameMode: (_bot, mode) => { modes.push(mode); return true; },
                });
                if (scenario === 'cancelled') f.bot.emit('world');
                if (scenario === 'eligible') revokeLater = registerDelicateMismatchObserver(bot, () => { laterObserver++; });
                return result;
            };
            const pending = f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
            if (asynchronous) {
                await translating;
                if (scenario === 'async-replacement') replacement = f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
                if (scenario === 'async-cancel') await f.agent.actions.stop();
                if (scenario === 'async-world') f.bot.emit('world');
                releaseTranslation();
            }
            await pending;
            if (replacement) await replacement;
            const output = asynchronous ? chats.join('\n') : f.calls.routes.at(-1)?.[1] ?? '';
            assert.equal(builds, 1, `${scenario}: ${output}`); assert.equal(reads, 1, `${scenario}: ${output}`);
            if (scenario === 'eligible' || scenario === 'async-allowed') {
                assert.match(output, /initial delicate mismatch was inspected without edits/i);
                assert.match(output, /automatic follow-up is unavailable/i);
                assert.doesNotMatch(output, /confirm schematic|destructive grant/i);
                if (scenario === 'eligible') {
                    const later = takeDelicateMismatchObserver(f.bot);
                    assert.equal(typeof later, 'function', 'old revocation must not remove a reentrant observer');
                    later({}); assert.equal(laterObserver, 1); revokeLater();
                    await f.deliver(packet('Andy confirm schematic 00000000000000000000000000000000'));
                    assert.match(f.calls.routes.at(-1)[1], /No current schematic approval/i);
                    assert.equal(builds, 1, 'an advisory and fabricated token cannot start a follow-up');
                }
            } else assert.doesNotMatch(output, /initial delicate mismatch was inspected|automatic follow-up/i, scenario);
            assert.deepEqual(writes, [], scenario); assert.deepEqual(modes, [], scenario); assert.deepEqual(slots, [], scenario);
            delete globalThis.__consentOutgoingTranslate;
        }
    } finally { cleanupConsentFixture(); }
});

test('ordinary observer is revoked if builder entry throws before consuming it', async () => {
    try {
        const f = prepareOrdinary(await fixture());
        globalThis.__offlineSelection = () => syntheticSelection();
        globalThis.__offlineOrdinary = () => { throw new Error('builder entry failed'); };
        await f.deliver(packet('Andy build file id 1 from group 1 of pack1'));
        assert.equal(takeDelicateMismatchObserver(f.bot), null);
        assert.doesNotMatch(f.calls.routes.at(-1)?.[1] ?? '', /initial delicate mismatch was inspected|automatic follow-up/i);
    } finally { cleanupConsentFixture(); }
});

test('offline continuation prompt is revalidated after asynchronous translation', async () => {
    try {
        for (const scenario of ['allowed', 'expired', 'replacement', 'cancelled', 'world', 'policy']) {
            const f = prepareOrdinary(await fixture());
            setSettings({ ...config, chat_ingame: true, schematic_continuation_policy: 'ask' });
            f.agent.routeResponse = Agent.prototype.routeResponse;
            f.agent.openChat = Agent.prototype.openChat;
            const chats = [];
            f.bot.chat = text => chats.push(text);
            let now = 100, release, entered, replacement;
            const translating = new Promise(resolve => { entered = resolve; });
            globalThis.__offlineConsentNow = () => now;
            globalThis.__offlineSelection = () => syntheticSelection();
            globalThis.__consentOutgoingTranslate = async value => {
                entered(); await new Promise(resolve => { release = resolve; }); return value;
            };
            const pending = f.deliver(packet(continuation));
            await translating;
            if (scenario === 'expired') now += 120000;
            if (scenario === 'replacement') replacement = f.agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            if (scenario === 'cancelled') await f.agent.actions.stop();
            if (scenario === 'world') f.bot.emit('world');
            if (scenario === 'policy') setSettings({ ...config, chat_ingame: true, schematic_continuation_policy: 'deny' });
            release(); await pending;
            if (replacement) await replacement;
            if (scenario === 'allowed') assert.match(chats.join('\n'), /confirm schematic [0-9a-f]{32}/);
            else assert.deepEqual(chats, [], scenario);
            delete globalThis.__consentOutgoingTranslate;
        }
    } finally { cleanupConsentFixture(); }
});

test('offline continuation policy asks with scoped token; confirm and deny consume once', async () => {
    try {
        const f = await pendingFixture();
        assert.match(f.calls.routes.at(-1)[1], /10 64 -5 facing east.*overworld/);
        assert.match(f.calls.routes.at(-1)[1], /sha256 [a-f0-9]{64}/);
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.match(f.calls.routes.at(-1)[1], /completed and verified/);
        assert.equal(f.calls.builder.length, 1);
        await f.deliver(packet(`Andy deny schematic ${f.token}`));
        assert.match(f.calls.routes.at(-1)[1], /No current schematic approval/);
        const g = await pendingFixture();
        assert.notEqual(f.token, g.token);
        await g.deliver(packet(`Andy deny schematic ${g.token}`));
        assert.match(g.calls.routes.at(-1)[1], /denied/);
        await g.deliver(packet(`Andy confirm schematic ${g.token}`));
        assert.match(g.calls.routes.at(-1)[1], /No current schematic approval/);
    } finally { cleanupConsentFixture(); }
});

test('allow executes with one-use scoped grant; deny and off refuse', async () => {
    try {
        for (const policy of ['allow', 'deny', 'off']) {
            const f = await fixture();
            f.bot.output = ''; f.agent.actions = new ActionManager(f.agent);
            setSettings({ ...config, schematic_continuation_policy: policy });
            globalThis.__offlineSelection = () => syntheticSelection();
            let calls = 0;
            globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
                calls++;
                const check = claim => checkHumanContinuationGrant(options.continuationGrant, bot, name, x, y, z,
                    options.placementOptions, options.allowNonvalidatedSchematic, options.requireStrictSchematicValidation, claim);
                assert.equal(check(true), true); assert.equal(check(true), false);
                assert.equal(checkHumanContinuationSelection(options.continuationGrant, syntheticSelection('tampered')), false);
                assert.equal(checkHumanContinuationSelection(options.continuationGrant, syntheticSelection()), true);
                return true;
            };
            await f.deliver(packet(continuation));
            assert.equal(calls, policy === 'allow' ? 1 : 0);
            assert.match(f.calls.routes.at(-1)[1], policy === 'allow' ? /completed and verified/ : /disabled by operator policy/);
            assert.doesNotMatch(f.calls.routes.at(-1)[1], /confirm schematic [a-f0-9]{32}/);
        }
        for (const mode of ['destructive', 'delicate']) {
            const f = await fixture();
            setSettings({ ...config, schematic_placement_mode: mode });
            await f.deliver(packet('Andy build id 1 from group 1 of pack1 using destructive mode'));
            assert.match(f.calls.routes.at(-1)[1], /Bot position is unavailable/);
        }
        const f = await fixture();
        await f.deliver(packet('Andy continue file house at 1 2'));
        assert.match(f.calls.routes.at(-1)[1], /requires exactly/);
    } finally { cleanupConsentFixture(); }
});

test('automatic offline grants reject changed scope, cancellation, and non-native forgery', async () => {
    try {
        for (const mutate of [
            f => { f.bot.world = {}; }, f => { f.bot.game.dimension = 'nether'; },
            f => { f.bot.players.Builder.uuid = '33333333-3333-4333-8333-333333333333'; },
            f => f.agent.actions.stop(),
            () => setSettings({ ...config, schematic_continuation_policy: 'ask' }),
            () => setSettings({ ...config, schematic_continuation_policy: 'allow', schematic_placement_mode: 'destructive' }),
        ]) {
            const f = await fixture(); f.bot.output = ''; f.bot.interrupt_code = false;
            f.agent.actions = new ActionManager(f.agent);
            setSettings({ ...config, schematic_continuation_policy: 'allow' });
            let release, entered, calls = 0;
            const started = new Promise(resolve => { entered = resolve; });
            globalThis.__offlineSelection = async () => { entered(); await new Promise(resolve => { release = resolve; }); return syntheticSelection(); };
            globalThis.__offlineContinue = () => { calls++; return true; };
            const request = f.deliver(packet(continuation)); await started; mutate(f); release(); await request;
            assert.equal(calls, 0, mutate.toString());
        }
        const f = await fixture(); f.bot.output = ''; f.agent.actions = new ActionManager(f.agent);
        setSettings({ ...config, schematic_continuation_policy: 'allow', schematic_placement_mode: 'destructive' });
        let calls = 0;
        globalThis.__offlineSelection = () => syntheticSelection();
        globalThis.__offlineContinue = globalThis.__offlineDestructive = () => { calls++; return true; };
        await f.agent.handleMessage('Builder', continuation, null, {}, {});
        await f.agent.respondFunc('Builder', 'Andy !buildSchematic("pack1:1:1", 10, 64, -5, "destructive")');
        await convo.receiveFromBot('Alice', { start: true, end: true, message: continuation });
        createMindServer(false, 0, '127.0.0.1'); registerAgent(config, 0);
        serverProxy.setAgent(f.agent); await serverProxy.connect('Andy', 0);
        getIO().connect().dispatch('send-message', 'Andy', { from: 'Builder', message: continuation });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(calls, 0); convo._stopMonitor();
    } finally { cleanupConsentFixture(); }
});

test('approval binds sender, exact token, address and remains private from ordinary callers', async () => {
    try {
        const f = await pendingFixture();
        const otherId = '22222222-2222-4222-8222-222222222222';
        f.bot.players.Other = { username: 'Other', uuid: otherId }; f.bot.uuidToUsername[otherId] = 'Other';
        setSettings({ ...config, trusted_command_senders: ['Builder', 'Other'] });
        await f.deliver({ ...packet(`Andy confirm schematic ${f.token}`), name: literal('Other') });
        assert.match(f.calls.routes.at(-1)[1], /does not match/);
        await f.deliver(packet('Andy confirm schematic 00000000000000000000000000000000'));
        assert.match(f.calls.routes.at(-1)[1], /does not match/);
        await f.agent.handleMessage('Builder', `Andy confirm schematic ${f.token}`, null, {}, {});
        await f.agent.respondFunc('Builder', `Andy deny schematic ${f.token}`);
        await convo.receiveFromBot('Alice', { start: true, end: true, message: `Andy deny schematic ${f.token}` });
        createMindServer(false, 0, '127.0.0.1'); registerAgent(config, 0);
        serverProxy.setAgent(f.agent); await serverProxy.connect('Andy', 0);
        getIO().connect().dispatch('send-message', 'Andy', { from: 'Builder', message: `Andy deny schematic ${f.token}` });
        await new Promise(resolve => setTimeout(resolve, 25));
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.match(f.calls.routes.at(-1)[1], /completed and verified/);
        convo._stopMonitor();
    } finally { cleanupConsentFixture(); }
});

test('expiration, lifecycle, cancellation, scope and unsafe-code exposure invalidate approval', async () => {
    try {
        const mutations = [
            f => { f.bot.world = {}; }, f => { f.bot.game.dimension = 'nether'; },
            f => { f.bot.registry = {}; }, f => f.client.emit('respawn', {}),
            f => f.bot.emit('death'), f => f.client.emit('end'),
            f => { f.bot.players.Builder.uuid = '33333333-3333-4333-8333-333333333333'; },
            f => markBotExposedToGeneratedCode(f.bot),
            () => setSettings({ ...config, allow_insecure_coding: true }),
            () => setSettings({ ...config, schematic_continuation_policy: 'allow' }),
            () => setSettings({ ...config, schematic_balanced_radius: 16 }),
            f => new ActionManager(f.agent).stop(),
            f => f.agent._setupEventHandlers(null, null),
        ];
        for (const mutate of mutations) {
            const f = await pendingFixture();
            await mutate(f);
            await f.deliver(packet(`Andy confirm schematic ${f.token}`));
            assert.equal(f.calls.builder.length, 0, mutate.toString());
        }
        let now = 1000; globalThis.__offlineConsentNow = () => now;
        const f = await pendingFixture(); now += 120000;
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.equal(f.calls.builder.length, 0);
        assert.match(f.calls.routes.at(-1)[1], /No current schematic approval/);
    } finally { cleanupConsentFixture(); }
});

test('offline real builder requires and observes ordered server placement confirmation', async () => {
    try {
        for (const policy of ['ask', 'allow']) {
        for (const mode of ['confirmed', 'unsupported', 'cancel-before-write', 'unconfirmed']) {
            const request = 'Andy continue id 1 from group 1 of pack1 at 10 64 -5 facing north';
            const f = policy === 'ask' ? await pendingFixture(request) : await fixture();
            if (policy === 'allow') {
                f.bot.output = ''; f.bot.interrupt_code = false; f.agent.actions = new ActionManager(f.agent);
                f.calls.builder = [];
                setSettings({ ...config, schematic_continuation_policy: 'allow' });
                globalThis.__offlineSelection = () => syntheticSelection();
            }
            const Vec3 = require('vec3'), Block = require('prismarine-block')('1.21.4');
            const stone = mcdata.blocksByName.stone.defaultState;
            const key = p => `${p.x},${p.y},${p.z}`;
            const world = new Map([['10,64,-5', 'stone']]), placements = [], writes = [];
            const inventory = Object.assign(new EventEmitter(), { slots: Array(46).fill(null), items() { return this.slots.filter(Boolean); } });
            Object.assign(f.bot, { inventory, game: { gameMode: 'creative', dimension: 'overworld', minY: -64, height: 384 },
                entity: { position: new Vec3(8, 63.5, -4.5), width: 0.6, height: 1.8 }, entities: {},
                supportFeature: name => name === 'blockPlaceHasInsideBlock' && mode === 'unsupported' ? false : mcdata.supportFeature(name),
                digTime: () => 0, lookAt: () => { if (mode === 'cancel-before-write') f.bot.emit('world'); return Promise.resolve(); }, swingArm() {},
                blockAt(position) {
                    const name = world.get(key(position)) ?? (position.y <= 63 ? 'stone' : 'air');
                    const block = Block.fromStateId(mcdata.blocksByName[name].defaultState, 0);
                    block.position = position; return block;
                },
                equip(item) { this.heldItem = item; return Promise.resolve(); },
                creative: { setInventorySlot(slot, item) {
                    const old = inventory.slots[slot]; inventory.slots[slot] = item;
                    inventory.emit(`updateSlot:${slot}`, old, item);
                } },
                pathfinder: { movements: {}, setMovements() {}, setGoal() {} },
                loadPlugin(plugin) { plugin(this); },
            });
            loadSchematicBuilder(f.bot);
            const schematic = { version: '1.21.4', size: new Vec3(2, 1, 1), offset: new Vec3(0, 0, 0),
                palette: [stone], blocks: [0, 0], getBlock: () => Block.fromStateId(stone, 0) };
            const inbound = (position, name) => {
                const old = f.bot.blockAt(position); world.set(key(position), name);
                const block = f.bot.blockAt(position);
                f.bot.emit(`blockUpdate:${position}`, old, block);
                f.client.emit('block_change', { location: position, type: block.stateId });
            };
            f.client.write = (name, data) => {
                writes.push(name);
                if (name === 'set_creative_slot') {
                    setImmediate(() => inventory.emit(`updateSlot:${data.slot}`, null, null)); return;
                }
                if (name !== 'block_place') return;
                const offsets = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
                const target = data.location.offset(...offsets[data.direction]);
                placements.push(key(target));
                if (mode !== 'unconfirmed')
                    setImmediate(() => { inbound(data.location, f.bot.blockAt(data.location).name); inbound(target, f.bot.heldItem.name); });
            };
            globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
                f.calls.builder.push(name);
                return continueSchematic(bot, name, x, y, z, { ...options, requireSelectionSnapshot: true,
                    resolvePath: () => syntheticSelection(), validateSource: () => undefined, readSchematic: () => schematic });
            };
            await f.deliver(packet(policy === 'ask' ? `Andy confirm schematic ${f.token}` : request));
            assert.equal(f.calls.builder.length, 1);
            if (mode === 'confirmed') {
                assert.deepEqual(placements, ['11,64,-5']);
                assert.equal(world.get('11,64,-5'), 'stone');
                assert.match(f.calls.routes.at(-1)[1], /completed and verified/i);
            } else if (mode === 'unsupported') {
                assert.deepEqual(placements, []);
                assert.deepEqual(writes, []);
                assert.match(f.calls.routes.at(-1)[1], /requires reviewed Mineflayer/i);
            } else if (mode === 'cancel-before-write') {
                assert.deepEqual(placements, []);
                assert.match(f.calls.routes.at(-1)[1], /interrupted/i);
            } else {
                assert.deepEqual(placements, ['11,64,-5']);
                assert.equal(world.has('11,64,-5'), false);
                assert.match(f.calls.routes.at(-1)[1], /did not complete|timed out/i);
            }
            assert.equal(f.client.session, undefined);
        }
        }
    } finally { cleanupConsentFixture(); }
});

test('one pending request, selector snapshot changes and concurrent confirmation fail closed', async () => {
    try {
        let f = await pendingFixture();
        const old = f.token;
        await f.deliver(packet('Andy continue id 1 from group 1 of pack1 at 11 64 -5 facing east'));
        const next = /confirm schematic ([0-9a-f]{32})/.exec(f.calls.routes.at(-1)[1])[1];
        await f.deliver(packet(`Andy confirm schematic ${old}`));
        assert.match(f.calls.routes.at(-1)[1], /does not match/);
        globalThis.__offlineSelection = () => syntheticSelection('different');
        await f.deliver(packet(`Andy confirm schematic ${next}`));
        assert.match(f.calls.routes.at(-1)[1], /scope changed/);
        f = await pendingFixture();
        globalThis.__offlineSelection = () => syntheticSelection('fixture', 'changed provenance');
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.match(f.calls.routes.at(-1)[1], /scope changed/);
        f = await pendingFixture();
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        globalThis.__offlineSelection = async () => { entered(); await new Promise(resolve => { release = resolve; }); return syntheticSelection(); };
        const first = f.deliver(packet(`Andy confirm schematic ${f.token}`));
        await started;
        const second = f.deliver(packet(`Andy deny schematic ${f.token}`));
        await second; release(); await first;
        assert.equal(f.calls.builder.length, 1);
        assert.ok(f.calls.routes.some(([, text]) => /No current schematic approval/.test(text)));
    } finally { cleanupConsentFixture(); }
});


pack1Test('real local selector resolves a provenance and hash before asking', async () => {
    try {
        delete globalThis.__offlineSelection;
        const f = await fixture();
        await f.deliver(packet(continuation));
        assert.match(f.calls.routes.at(-1)[1], /sha256 [a-f0-9]{64}.*10 64 -5/);
        assert.match(f.calls.routes.at(-1)[1], /confirm schematic [a-f0-9]{32}/);
    } finally { cleanupConsentFixture(); }
});

test('pack1-specific native cases are explicitly classified', t => {
    assert.deepEqual(pack1Cases, ['real indexed asset is selected once and handed to an ordinary native action',
        'real indexed asset reaches production reader and fails closed on unsupported blocks',
        'real local selector resolves a provenance and hash before asking']);
    t.diagnostic(process.env.SCHEMATIC_GENERIC_ISOLATION === '1'
        ? 'Three real pack1 cases excluded from generic isolation; all other native ingress cases run.'
        : 'Three real pack1 cases selected for normal native ingress coverage.');
});


test('bare yes, altered confirmations and translated text cannot approve', async () => {
    try {
        const f = await pendingFixture();
        globalThis.__consentTranslate = () => `Andy confirm schematic ${f.token}`;
        await f.deliver(packet('Andy yes'));
        await f.deliver(packet(`Andy confirm schematic ${f.token} extra`));
        await f.deliver(packet(`Alice confirm schematic ${f.token}`));
        assert.ok(!f.calls.routes.some(([, text]) => /Consent recorded/.test(text)));
        // Raw deterministic text bypasses the translator entirely.
        globalThis.__consentTranslate = () => { throw new Error('deterministic text must not be translated'); };
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.match(f.calls.routes.at(-1)[1], /completed and verified/);
    } finally { cleanupConsentFixture(); }
});

test('replacement or cancellation during revalidation invalidates consumed approval', async () => {
    try {
        for (const invalidate of [
            f => new ActionManager(f.agent).stop(),
            f => { f.bot.game.dimension = 'nether'; },
        ]) {
            const f = await pendingFixture();
            let release, entered;
            const started = new Promise(resolve => { entered = resolve; });
            globalThis.__offlineSelection = async () => { entered(); await new Promise(resolve => { release = resolve; }); return syntheticSelection(); };
            const first = f.deliver(packet(`Andy confirm schematic ${f.token}`));
            await started; await invalidate(f); release(); await first;
            assert.match(f.calls.routes.at(-1)[1], /scope changed/);
        }
    } finally { cleanupConsentFixture(); }
});

test('confirmed grant is private, one-use and bound to every builder argument and selection', async () => {
    try {
        const f = await pendingFixture();
        let saved;
        globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
            f.calls.builder.push(name);
            const grant = options.continuationGrant, placement = options.placementOptions;
            saved = { grant, bot, name, x, y, z, options };
            const check = (g, b, n, a, c, d, o, loose, strict, claim) =>
                checkHumanContinuationGrant(g, b, n, a, c, d, o, loose, strict, claim);
            const args = [grant, bot, name, x, y, z, placement, false, false];
            for (const [i, value] of [[0, {}], [1, {}], [2, 'other'], [3, x + 1], [4, y + 1], [5, z + 1],
                [6, { ...placement, orientation: 'north' }], [7, true], [8, true]]) {
                const changed = [...args]; changed[i] = value;
                assert.equal(check(...changed, true), false, `argument ${i}`);
            }
            assert.equal(check(...args, true), true);
            assert.equal(check(...args, true), false);
            assert.equal(check(...args, false), true);
            assert.equal(checkHumanContinuationSelection(grant, syntheticSelection()), true);
            for (const selection of [syntheticSelection('changed'), syntheticSelection('fixture', 'changed'),
                { ...syntheticSelection(), path: '/elsewhere.schem' }])
                assert.equal(checkHumanContinuationSelection(grant, selection), false);
            assert.equal(checkHumanContinuationSelection({}, syntheticSelection()), false);
            return true;
        };
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.equal(f.calls.builder.length, 1);
        assert.equal(checkHumanContinuationGrant(saved.grant, saved.bot, saved.name, saved.x, saved.y, saved.z,
            saved.options.placementOptions, false, false, false), false);
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.equal(f.calls.builder.length, 1);
    } finally { cleanupConsentFixture(); }
});

test('native confirmation reaches the real builder and verifies an already complete offline world', async () => {
    try {
        const f = await pendingFixture();
        const Vec3 = require('vec3');
        const Block = require('prismarine-block')('1.21.4');
        const stone = mcdata.blocksByName.stone.defaultState;
        f.bot.blockAt = position => {
            const id = position.y === 63 || (position.x === 10 && position.y === 64 && position.z === -5)
                ? stone : mcdata.blocksByName.air.defaultState;
            const block = Block.fromStateId(id, 0); block.position = position; return block;
        };
        f.bot.entity = { position: new Vec3(100, 64, 100), width: 0.6, height: 1.8 };
        f.bot.entities = {};
        const schematic = { version: '1.21.4', size: new Vec3(1, 1, 1), offset: new Vec3(0, 0, 0),
            palette: [stone], blocks: [0], getBlock: () => Block.fromStateId(stone, 0) };
        let writes = 0;
        f.client.write = () => { writes++; };
        globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
            f.calls.builder.push(name);
            return continueSchematic(bot, name, x, y, z, { ...options,
                requireSelectionSnapshot: true, resolvePath: () => syntheticSelection(),
                validateSource: () => undefined, readSchematic: () => schematic });
        };
        await f.deliver(packet(`Andy confirm schematic ${f.token}`));
        assert.equal(f.calls.builder.length, 1);
        assert.match(f.calls.routes.at(-1)[1], /completed and verified/i);
        assert.equal(writes, 0);
        assert.equal(f.client.session, undefined);
    } finally { cleanupConsentFixture(); }
});

test('real builder rejects a changed resolved snapshot before reading or writing', async () => {
    try {
        for (const changed of [syntheticSelection('changed'), syntheticSelection('fixture', 'changed')]) {
            const f = await pendingFixture(); let reads = 0, writes = 0;
            f.client.write = () => { writes++; };
            globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
                f.calls.builder.push(name);
                return continueSchematic(bot, name, x, y, z, { ...options,
                    requireSelectionSnapshot: true, resolvePath: () => changed,
                    validateSource: () => { reads++; } });
            };
            await f.deliver(packet(`Andy confirm schematic ${f.token}`));
            assert.equal(f.calls.builder.length, 1);
            assert.match(f.calls.routes.at(-1)[1], /source or provenance changed/i);
            assert.equal(reads, 0); assert.equal(writes, 0);
        }
    } finally { cleanupConsentFixture(); }
});

test('public fake grants cannot enter the real builder under ask', async () => {
    setSettings({ ...config, schematic_continuation_policy: 'ask' });
    let touched = 0; const logs = [];
    const result = await continueSchematic({}, 'pack1:1:1', 10, 64, -5, {
        continuationGrant: {}, continuationAuthorizationCurrent: () => true,
        placementOptions: resolvePlacementOptions(config, { mode: 'delicate', orientation: 'east' }),
        resolvePath: () => { touched++; }, writeLog: message => logs.push(message),
    });
    assert.equal(result, false); assert.equal(touched, 0);
    assert.match(logs.join(' '), /authorization/i);
});

test('live grant is revoked on lifecycle or connection change after action entry', async () => {
    try {
        for (const mutate of [f => f.bot.emit('world'), f => f.client.emit('end'),
            f => { f.client.socket.destroyed = true; }, f => { f.bot.players.Builder.uuid = '33333333-3333-4333-8333-333333333333'; },
            () => setSettings({ ...config, schematic_continuation_policy: 'deny' })]) {
            const f = await pendingFixture();
            globalThis.__offlineContinue = (bot, name, x, y, z, options) => {
                f.calls.builder.push(name);
                const check = claim => checkHumanContinuationGrant(options.continuationGrant, bot, name, x, y, z,
                    options.placementOptions, options.allowNonvalidatedSchematic, options.requireStrictSchematicValidation, claim);
                assert.equal(check(true), true); assert.equal(check(false), true);
                mutate(f);
                assert.equal(check(false), false);
                return false;
            };
            await f.deliver(packet(`Andy confirm schematic ${f.token}`));
            assert.equal(f.calls.builder.length, 1);
            assert.doesNotMatch(f.calls.routes.at(-1)[1], /completed and verified/);
        }
    } finally { cleanupConsentFixture(); }
});

test('native confirmation cancelled during action startup never invokes builder', async () => {
    try {
        const f = await pendingFixture();
        f.agent.actions.executing = true;
        let interrupted;
        const started = new Promise(resolve => { interrupted = resolve; });
        f.agent.requestInterrupt = () => { interrupted(); };
        const confirmation = f.deliver(packet(`Andy confirm schematic ${f.token}`));
        await started;
        f.bot.emit('world');
        f.agent.actions.executing = false;
        await confirmation;
        assert.equal(f.calls.builder.length, 0);
        assert.match(f.calls.routes.at(-1)[1], /stopped without a status report/);
    } finally { cleanupConsentFixture(); }
});

test('fixed-origin destructive requests use one-use grants for explicit and operator consent', async () => {
    try {
        for (const policy of ['ask', 'allow', 'deny', 'off']) {
            const f = await fixture();
            f.bot.output = ''; f.agent.actions = new ActionManager(f.agent);
            setSettings({ ...config, schematic_continuation_policy: policy });
            let selections = 0;
            globalThis.__offlineSelection = selector => { selections++; assert.equal(selector, 'pack1:1:1'); return syntheticSelection(); };
            let calls = 0;
            globalThis.__offlineDestructive = (bot, name, x, y, z, options) => {
                calls++;
                const check = (claim, xx = x) => checkHumanDestructiveGrant(options.destructiveGrant, bot, name, xx, y, z,
                    options.placementOptions, options.allowNonvalidatedSchematic, options.requireStrictSchematicValidation, claim);
                assert.equal(check(true, x + 1), false); assert.equal(check(true), true); assert.equal(check(true), false);
                assert.equal(checkHumanDestructiveSelection(options.destructiveGrant, syntheticSelection('tampered')), false);
                assert.equal(checkHumanDestructiveSelection(options.destructiveGrant, syntheticSelection()), true);
                return true;
            };
            await f.deliver(packet('Andy !buildSchematic("pack1:1:1", 10, 64, -5, "destructive")'));
            assert.equal(selections, 2); assert.equal(calls, 1);
            assert.match(f.calls.routes.at(-1)[1], /completed and verified/);
        }
        const configured = await fixture(); configured.bot.output = ''; configured.agent.actions = new ActionManager(configured.agent);
        setSettings({ ...config, schematic_placement_mode: 'destructive' });
        globalThis.__offlineSelection = () => syntheticSelection();
        let configuredCalls = 0;
        globalThis.__offlineDestructive = () => { configuredCalls++; return true; };
        await configured.deliver(packet('Andy !buildSchematic("pack1:1:1", 10, 64, -5)'));
        assert.equal(configuredCalls, 1);
        const revoked = await fixture(); revoked.bot.output = ''; revoked.agent.actions = new ActionManager(revoked.agent);
        setSettings({ ...config, schematic_placement_mode: 'destructive' });
        let release, entered, revokedCalls = 0;
        const started = new Promise(resolve => { entered = resolve; });
        globalThis.__offlineSelection = async () => { entered(); await new Promise(resolve => { release = resolve; }); return syntheticSelection(); };
        globalThis.__offlineDestructive = () => { revokedCalls++; return true; };
        const pending = revoked.deliver(packet('Andy !buildSchematic("pack1:1:1", 10, 64, -5)'));
        await started; setSettings({ ...config, schematic_placement_mode: 'delicate' }); release(); await pending;
        assert.equal(revokedCalls, 0, 'operator policy change revokes the in-flight request');
        for (const command of [
            'Andy !buildSchematic("pack1:1:1", null, null, null, "destructive")',
            'Andy !buildSchematic("pack1:1:1", 10, 64, -5, "destructive") trailing',
        ]) {
            const f = await fixture();
            setSettings({ ...config, schematic_placement_mode: 'destructive' });
            let selections = 0; globalThis.__offlineSelection = () => { selections++; return syntheticSelection(); };
            await f.deliver(packet(command));
            assert.equal(selections, 0, command);
            assert.doesNotMatch(f.calls.routes.at(-1)[1], /Consent recorded/);
        }
        const f = await fixture();
        await f.agent.handleMessage('Builder', 'Andy !buildSchematic("pack1:1:1", 10, 64, -5, "destructive")', null, {}, {});
        assert.doesNotMatch(f.calls.routes.at(-1)[1], /Consent recorded/);
    } finally { cleanupConsentFixture(); }
});

test('real offline destructive builder probes permission and fails before digging without a server reply', async () => {
    try {
        const f = await fixture('offline', () => {}, true); f.bot.output = ''; f.bot.interrupt_code = false;
        f.agent.actions = new ActionManager(f.agent);
        const Vec3 = require('vec3'), Block = require('prismarine-block')('1.21.4');
        const stone = mcdata.blocksByName.stone.defaultState;
        Object.assign(f.bot, { game: { gameMode: 'creative', dimension: 'overworld', minY: -64, height: 384 },
            entity: { position: new Vec3(8, 63.5, -4.5), width: 0.6, height: 1.8 }, entities: {}, digTime: () => 0,
            dig() { throw new Error('unexpected unguarded dig'); }, placeBlock() { throw new Error('unexpected unguarded place'); },
            pathfinder: { movements: {}, setMovements(movements) { this.movements = movements; }, async goto() {} },
            blockAt(position) {
                const name = position.x === 10 && position.y === 64 && position.z === -5 ? 'dirt' : position.y <= 63 ? 'stone' : 'air';
                const block = Block.fromStateId(mcdata.blocksByName[name].defaultState, 0); block.position = position; return block;
            },
        });
        const writes = []; f.client.write = (name) => writes.push(name);
        const schematic = { version: '1.21.4', size: new Vec3(1, 1, 1), offset: new Vec3(0, 0, 0),
            palette: [stone], blocks: [0], getBlock: () => Block.fromStateId(stone, 0) };
        globalThis.__offlineSelection = () => syntheticSelection();
        globalThis.__offlineDestructive = (bot, name, x, y, z, options) => buildTrustedDestructiveSchematic(bot, name, x, y, z,
            { ...options, requireSelectionSnapshot: true, resolvePath: () => syntheticSelection(), validateSource: () => undefined, readSchematic: () => schematic });
        await f.deliver(packet('Andy !buildSchematic("pack1:1:1", 10, 64, -5, "destructive")'));
        assert.deepEqual(writes, ['chat_command'], JSON.stringify(f.calls.routes));
        assert.match(f.calls.routes.at(-1)[1], /Timed out.*confirmation/i);
        assert.equal(f.client.session, undefined);
    } finally { cleanupConsentFixture(); }
});


test('real agent interrupt distinguishes transition cleanup from a reentrant interrupt', async () => {
    for (const reentrant of [false, true]) {
        const f = await fixture();
        const actions = new ActionManager(f.agent);
        f.agent.actions = actions;
        f.bot.collectBlock = { cancelTask() {} };
        f.bot.pathfinder = { stop() {} };
        f.bot.pvp = { stop() {} };
        let nested = false;
        f.bot.stopDigging = () => {
            if (reentrant && !nested) {
                nested = true;
                f.agent.requestInterrupt();
            }
            actions.executing = false;
        };
        actions.executing = true;
        const handle = setPendingSchematicCancellation(f.agent, () => {});
        let entered = 0;
        const result = await actions.runSchematicConsentAction(handle, 'action:approved', () => { entered++; }, () => true, { timeout: 0 });
        assert.equal(result.success, !reentrant);
        assert.equal(entered, reentrant ? 0 : 1);
    }
});

test('actual agent lifecycle notifies post-entry consent cancellation', async t => {
    for (const kind of ['stop', 'replacement', 'interrupt', 'death', 'world', 'respawn', 'bot end', 'bot disconnect', 'client end', 'client error', 'reconnect']) {
        await t.test(kind, async () => {
            const f = await fixture();
            f.agent.actions = new ActionManager(f.agent);
            f.agent._disconnectHandled = true;
            f.bot.output = '';
            f.bot.stopDigging = () => {};
            f.bot.collectBlock = { cancelTask() {} };
            f.bot.pathfinder = { stop() {} };
            f.bot.pvp = { stop() {} };
            if (kind === 'death') {
                // Install the real death handler without starting the agent's perpetual update loop.
                f.agent.npc = { init() {} };
                const emit = f.bot.emit;
                const schedule = globalThis.setTimeout;
                try {
                    f.bot.emit = function (event, ...args) { return event === 'idle' ? false : emit.call(this, event, ...args); };
                    globalThis.setTimeout = () => 0;
                    f.agent.startEvents();
                } finally {
                    f.bot.emit = emit;
                    globalThis.setTimeout = schedule;
                }
                f.bot.removeAllListeners('idle');
            }
            let release, cancelled = 0;
            const handle = setPendingSchematicCancellation(f.agent, () => { cancelled++; release(); });
            const pending = f.agent.actions.runSchematicConsentAction(handle, 'action:approved',
                () => new Promise(resolve => { release = resolve; }), () => true, { timeout: 0 });
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(f.agent.actions.executing, true);
            let other;
            if (kind === 'stop') other = f.agent.actions.stop();
            if (kind === 'replacement') other = f.agent.actions.runAction('action:other', () => {}, { timeout: 0 });
            if (kind === 'interrupt') f.agent.requestInterrupt();
            if (kind === 'death') f.bot.emit('death');
            if (kind === 'world') f.bot.emit('world');
            if (kind === 'respawn') f.client.emit('respawn', {});
            if (kind === 'bot end') f.bot.emit('end');
            if (kind === 'bot disconnect') f.bot.emit('disconnect');
            if (kind === 'client end') f.client.emit('end');
            if (kind === 'client error') f.client.emit('error', new Error('test disconnect'));
            if (kind === 'reconnect') other = f.agent._setupEventHandlers(null, null);
            const result = await pending;
            if (other) await other;
            assert.equal(cancelled, 1);
            assert.equal(result.success, false);
            assert.equal(result.interrupted, true);
        });
    }
});

test('death does not invalidate a newer scope registered by its cancellation callback', async () => {
    const f = await fixture();
    f.agent.actions = new ActionManager(f.agent);
    f.bot.output = '';
    f.bot.stopDigging = () => {};
    f.bot.collectBlock = { cancelTask() {} };
    f.bot.pathfinder = { stop() {} };
    f.bot.pvp = { stop() {} };
    f.agent.npc = { init() {} };
    const emit = f.bot.emit, schedule = globalThis.setTimeout;
    try {
        f.bot.emit = function (event, ...args) { return event === 'idle' ? false : emit.call(this, event, ...args); };
        globalThis.setTimeout = () => 0;
        f.agent.startEvents();
    } finally { f.bot.emit = emit; globalThis.setTimeout = schedule; }
    f.bot.removeAllListeners('idle');
    let release, next, nextCancelled = 0;
    const handle = setPendingSchematicCancellation(f.agent, () => {
        next = setPendingSchematicCancellation(f.agent, () => { nextCancelled++; });
        release();
    });
    const pending = f.agent.actions.runSchematicConsentAction(handle, 'action:approved',
        () => new Promise(resolve => { release = resolve; }), () => true, { timeout: 0 });
    await new Promise(resolve => setImmediate(resolve));
    f.bot.emit('death');
    assert.equal((await pending).success, false);
    assert.equal(nextCancelled, 0);
    assert.equal((await f.agent.actions.runSchematicConsentAction(next, 'action:next', () => {}, () => true, { timeout: 0 })).success, true);
    assert.equal(nextCancelled, 0);
});
