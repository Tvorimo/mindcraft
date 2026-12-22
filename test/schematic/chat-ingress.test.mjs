import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '../../src/agent/agent.js';
import { buildCommand, parseCommandBlock } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';
import { resolveSchematicPlacementOptions } from '../../src/agent/library/schematic/placement-options.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';

const parse = (message, options = { botName: 'Andy', knownBotNames: ['Alex'] }) =>
    parseSchematicRequest(message, options);
const controlPrefixes = ['\u0000', '\u0009', '\u000a', '\u000d', '\u0085', '\u001b', '\u007f', '\u009f', ' \u0000\u0085 '];

test('addressed and concise build grammar normalizes to named action parameters', () => {
    const natural = parse('Andy, build pack1/04_pagoda clearing facing east');
    assert.deepEqual(natural, {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'clearing', orientation: 'east' },
    });
    const bang = parse('!buildSchematic pack1 04_pagoda clearing east');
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
    const advanced = parse('Andy, build pack1/04_pagoda clearing facing east radius=3 threshold=8 strategy=all step=2 selection=first_valid bisectDepth=1 x=-1.5 y=64 z=2');
    assert.equal(advanced.kind, 'request');
    assert.deepEqual(advanced.params, {
        pack: 'pack1', name: '04_pagoda', mode: 'clearing', orientation: 'east', radius: 3,
        threshold: 8, strategy: 'all', step: 2, selection: 'first_valid', bisectDepth: 1, x: -1.5, y: 64, z: 2,
    });
    for (const malformed of [
        'Andy, build pack1/04_pagoda clearing clearing',
        'Andy, build pack1/04_pagoda clearing facing east west',
        'Andy, build pack1/04_pagoda clearing radius=3 radius=4',
        'Andy, build pack1/04_pagoda clearing radius=3 and then !stop',
        'Andy, build pack1/04_pagoda clearing "east"',
        'Andy, build pack1/04_pagoda clearing trailing',
        'Andy, build pack1/04_pagoda balanced',
        'Andy, build pack1/04_pagoda clearing x=1',
        '!buildSchematic pack1 04_pagoda clearing east; !stop',
        '!buildSchematic pack1 04_pagoda clearing facing east',
    ]) {
        assert.equal(parse(malformed).kind, 'error', malformed);
    }
});

test('direct preparation policies compose with horizontal search phrases and named modifiers', () => {
    assert.deepEqual(parse('Andy, build pack1/04_pagoda grading nearby radius=3 strategy=all'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'grading', search: true, radius: 3, strategy: 'all' },
    });
    assert.deepEqual(parse('!buildSchematic pack1 04_pagoda destructive search=true radius=2'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'destructive', search: true, radius: 2 },
    });
    assert.deepEqual(parse('Andy, build pack1/04_pagoda clearing nearby'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'clearing', search: true },
    });
    assert.equal(parse('Andy, build pack1/04_pagoda grading search=false nearby').kind, 'error');
});

