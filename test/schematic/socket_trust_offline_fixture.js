import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';
import { createMindServer, getIO } from '../../src/mindcraft/mindserver.js';
import { setSettings } from '../../src/agent/settings.js';
import { Agent } from '../../src/agent/agent.js';
import defaults from '../../settings.js';
import { DEFAULT_TRUSTED_COMMAND_SENDERS, isTrustedCommandSender } from '../../src/utils/command_trust.js';

if (process.env.MINDCRAFT_OFFLINE_SOCKET_TEST !== '1') throw new Error('Offline socket test loader required');
createMindServer(false, 0, '127.0.0.1');
const socket = getIO().connect();
const create = settings => socket.request('create-agent', settings);
const snapshot = async name => (await socket.request('get-settings', name)).settings;

function agentFixture() {
    const calls = { commands: 0, prompts: 0, routes: [] };
    const agent = Object.create(Agent.prototype);
    Object.assign(agent, {
        name: 'SocketAgent', blocked_actions: [],
        checkTaskDone: async () => {}, clearBotLogs() {},
        routeResponse: (_source, message) => calls.routes.push(message),
        actions: { stop: () => calls.commands++, cancelResume() {} },
        bot: { emit() {}, modes: { flushBehaviorLog: () => '' } },
        self_prompter: { handleUserPromptedCmd() {}, isActive: () => false, shouldInterrupt: () => false },
        history: { add() {}, save() {}, getHistory: () => [] },
        prompter: { promptConvo: () => { calls.prompts++; return '!stop'; } },
    });
    return { agent, calls };
}

test('socket profile-only creation loads shared safe defaults and denies stop', async () => {
    assert.equal((await create({ profile: { name: 'SocketDefaults' } })).success, true);
    const saved = await snapshot('SocketDefaults');
    assert.deepEqual(saved.trusted_command_senders, DEFAULT_TRUSTED_COMMAND_SENDERS);
    assert.deepEqual(saved.trusted_command_senders, defaults.trusted_command_senders);
    assert.notEqual(saved.trusted_command_senders, defaults.trusted_command_senders);
    assert.equal(saved.allow_insecure_coding, false);
    setSettings(saved);
    const { agent, calls } = agentFixture();
    assert.equal(await agent.handleMessage('UntrustedPlayer', '!stop'), false);
    assert.equal(calls.commands, 0);
    assert.match(calls.routes.at(-1), /trusted command senders/i);
    await agent.handleMessage('UntrustedPlayer', 'hello');
    assert.equal(calls.prompts, 1);
    assert.equal(calls.commands, 0, 'ordinary chat must not turn the model response into a privileged command');
    assert.match(calls.routes.at(-1), /model-generated commands/i);
});

test('only an agent-specific allowlist opts in; no global allowlist or secrets are inherited', async () => {
    const original = defaults.trusted_command_senders;
    const hadSecret = Object.hasOwn(defaults, 'test_secret');
    const originalSecret = defaults.test_secret;
    try {
        defaults.trusted_command_senders = ['GlobalOperator'];
        defaults.test_secret = 'not-for-the-snapshot';
        assert.equal((await create({ profile: { name: 'NoImplicitOptIn' } })).success, true);
        const implicit = await snapshot('NoImplicitOptIn');
        assert.deepEqual(implicit.trusted_command_senders, []);
        assert.equal(Object.hasOwn(implicit, 'test_secret'), false);
        assert.equal((await create({ profile: { name: 'ExplicitOptIn' }, auth: 'microsoft',
            trusted_command_senders: ['Builder'] })).success, true);
        const explicit = await snapshot('ExplicitOptIn');
        assert.deepEqual(explicit.trusted_command_senders, ['Builder']);
        setSettings(explicit);
        const { agent, calls } = agentFixture();
        await agent.handleMessage('UntrustedPlayer', '!stop');
        assert.equal(calls.commands, 0);
        // A claimed name is not authenticated native player provenance.
        await agent.handleMessage('Builder', '!stop');
        assert.equal(calls.commands, 0);
        await agent.handleMessage('Builder', '!buildSchematic("pack2:2:1", 0, 64, 0, "destructive")');
        assert.equal(calls.commands, 0);
        assert.match(calls.routes.at(-1), /trusted command senders/i);
    } finally {
        defaults.trusted_command_senders = original;
        if (hadSecret) defaults.test_secret = originalSecret;
        else delete defaults.test_secret;
    }
});

test('absent, null, empty, and malformed trust fail closed even after mutation', () => {
    for (const value of [undefined, null, [], false, 'Builder', {}, ['Builder', null], new Array(1)]) {
        assert.equal(isTrustedCommandSender(value, 'Builder'), false, String(value));
    }
    assert.equal(isTrustedCommandSender(['Builder'], 'Builder'), true);
    assert.equal(isTrustedCommandSender(['Builder'], 'Other'), false);
});

test('socket null resets deny and malformed updates reject without changing the snapshot', async () => {
    assert.equal((await create({ profile: { name: 'SocketReset' }, trusted_command_senders: ['Builder'] })).success, true);
    assert.equal((await socket.request('set-agent-settings', 'SocketReset', { trusted_command_senders: null })).success, true);
    const saved = await snapshot('SocketReset');
    assert.equal(saved.trusted_command_senders, null);
    setSettings(saved);
    const { agent, calls } = agentFixture();
    await agent.handleMessage('Builder', '!stop');
    assert.equal(calls.commands, 0);
    assert.equal((await socket.request('set-agent-settings', 'SocketReset', { trusted_command_senders: 'Builder' })).success, false);
    assert.deepEqual(await snapshot('SocketReset'), saved);
});
