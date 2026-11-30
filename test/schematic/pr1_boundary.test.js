import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import * as builder from '../../src/utils/schematic/build_schematic.js';
import { assertAuthorizedGameplaySupport, authorizedGameplayEdit } from '../../src/utils/schematic/authorized_gameplay_edit.js';
import { parseAddressedSchematicRequest } from '../../src/agent/schematic_request.js';
import { resolvePlacementOptions } from '../../src/utils/schematic/placement_options.js';

function protocolBot(version) {
  const client = Object.assign(new EventEmitter(), { write() { throw new Error('unexpected write'); } });
  return { version, _client: client, supportFeature: () => true, digTime() { return 0; } };
}

test('PR1 exposes no privileged continuation or destructive entry points', () => {
  assert.equal(builder.continueSchematic, undefined);
  assert.equal(builder.buildTrustedDestructiveSchematic, undefined);
});

test('detailed digging acknowledgement is accepted and sequence-only protocols fail before writing', async () => {
  assert.doesNotThrow(() => assertAuthorizedGameplaySupport(protocolBot('1.18.2'), 'dig'));
  for (const version of ['1.19.4', '1.20.4', '1.21.4']) {
    const bot = protocolBot(version);
    assert.doesNotThrow(() => assertAuthorizedGameplaySupport(bot, 'place'));
    assert.throws(() => assertAuthorizedGameplaySupport(bot, 'dig'), /detailed acknowledgement/);
    await assert.rejects(authorizedGameplayEdit(bot, { kind: 'dig' }), /detailed acknowledgement/);
  }
});

test('destructive mode is rejected before resolving an asset or mutating the world', async () => {
  let touched = false;
  const ok = await builder.buildSchematic({}, 'house.schem', null, null, null, {
    placementOptions: resolvePlacementOptions({}, { mode: 'destructive' }),
    resolvePath() { touched = true; }, writeLog() {},
  });
  assert.equal(ok, false);
  assert.equal(touched, false);
});

test('parser recognizes explicit continuation and destructive requests without dispatching them', () => {
  const continuation = parseAddressedSchematicRequest('Andy continue file pack1/house at 1 64 2', 'Andy');
  assert.equal(continuation.continuation, true);
  const destructive = parseAddressedSchematicRequest('Andy build file pack1/house using destructive mode', 'Andy');
  assert.equal(destructive.placementOverrides.mode, 'destructive');
});

test('agent refuses recognized continuation and destructive requests before model or action dispatch', async () => {
  const { Agent } = await import('../../src/agent/agent.js');
  const messages = [];
  const agent = { name: 'Andy', checkTaskDone: async () => {}, routeResponse: async (_source, message) => messages.push(message) };
  for (const message of ['continue file pack1/house at 1 64 2', 'Andy build file pack1/house using destructive mode']) {
    assert.equal(await Agent.prototype.handleMessage.call(agent, 'Alex', message), false);
    assert.match(messages.at(-1), /unavailable|no build was started/i);
  }
});