test('grading budgets normalize identically through addressed chat, shorthand, and LLM command options', () => {
    const addressed = parse('Andy, build pack1/04_pagoda grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64');
    const concise = parse('!buildSchematic pack1 04_pagoda grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64');
    const llm = parseCommandBlock('```json\n{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"grading","gradingMaxCut":1,"gradingMaxFill":2,"gradingMaxReads":3000,"gradingMaxEdits":64}}\n```');
    const expected = {
        pack: 'pack1', name: '04_pagoda', mode: 'grading',
        gradingMaxCut: 1, gradingMaxFill: 2, gradingMaxReads: 3000, gradingMaxEdits: 64,
    };

    for (const request of [addressed, concise, llm]) {
        assert.ok(request.kind === 'request' || request.kind === undefined);
        assert.deepEqual(request.params, expected);
        const command = buildCommand(request.commandName ?? '!buildSchematic', request.params);
        assert.equal(command.error, undefined);
        assert.deepEqual(command.params, expected);
    }
    const settings = {
        schematic_placement_mode: 'clearing',
        schematic_grading_max_cut: 4,
        schematic_grading_max_fill: 3,
        schematic_grading_max_reads: 5000,
        schematic_grading_max_edits: 96,
    };
    const limits = (options, config) => {
        const resolved = resolveSchematicPlacementOptions(options, config);
        return {
            mode: resolved.mode,
            gradingMaxCut: resolved.gradingMaxCut,
            gradingMaxFill: resolved.gradingMaxFill,
            gradingMaxReads: resolved.gradingMaxReads,
            gradingMaxEdits: resolved.gradingMaxEdits,
        };
    };
    const explicit = { mode: 'grading', gradingMaxCut: 1, gradingMaxFill: 2, gradingMaxReads: 3000, gradingMaxEdits: 64 };
    for (const request of [addressed, concise, llm]) assert.deepEqual(limits(request.params, settings), explicit);
    assert.deepEqual(limits({ mode: 'grading' }, settings), {
        mode: 'grading', gradingMaxCut: 4, gradingMaxFill: 3, gradingMaxReads: 5000, gradingMaxEdits: 96,
    });
    assert.deepEqual(limits({ mode: 'grading' }, {}), {
        mode: 'grading', gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
    });
});

test('destructive intent is separate from the clearing policy and malformed grading budgets fail closed', () => {
    const destructiveRequests = [
        parse('Andy, build pack1/04_pagoda destructive'),
        parse('!buildSchematic pack1 04_pagoda destructive'),
        parseCommandBlock('```json\n{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"destructive"}}\n```'),
    ];
    for (const request of destructiveRequests) {
        const command = buildCommand(request.commandName ?? '!buildSchematic', request.params);
        assert.equal(command.error, undefined);
        assert.equal(command.params.mode, 'destructive');
        assert.equal(resolveSchematicPlacementOptions(command.params).allowsDestructiveClassification, true);
    }

    const clearing = buildCommand('buildSchematic', { pack: 'pack1', name: '04_pagoda', mode: 'clearing', clearSite: true });
    assert.equal(clearing.error, undefined);
    assert.equal(clearing.params.clearSite, true);
    assert.equal(resolveSchematicPlacementOptions(clearing.params).allowsDestructiveClassification, false);
    assert.equal(resolveSchematicPlacementOptions(clearing.params).allowsReviewedVegetationClearing, true);

    for (const malformed of [
        'Andy, build pack1/04_pagoda gradingMaxCut=1',
        'Andy, build pack1/04_pagoda clearing gradingMaxFill=1',
        'Andy, build pack1/04_pagoda grading gradingMaxCut=-1',
        'Andy, build pack1/04_pagoda grading gradingMaxFill=1.5',
        'Andy, build pack1/04_pagoda grading gradingMaxReads=9007199254740992',
        'Andy, build pack1/04_pagoda grading gradingMaxCut=1 gradingMaxCut=2',
        'Andy, build pack1/04_pagoda grading unknownBudget=1',
    ]) assert.equal(parse(malformed).kind, 'error', malformed);

    for (const [key, value] of [['gradingMaxCut', -1], ['gradingMaxFill', 1.5], ['gradingMaxReads', 0], ['gradingMaxEdits', 0]]) {
        assert.ok(buildCommand('buildSchematic', { pack: 'pack1', name: '04_pagoda', mode: 'grading', [key]: value }).error, key);
    }
});

test('requests addressed to another known bot are recognized without local execution', () => {
    assert.deepEqual(parse('Alex, build pack1/04_pagoda clearing facing east'), { kind: 'other-bot' });
    assert.deepEqual(parse('!stop'), { kind: 'no-match' });
    assert.deepEqual(parse('What is the weather?'), { kind: 'no-match' });
});

