import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import test from 'node:test';
import vm from 'node:vm';

// Execute the production routing methods and TTS queue in a sandbox with no
// module loader, network APIs, real providers, or real subprocesses.
function speechFixture() {
    const agentSource = readFileSync(new URL('../../src/agent/agent.js', import.meta.url), 'utf8');
    const start = agentSource.indexOf('    async routeResponse(');
    const end = agentSource.indexOf('    startEvents() {', start);
    assert.ok(start >= 0 && end > start, 'routing methods must be present');
    let speechSource = readFileSync(new URL('../../src/agent/speak.js', import.meta.url), 'utf8');
    const imports = speechSource.match(/^import .*;$/gm) || [];
    assert.equal(imports.length, 6, 'all TTS imports must be replaced with isolated doubles');
    speechSource = speechSource.replace(/^import .*;\n/gm, '');
    assert.equal((speechSource.match(/export function speak\(/g) || []).length, 1);
    speechSource = speechSource.replace('export function speak(', 'function speak(');

    const commands = [], callbacks = [], players = [], requests = [], chats = [], output = [];
    let resolveAudio;
    const audio = new Promise(resolve => { resolveAudio = resolve; });
    const ttsConfig = { sendAudioRequest: text => { requests.push(text); return audio; } };
    const settings = { speak: true, chat_ingame: true, only_chat_with: [], known_bot_peers: [] };
    const context = vm.createContext({
        settings, Buffer, process: { platform: 'linux' },
        console: { error: (...args) => { throw new Error(args.join(' ')); } },
        exec: (command, callback) => { commands.push(command); callbacks.push(callback); },
        spawn: () => {
            const events = {};
            const player = { stdin: { write() {}, end() {} }, on: (event, callback) => { events[event] = callback; } };
            players.push(events);
            return player;
        },
        fs: {}, os: {}, path: {}, gptTTSConfig: ttsConfig, geminiTTSConfig: ttsConfig,
        convoManager: { isOtherAgent: () => false },
        containsCommand: () => null, redactCommandFragments: text => text,
        handleTranslation: text => Promise.resolve(text),
        sendOutputToServer: (name, message) => output.push([name, message]),
    });
    vm.runInContext(`${speechSource}\nclass TestAgent {\n${agentSource.slice(start, end)}\n}\nglobalThis.TestAgent = TestAgent;`, context);
    const agent = new context.TestAgent();
    Object.assign(agent, { name: 'Andy', bot: { chat: message => chats.push(message) }, prompter: { profile: { speak_model: 'system' } } });
    return { agent, commands, callbacks, players, requests, chats, output, resolveAudio };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('guarded prompts never queue behind active speech and ordinary speech continues', async () => {
    const f = speechFixture();
    await f.agent.routeResponse('Builder', 'ordinary first');
    await flush();
    assert.equal(f.commands.length, 1);
    let current = true;
    await f.agent.routeResponse('Builder', 'scoped continuation', () => current);
    assert.match(f.chats.at(-1), /scoped continuation/);
    assert.match(f.output.at(-1)[1], /scoped continuation/);
    current = false; // cancel or replace the request while the queue is busy
    await f.agent.routeResponse('Builder', 'ordinary second');
    assert.equal(f.commands.length, 1);
    f.callbacks.shift()(null);
    await flush();
    assert.equal(f.commands.length, 2);
    assert.match(f.commands[1], /ordinary second/);
    assert.ok(f.commands.every(command => !command.includes('scoped continuation')));
    f.callbacks.shift()(null);
});

test('guarded prompts do not start preprocessing while another TTS request is pending', async () => {
    const f = speechFixture();
    f.agent.prompter.profile.speak_model = 'openai/model/voice';
    await f.agent.routeResponse('Builder', 'ordinary remote');
    assert.deepEqual(f.requests, ['ordinary remote']);
    let sameWorld = true;
    await f.agent.openChat('scoped advisory', () => sameWorld);
    assert.match(f.chats.at(-1), /scoped advisory/);
    sameWorld = false; // world change while the existing request preprocesses
    f.agent.prompter.profile.speak_model = 'system';
    await f.agent.routeResponse('Builder', 'ordinary after');
    assert.deepEqual(f.requests, ['ordinary remote']);
    f.resolveAudio(Buffer.from('audio').toString('base64'));
    await flush();
    assert.equal(f.players.length, 1);
    f.players[0].exit();
    await flush();
    assert.equal(f.commands.length, 1);
    assert.match(f.commands[0], /ordinary after/);
    f.callbacks.shift()(null);
});

test('stale or failing guards suppress all delivery', async () => {
    const f = speechFixture();
    await f.agent.routeResponse('Builder', 'cancelled', () => false);
    await f.agent.routeResponse('Builder', 'failed guard', () => { throw new Error('cancelled'); });
    assert.equal(f.chats.length, 0);
    assert.equal(f.output.length, 0);
    assert.equal(f.commands.length, 0);
    assert.equal(f.requests.length, 0);
});
