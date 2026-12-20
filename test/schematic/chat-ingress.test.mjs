import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '../../src/agent/agent.js';
import { buildCommand, parseCommandBlock } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';

const parse = (message, options = { botName: 'Andy', knownBotNames: ['Alex'] }) =>
    parseSchematicRequest(message, options);
const controlPrefixes = ['\u0000', '\u0009', '\u000a', '\u000d', '\u0085', '\u001b', '\u007f', '\u009f', ' \u0000\u0085 '];

test('addressed and concise build grammar normalizes to named action parameters', () => {
    const natural = parse('Andy, build pack1/04_pagoda balanced facing east');
    assert.deepEqual(natural, {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'balanced', orientation: 'east' },
    });
    const bang = parse('!buildSchematic pack1 04_pagoda balanced east');
    assert.deepEqual(bang, natural);
    assert.deepEqual(buildCommand(natural.commandName, natural.params).params, natural.params);
});

test('natural and bang continuation use remembered selection without coordinates', () => {
    assert.deepEqual(parse('Andy, continue the last schematic'), {
        kind: 'request', commandName: '!continueSchematic', params: {},
    });
    assert.deepEqual(parse('!continueSchematic'), {
        kind: 'request', commandName: '!continueSchematic', params: {},
    });
    assert.equal(parse('Andy, continue the last schematic at 1 2 3').kind, 'error');
});

test('named advanced assignments are accepted while duplicates and malformed tails are terminal', () => {
    const advanced = parse('Andy, build pack1/04_pagoda balanced facing east radius=3 threshold=8 strategy=all step=2 selection=first_valid bisectDepth=1 x=-1.5 y=64 z=2');
    assert.equal(advanced.kind, 'request');
    assert.deepEqual(advanced.params, {
        pack: 'pack1', name: '04_pagoda', mode: 'balanced', orientation: 'east', radius: 3,
        threshold: 8, strategy: 'all', step: 2, selection: 'first_valid', bisectDepth: 1, x: -1.5, y: 64, z: 2,
    });
    for (const malformed of [
        'Andy, build pack1/04_pagoda balanced balanced',
        'Andy, build pack1/04_pagoda balanced facing east west',
        'Andy, build pack1/04_pagoda balanced radius=3 radius=4',
        'Andy, build pack1/04_pagoda balanced radius=3 and then !stop',
        'Andy, build pack1/04_pagoda balanced "east"',
        'Andy, build pack1/04_pagoda balanced trailing',
        'Andy, build pack1/04_pagoda balanced x=1',
        '!buildSchematic pack1 04_pagoda balanced east; !stop',
        '!buildSchematic pack1 04_pagoda balanced facing east',
    ]) {
        assert.equal(parse(malformed).kind, 'error', malformed);
    }
});

test('requests addressed to another known bot are recognized without local execution', () => {
    assert.deepEqual(parse('Alex, build pack1/04_pagoda balanced facing east'), { kind: 'other-bot' });
    assert.deepEqual(parse('!stop'), { kind: 'no-match' });
    assert.deepEqual(parse('What is the weather?'), { kind: 'no-match' });
});

test('control characters before addressed actions are terminal without capturing unrelated chat', () => {
    for (const prefix of controlPrefixes) {
        for (const body of ['build pack1/04_pagoda balanced', 'continue the last schematic']) {
            assert.equal(parse(`Andy,${prefix}${body}`).kind, 'error', JSON.stringify({ prefix, body }));
            assert.deepEqual(parse(`Alex,${prefix}${body}`), { kind: 'other-bot' });
            assert.deepEqual(parse(`Unknown,${prefix}${body}`), { kind: 'no-match' });
        }
        assert.deepEqual(parse(`Andy,${prefix}what is the weather?`), { kind: 'no-match' });
    }
});

test('control-prefixed addressed actions are refused without dispatch or model fallback', async (t) => {
    const previousAgents = serverProxy.agents;
    serverProxy.agents = [{ name: 'Alex', in_game: true }];
    t.after(() => { serverProxy.agents = previousAgents; });
    const responses = [];
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy',
        routeResponse: (...args) => responses.push(args),
        runUserCommand: () => assert.fail('malformed requests must not dispatch'),
        bot: { modes: { flushBehaviorLog: () => assert.fail('malformed requests must not fall back to model handling') } },
    });

    for (const prefix of controlPrefixes) {
        for (const body of ['build pack1/04_pagoda balanced', 'continue the last schematic']) {
            assert.equal(await agent.handleMessage('player', `Andy,${prefix}${body}`), false);
            assert.match(responses.at(-1)[1], /Schematic request refused/);
            assert.equal(await agent.handleMessage('player', `Alex,${prefix}${body}`), false);
        }
    }
    assert.equal(responses.length, controlPrefixes.length * 2);
});

test('chat ingress dispatches one normalized action and terminally refuses malformed requests', async () => {
    const dispatches = [];
    const responses = [];
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy',
        shut_up: false,
        self_prompter: { isActive: () => false, shouldInterrupt: () => false },
        routeResponse: (...args) => responses.push(args),
        runUserCommand: async (...args) => dispatches.push(args),
    });

    assert.equal(await agent.handleMessage('player', 'Andy, build pack1/04_pagoda balanced facing east'), true);
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0][1].params, {
        pack: 'pack1', name: '04_pagoda', mode: 'balanced', orientation: 'east',
    });

    assert.equal(await agent.handleMessage('player', '!buildSchematic pack1 04_pagoda balanced east trailing'), false);
    assert.equal(dispatches.length, 1);
    assert.equal(responses.length, 1);
    assert.match(responses[0][1], /Schematic request refused/);

    const legacy = await agent.handleMessage('player', '!stop');
    assert.equal(legacy, true);
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1][1].commandName, '!stop');
});

test('chat addressed to another known bot is not dispatched locally', async (t) => {
    const previousAgents = serverProxy.agents;
    serverProxy.agents = [{ name: 'Alex', in_game: true }];
    t.after(() => { serverProxy.agents = previousAgents; });
    let dispatches = 0;
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy',
        shut_up: false,
        self_prompter: { isActive: () => false, shouldInterrupt: () => false },
        runUserCommand: async () => { dispatches++; },
        routeResponse: () => assert.fail('other-bot-addressed input must not respond locally'),
    });

    assert.equal(await agent.handleMessage('player', 'Alex, build pack1/04_pagoda balanced facing east'), false);
    assert.equal(dispatches, 0);
});

test('model JSON command blocks remain on the existing named-parameter path', () => {
    const parsed = parseCommandBlock('```json\n{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"balanced","orientation":"east"}}\n```');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.deepEqual(parsed.params, { pack: 'pack1', name: '04_pagoda', mode: 'balanced', orientation: 'east' });
});
