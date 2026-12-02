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

test('privileged continuation and destructive entry points reject missing human grants before asset access', async () => {
  const { setSettings } = await import('../../src/agent/settings.js');
  setSettings({ schematic_continuation_policy: 'allow' });
  let touched = false;
  const common = { resolvePath() { touched = true; }, writeLog() {} };
  assert.equal(await builder.continueSchematic({}, 'house.schem', 1, 64, 2, {
    ...common, placementOptions: resolvePlacementOptions({}, { mode: 'delicate' }),
  }), false);
  assert.equal(await builder.buildTrustedDestructiveSchematic({}, 'house.schem', 1, 64, 2, {
    ...common, placementOptions: resolvePlacementOptions({}, { mode: 'destructive' }),
  }), false);
  assert.equal(touched, false);
  setSettings({});
});

test('detailed digging acknowledgement is accepted and unsupported or unverified modern protocols fail before writing', async () => {
  assert.doesNotThrow(() => assertAuthorizedGameplaySupport(protocolBot('1.18.2'), 'dig'));
  for (const version of ['1.19.4', '1.20.4', '1.21.4']) {
    const bot = protocolBot(version);
    const denial = version === '1.21.4' ? /actual Mineflayer client.*minecraft-protocol 1\.68\.0/i : /detailed acknowledgement/;
    assert.doesNotThrow(() => assertAuthorizedGameplaySupport(bot, 'place'));
    assert.throws(() => assertAuthorizedGameplaySupport(bot, 'dig'), denial);
    await assert.rejects(authorizedGameplayEdit(bot, { kind: 'dig' }), denial);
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

test('agent refuses unauthenticated addressed continuation and destructive requests before model or action dispatch', async () => {
  const { Agent } = await import('../../src/agent/agent.js');
  const messages = [];
  const agent = { name: 'Andy', checkTaskDone: async () => {}, routeResponse: async (_source, message) => messages.push(message) };
  for (const message of ['Andy continue file pack1/house at 1 64 2', 'Andy build file pack1/house using destructive mode']) {
    assert.equal(await Agent.prototype.handleMessage.call(agent, 'Alex', message), true);
    assert.match(messages.at(-1), /restricted to configured trusted command senders/i);
  }
});
