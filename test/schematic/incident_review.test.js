import { createRoutingFixture } from "./routing_fixture.js";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const url = path => JSON.stringify(new URL(path, root).href);
const fixtureRoot = createRoutingFixture();
const loader = fileURLToPath(new URL('./commands-loader.js', import.meta.url));

function check(body) {
    const script = `
        import assert from 'node:assert/strict';
        const settings = globalThis.__testSettings = {
            allow_insecure_coding: false, trusted_command_senders: ['Sunny26639'],
            known_bot_peers: ['Alice'], max_commands: 1, only_chat_with: [], chat_ingame: true,
        };
        const { setSettings } = await import(${url('src/agent/settings.js')});
        const syncSettings = () => setSettings(settings);
        syncSettings();
        const { Agent } = await import(${url('src/agent/agent.js')});
        const commands = await import(${url('src/agent/commands/index.js')});
        const router = await import(${url('src/agent/schematic_request.js')});
        const convo = (await import(${url('src/agent/conversation.js')})).default;
        const calls = { builds: 0, prompts: 0, generated: 0, history: [], routes: [], chat: [], whisper: [], lifecycle: [] };
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', blocked_actions: [], shut_up: false, task: { data: null },
            bot: { version: '1.21.4', output: '', interrupt_code: false, autoEat: {},
                modes: { flushBehaviorLog: () => '' },
                chat: text => calls.chat.push(text), whisper: (...args) => calls.whisper.push(args) },
            actions: { runAction: async (_name, fn) => { await fn(); return { message: 'done' }; } },
            history: { add: (...args) => calls.history.push(args), save() {}, getHistory: () => [] },
            prompter: { promptConvo: async () => { calls.prompts++; return 'No command.'; } },
            coder: { generateCode: async () => { calls.generated++; return 'generated'; } },
            self_prompter: { shouldInterrupt: () => false, isActive: () => false,
                handleUserPromptedCmd: (...args) => calls.lifecycle.push(args) },
            routeResponse: async (_to, message) => calls.routes.push(message),
            checkTaskDone: async () => {}, openChat() {},
        });
        globalThis.__schematicBuild = async () => { calls.builds++; };
        const { attachSignedChat } = await import(${url('test/schematic/signed_chat_test_fixture.js')});
        const signedChat = await attachSignedChat(agent, 'Sunny26639');
        agent.bot.chat = text => calls.chat.push(text);
        agent.bot.whisper = (...args) => calls.whisper.push(args);
        const nativeChat = (text, source = 'Sunny26639') => signedChat(text.startsWith('!') ? agent.name + ' ' + text : text, source);
        ${body}
    `;
    const child = spawnSync(process.execPath, ['--experimental-loader', loader, '--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, MINDCRAFT_SCHEMATIC_FIXTURE_ROOT: fixtureRoot } });
    assert.equal(child.status, 0, child.stderr + child.stdout);
}

test('all explicitly peer-addressed chat is ignored before command extraction or inference', () => check(`
    convo.updateAgents([{ name: 'DynamicPeer', in_game: true }]);
    for (const message of ['Alice build a house', 'Alice: please build id 01 from group 02 of pack2',
        'Alice:!buildSchematic("pack2:02:01")', '@alice!stop', 'Alice, hello', 'DynamicPeer build a house']) {
        await nativeChat(message);
    }
    assert.equal(calls.builds, 0);
    assert.equal(calls.prompts, 0);
    assert.equal(calls.routes.length, 0);
`));

test('real default coding guard prevents generated execution until explicit opt-in', () => check(`
    const actual = (await import(new URL('settings.js', ${url('')}))).default;
    Object.assign(settings, actual, { trusted_command_senders: ['Builder'], max_commands: 1 });
    syncSettings();
    let executions = 0;
    agent.coder.generateCode = async () => { calls.generated++; executions++; return 'generated'; };
    agent.openChat = () => {};
    agent.prompter.promptConvo = async () => '!newAction("test")';
    const { actionsList } = await import(${url('src/agent/commands/actions.js')});
    const action = actionsList.find(item => item.name === '!newAction');
    assert.equal(commands.commandExists('!newAction'), false);
    await commands.executeCommand(agent, '!newAction("test")');
    await action.perform(agent, 'test');
    await agent.handleMessage('Builder', '!newAction("test")');
    await agent.handleMessage('Builder', 'do something');
    assert.equal(calls.generated, 0);
    assert.equal(executions, 0);
    settings.allow_insecure_coding = true;
    settings.trusted_command_senders = []; syncSettings();
    assert.equal(commands.commandExists('!newAction'), true);
    await agent.handleMessage('Builder', '!newAction("test")');
    await agent.handleMessage('Builder', 'do something');
    assert.equal(calls.generated, 0);
    assert.equal(executions, 0);
    settings.trusted_command_senders = ['Builder']; syncSettings();
    await agent.handleMessage('OtherPlayer', '!newAction("test")');
    assert.equal(executions, 0);
    await nativeChat('!newAction("test")', 'Builder');
    await nativeChat('do something', 'Builder');
    assert.equal(calls.generated, 0, 'insecure coding disables native chat authority');
    assert.equal(executions, 0);
    await action.perform(agent, 'test'); // The coder is a counter-only mock, not generated code.
    assert.equal(calls.generated, 1);
    assert.equal(executions, 1);
`));

test('known/dynamic peers and unknown senders cannot obtain model-generated commands', () => check(`
    settings.allow_insecure_coding = true;
    syncSettings();
    convo.updateAgents([{ name: 'DynamicPeer', in_game: true }]);
    for (const sender of ['Alice', 'DynamicPeer', 'UnknownPeer']) {
        agent.prompter.promptConvo = async () => { calls.prompts++; return '!newAction("build a house")'; };
        await agent.handleMessage(sender, 'please help build');
        await agent.handleMessage(sender, '!buildSchematic("pack2:02:01")');
    }
    assert.equal(calls.generated, 0);
    assert.equal(calls.builds, 0);
    assert.equal(calls.lifecycle.length, 0);
`));

test('direct command quotations and incomplete fragments never execute or reach inference', () => check(`
    for (const message of ['the example is !buildSchematic("pack2:02:01")',
        '!buildSchematic("pack2:02:01"', '!stop(', '!stop() trailing',
        '!buildSchematic("pack2:02:01") !stop', 'Andy: !buildSchematic("pack2:02:01") trailing']) {
        await nativeChat(message);
    }
    assert.equal(calls.builds, 0);
    assert.equal(calls.prompts, 0);
`));

test('agent-specific blacklist is enforced at dispatch, including model output', () => check(`
    agent.blocked_actions = ['!buildSchematic'];
    const result = await commands.executeCommand(agent, '!buildSchematic("pack2:02:01")');
    assert.match(result, /blocked|unavailable/i);
    agent.prompter.promptConvo = async () => '!buildSchematic("pack2:02:01")';
    await nativeChat('build something');
    await nativeChat('Andy build id 01 from group 02 of pack2');
    assert.equal(calls.builds, 0);
`));

test('disabled insecure coding is absent from docs and examples and cannot be dispatched', () => check(`
    const { Examples } = await import(${url('src/utils/examples.js')});
    const examples = new Examples(null, 10);
    const original = [[{ role: 'assistant', content: '!newAction("test")' }], [{ role: 'assistant', content: '!stats' }]];
    await examples.load(original);
    assert.doesNotMatch(await examples.createExampleMessage([]), /!newAction/);
    assert.equal(original.length, 2);
    assert.equal(commands.commandExists('!newAction'), false);
    assert.doesNotMatch(commands.getCommandDocs(agent), /!newAction/);
    await commands.executeCommand(agent, '!newAction("test")');
    agent.prompter.promptConvo = async () => '!newAction("test")';
    await nativeChat('build something');
    assert.equal(calls.generated, 0);
    settings.allow_insecure_coding = true;
    syncSettings();
    await examples.load(original);
    assert.match(await examples.createExampleMessage([]), /!newAction/);
    const { readFileSync } = await import('node:fs');
    const defaults = JSON.parse(readFileSync(${url('profiles/defaults/_default.json')}.replace('file://', ''), 'utf8'));
    assert.doesNotMatch(defaults.bot_responder, /!newAction/);
    settings.allow_insecure_coding = false; syncSettings();
    await examples.load(defaults.conversation_examples);
    assert.ok(examples.examples.length > 0);
    assert.doesNotMatch(JSON.stringify(examples.examples), /!newAction/);
`));

test('model-generated incomplete zero-argument command does not cancel an action', () => check(`
    let stops = 0;
    agent.actions.stop = async () => { stops++; };
    for (const fragment of ['!stop(', '!stop("unfinished', '!stop(garbage)']) {
        agent.prompter.promptConvo = async () => fragment;
        await nativeChat('hello');
    }
    assert.equal(stops, 0);
`));

test('real event handlers require signed addressed public chat and preserve peer/user filters', () => check(`
    const whisper = agent.bot.listeners('whisper').at(-1);
    const message = 'Andy build 01 from group 02 of pack2';
    globalThis.__numOtherAgents = 1;
    await agent.bot.listeners('chat').at(-1)('Sunny26639', message);
    assert.equal(calls.builds, 0);
    await whisper('Sunny26639', message);
    assert.equal(calls.builds, 0, 'whisper display labels do not authorize commands');
    await nativeChat(message);
    assert.equal(calls.builds, 1);
    globalThis.__numOtherAgents = 0;
    await nativeChat(message);
    assert.equal(calls.builds, 2);
    await whisper('Alice', '!buildSchematic("pack2:02:01")');
    await whisper('Mallory', '!buildSchematic("pack2:02:01")');
    await whisper('system', '!buildSchematic("pack2:02:01")');
    settings.only_chat_with = ['SomeoneElse']; syncSettings();
    await nativeChat(message);
    assert.equal(calls.builds, 2);
    assert.equal(calls.prompts, 0);
`));

test('direct and routed builds use the real ActionManager and trusted stop cleans up without duplicate dispatch', () => check(`
    const { ActionManager } = await import(${url('src/agent/action_manager.js')});
    agent.actions = new ActionManager(agent);
    for (const message of ['Andy build 01 from group 02 of pack2', '!buildSchematic("pack2:02:01")']) {
        let started, release;
        const start = new Promise(resolve => { started = resolve; });
        const pending = new Promise(resolve => { release = resolve; });
        globalThis.__schematicBuild = async () => { calls.builds++; started(); await pending; };
        agent.requestInterrupt = () => { agent.bot.interrupt_code = true; release(); };
        const build = nativeChat(message);
        await start;
        assert.equal(agent.actions.executing, true);
        assert.equal(agent.actions.currentActionLabel, 'action:buildSchematic');
        agent.actions.resume_func = () => {};
        await nativeChat('!stop');
        await build;
        assert.equal(agent.actions.executing, false);
        assert.equal(agent.actions.currentActionLabel, '');
        assert.equal(agent.actions.resume_func, null);
    }
    assert.equal(calls.builds, 2);
    assert.equal(calls.prompts, 0);
    assert.equal(calls.lifecycle.length, 4);
`));

test('public and private output redact complete and incomplete command tokens', () => check(`
    agent.openChat = Agent.prototype.openChat;
    for (const message of ['!newAction("test")', '!newAction(', '!newAction', 'used !stop']) {
        await Agent.prototype.openChat.call(agent, message);
        settings.only_chat_with = ['Sunny26639']; syncSettings();
        await Agent.prototype.openChat.call(agent, message);
        settings.only_chat_with = []; syncSettings();
    }
    assert.equal(calls.chat.length, 4);
    assert.equal(calls.whisper.length, 4);
    for (const text of [...calls.chat, ...calls.whisper.map(([, text]) => text)]) assert.doesNotMatch(text, /!\\w+/);
`));