test('control characters before addressed actions are terminal without capturing unrelated chat', () => {
    for (const prefix of controlPrefixes) {
        for (const body of ['build pack1/04_pagoda clearing', 'continue the last schematic']) {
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
        for (const body of ['build pack1/04_pagoda clearing', 'continue the last schematic']) {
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
        runUserCommand: (...args) => dispatches.push(args),
    });

    assert.equal(await agent.handleMessage('player', 'Andy, build pack1/04_pagoda clearing facing east'), true);
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0][1].params, {
        pack: 'pack1', name: '04_pagoda', mode: 'clearing', orientation: 'east',
    });

    assert.equal(await agent.handleMessage('player', 'Andy, build pack1/04_pagoda grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64'), true);
    assert.deepEqual(dispatches[1][1].params, {
        pack: 'pack1', name: '04_pagoda', mode: 'grading',
        gradingMaxCut: 1, gradingMaxFill: 2, gradingMaxReads: 3000, gradingMaxEdits: 64,
    });

    assert.equal(await agent.handleMessage('player', '!buildSchematic pack1 04_pagoda clearing east trailing'), false);
    assert.equal(dispatches.length, 2);
    assert.equal(responses.length, 1);
    assert.match(responses[0][1], /Schematic request refused/);

    assert.equal(await agent.handleMessage('player', '!buildSchematic pack1 04_pagoda grading gradingMaxReads=0'), true);
    assert.ok(dispatches[2][1].error, 'out-of-range grading budgets should be rejected by registered command metadata');

    const legacy = await agent.handleMessage('player', '!stop');
    assert.equal(legacy, true);
    assert.equal(dispatches.length, 4);
    assert.equal(dispatches[3][1].commandName, '!stop');
});

test('player finder and remembered-option bang commands use registered named-parameter actions', async () => {
    const dispatches = [];
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy',
        shut_up: false,
        self_prompter: { isActive: () => false, shouldInterrupt: () => false },
        routeResponse: () => {},
        runUserCommand: (...args) => { dispatches.push(args); },
    });

    assert.equal(await agent.handleMessage('player', 'Andy, where can you build pack1/04_pagoda?'), true);
    assert.deepEqual(dispatches[0][1].params, { pack: 'pack1', name: '04_pagoda' });
    assert.equal(dispatches[0][1].commandName, '!findSchematicSite');

    assert.equal(await agent.handleMessage('player', '!findSchematicSite pack1 04_pagoda east options=3 maxTier=destructive'), true);
    assert.deepEqual(dispatches[1][1].params, {
        pack: 'pack1', name: '04_pagoda', orientation: 'east', options: 3, maxTier: 'destructive',
    });
    assert.equal(await agent.handleMessage('player', '!buildSchematic option=2'), true);
    assert.deepEqual(dispatches[2][1].params, { option: 2 });
    assert.equal(dispatches[1][1].commandName, '!findSchematicSite');
    assert.equal(dispatches[2][1].commandName, '!buildSchematic');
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
        runUserCommand: () => { dispatches++; },
        routeResponse: () => assert.fail('other-bot-addressed input must not respond locally'),
    });

    assert.equal(await agent.handleMessage('player', 'Alex, build pack1/04_pagoda clearing facing east'), false);
    assert.equal(dispatches, 0);
});

test('model JSON command blocks remain on the existing named-parameter path', () => {
    const parsed = parseCommandBlock('```json\n{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"clearing","orientation":"east"}}\n```');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.deepEqual(parsed.params, { pack: 'pack1', name: '04_pagoda', mode: 'clearing', orientation: 'east' });
});

