import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Run the actual routing and peer-dispatch methods without providers, sockets,
// audio, or a server. The translation gate makes the await boundary observable.
function fixture() {
    const source = readFileSync(new URL('../../src/agent/agent.js', import.meta.url), 'utf8');
    const start = source.indexOf('    async routeResponse(');
    const end = source.indexOf('    startEvents() {', start);
    assert.ok(start >= 0 && end > start);
    let conversation = readFileSync(new URL('../../src/agent/conversation.js', import.meta.url), 'utf8');
    assert.equal((conversation.match(/^import .*;$/gm) || []).length, 3);
    conversation = conversation.replace(/^import .*;\n/gm, '');
    assert.ok(conversation.includes('export default convoManager;'));
    conversation = conversation.replace('export default convoManager;', '');

    const chats = [], whispers = [], output = [], peers = [], speech = [], translations = [], displays = [];
    const settings = { speak: true, chat_ingame: true, chat_bot_messages: true, only_chat_with: [], known_bot_peers: [] };
    const hooks = { translate: text => Promise.resolve(text), redact: text => text, whisper: () => {} };
    const context = vm.createContext({
        settings, console,
        containsCommand: () => null,
        redactCommandFragments: text => hooks.redact(text),
        handleTranslation: text => { translations.push(text); return hooks.translate(text); },
        sendOutputToServer: (name, message) => output.push([name, message]),
        sendBotChatToServer: (name, message) => peers.push([name, { ...message }]),
        speak: (text, model) => speech.push([text, model]),
    });
    vm.runInContext(`${conversation}\nclass TestAgent {\n${source.slice(start, end)}\n}\nglobalThis.TestAgent = TestAgent; globalThis.manager = convoManager;`, context);
    const agent = new context.TestAgent();
    Object.assign(agent, { name: 'Andy', prompter: { profile: { speak_model: 'system' } }, bot: {
        chat: message => chats.push(message),
        whisper: (name, message) => { whispers.push([name, message]); hooks.whisper(name); },
    } });
    context.manager.initAgent(agent);
    const openChat = agent.openChat.bind(agent);
    agent.openChat = (...args) => { const pending = openChat(...args); displays.push(pending); return pending; };
    return { agent, manager: context.manager, settings, hooks, chats, whispers, output, peers, speech, translations, displays };
}

function gateTranslation(f) {
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.hooks.translate = async text => { entered(); await gate; return `translated ${text}`; };
    return { started, release };
}

test('guard is rechecked after awaited translation for chat and output', async () => {
    for (const remainsCurrent of [false, true]) {
        const f = fixture(), gate = gateTranslation(f);
        let current = true;
        const pending = f.agent.routeResponse('Builder', 'advisory', () => current);
        await gate.started;
        assert.deepEqual(f.translations, ['advisory']);
        assert.deepEqual(f.chats, []);
        assert.deepEqual(f.output, []);
        current = remainsCurrent;
        gate.release();
        await pending;
        assert.deepEqual(f.chats, remainsCurrent ? ['translated advisory '] : []);
        assert.deepEqual(f.output, remainsCurrent ? [['Andy', 'translated advisory ']] : []);
        assert.deepEqual(f.speech, [], 'guarded messages never enter TTS');
    }
});

test('guard is rechecked after translation and before each whisper', async () => {
    for (const scenario of ['invalidated-during-translation', 'current', 'invalidated-after-first']) {
        const f = fixture(), gate = gateTranslation(f);
        f.settings.only_chat_with = ['Alice', 'Bob', 'Carol'];
        let current = true;
        f.hooks.whisper = () => { if (scenario === 'invalidated-after-first') current = false; };
        const pending = f.agent.routeResponse('Builder', 'advisory', () => current);
        await gate.started;
        assert.deepEqual(f.whispers, []);
        if (scenario === 'invalidated-during-translation') current = false;
        gate.release();
        await pending;
        const names = scenario === 'current' ? ['Alice', 'Bob', 'Carol']
            : scenario === 'invalidated-after-first' ? ['Alice'] : [];
        assert.deepEqual(f.whispers, names.map(name => [name, 'translated advisory ']));
        assert.deepEqual(f.chats, []);
        assert.deepEqual(f.output, []);
        assert.deepEqual(f.speech, []);
    }
});

test('peer dispatch rechecks the guard after redaction and before sending', async () => {
    const f = fixture();
    f.settings.known_bot_peers = ['Peer'];
    f.manager._getConvo('Peer').active = true;
    let current = true, redactions = 0;
    f.hooks.redact = text => { redactions++; current = false; return text; };
    await f.agent.routeResponse('Peer', 'advisory', () => current);
    assert.equal(redactions, 1, 'invalidation occurs after entering the peer branch');
    assert.deepEqual(f.peers, []);
    assert.deepEqual(f.translations, []);
    assert.deepEqual(f.chats, []);
    assert.deepEqual(f.output, []);
});

test('current guarded peer dispatch is allowed but its asynchronous public display fails closed', async () => {
    const f = fixture();
    f.settings.known_bot_peers = ['Peer'];
    f.manager._getConvo('Peer').active = true;
    let current = true;
    await f.agent.routeResponse('Peer', 'advisory', () => current);
    current = false;
    assert.deepEqual(f.peers, [['Peer', { message: 'advisory', start: false, end: false }]]);
    assert.deepEqual(f.displays, [], 'guarded peer dispatch must not start an unguarded display');
    assert.deepEqual(f.translations, []);
    assert.deepEqual(f.chats, []);
    assert.deepEqual(f.output, []);
    assert.deepEqual(f.speech, []);
});

test('ordinary unguarded chat, TTS, whispers and peer display retain their routing', async () => {
    const f = fixture();
    await f.agent.routeResponse('Builder', 'ordinary');
    assert.deepEqual(f.chats, ['ordinary ']);
    assert.deepEqual(f.output, [['Andy', 'ordinary ']]);
    assert.deepEqual(f.speech, [['ordinary', 'system']]);
    f.settings.only_chat_with = ['Alice', 'Bob'];
    await f.agent.routeResponse('Builder', 'private');
    assert.deepEqual(f.whispers, [['Alice', 'private '], ['Bob', 'private ']]);
    f.settings.only_chat_with = [];
    f.settings.known_bot_peers = ['Peer'];
    f.manager._getConvo('Peer').active = true;
    const gate = gateTranslation(f);
    await f.agent.routeResponse('Peer', 'hello');
    await gate.started;
    assert.deepEqual(f.peers, [['Peer', { message: 'hello', start: false, end: false }]]);
    assert.equal(f.displays.length, 3);
    gate.release();
    await f.displays.at(-1);
    assert.deepEqual(f.chats, ['ordinary ', 'translated (To Peer) hello ']);
    assert.deepEqual(f.output, [['Andy', 'ordinary '], ['Andy', 'translated (To Peer) hello ']]);
    assert.deepEqual(f.speech, [['ordinary', 'system'], ['(To Peer) hello', 'system']]);
});