test('natural finder, prefix, selection, and continuation phrases normalize to named actions', () => {
    assert.deepEqual(parse('Andy, find a spot for 04 of pack1 facing east'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', prefix: '04', orientation: 'east' },
    });
    assert.deepEqual(parse('Andy, build schematic #02 from pack1'), {
        kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', prefix: '02' },
    });
    assert.deepEqual(parse('Andy, where can you build pack1/04_pagoda'), {
        kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: '04_pagoda' },
    });
    assert.deepEqual(parse('Andy, find 3 spots for 04 of pack1'), {
        kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', prefix: '04', options: 3 },
    });
    assert.deepEqual(parse('Andy, check 3 places for pack1/04_pagoda including demolition'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', name: '04_pagoda', options: 3, maxTier: 'destructive' },
    });
    assert.deepEqual(parse('!findSchematicSite pack1 04_pagoda east options=3 maxTier=destructive'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', name: '04_pagoda', orientation: 'east', options: 3, maxTier: 'destructive' },
    });
    for (const [message, index] of [
        ['Andy, build option 2', 2], ['Andy, use spot 2', 2], ['Andy, go with #2', 2], ['!buildSchematic option=2', 2],
    ]) assert.deepEqual(parse(message), {
        kind: 'request', commandName: '!buildSchematic', params: { option: index },
    }, message);
    for (const message of ['Andy, continue building', 'Andy, resume the build', 'Andy, finish the schematic']) {
        assert.deepEqual(parse(message), { kind: 'request', commandName: '!continueSchematic', params: {} }, message);
    }
});

test('natural intent tables parse policy, search, orientation, coordinate, and anchored filler phrases', () => {
    assert.deepEqual(parse('Andy, could you please find a cozy cottage pack1/04_pagoda nearby around here rotated south'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', name: '04_pagoda', search: true, orientation: 'south' },
    });
    assert.deepEqual(parse('Andy, find a flat spot for 04 of pack1 grade the slope to the north at 120 64 -30'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', prefix: '04', maxTier: 'grading', search: true, orientation: 'north', x: 120, y: 64, z: -30 },
    });
    assert.deepEqual(parse('Andy, build pack1/04_pagoda without clearing at x=120 y=64 z=-30'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: '04_pagoda', mode: 'delicate', x: 120, y: 64, z: -30 },
    });
    assert.deepEqual(parse('Andy, build a cozy cottage pack1/04_pagoda please'), {
        kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: '04_pagoda' },
    });
    assert.equal(parse('Andy, build a cozy cottage').kind, 'error', 'filler cannot replace the required selector anchor');
});

test('contradictions, duplicate assignments, malformed coordinates, and unsupported tails refuse terminally', () => {
    for (const malformed of [
        'Andy, build pack1/04_pagoda clear grass grade the slope',
        'Andy, build pack1/04_pagoda clear grass and demolish and rebuild',
        'Andy, find 2 spots for pack1/04_pagoda options=3',
        'Andy, find pack1/04_pagoda maxTier=grading including demolition',
        'Andy, where can you build pack1/04_pagoda??',
        'Andy, build pack1/04_pagoda facing east rotated south',
        'Andy, build pack1/04_pagoda at 1 2',
        'Andy, build pack1/04_pagoda at x=1 y=2 z=Infinity',
        'Andy, find 6 spots for pack1/04_pagoda',
        'Andy, find pack1/04_pagoda unsupported',
        'Andy, find a spot for pack1/04_pagoda and remove anything dangerous',
        'Andy, build option 2 at 1 2 3',
        '!findSchematicSite pack1 04_pagoda options=2 options=3',
        '!buildSchematic option=0',
    ]) assert.equal(parse(malformed).kind, 'error', malformed);
});

test('natural finder routing preserves other-bot ownership and malformed requests never dispatch', async (t) => {
    assert.deepEqual(parse('Alex, find 3 spots for 04 of pack1'), { kind: 'other-bot' });
    const dispatches = [];
    const responses = [];
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy', shut_up: false,
        self_prompter: { isActive: () => false, shouldInterrupt: () => false },
        routeResponse: (...args) => responses.push(args),
        runUserCommand: (...args) => dispatches.push(args),
    });
    assert.equal(await agent.handleMessage('player', 'Andy, find 6 spots for pack1/04_pagoda'), false);
    assert.equal(dispatches.length, 0);
    assert.equal(responses.length, 1);
    assert.match(responses[0][1], /Schematic request refused/);
});
