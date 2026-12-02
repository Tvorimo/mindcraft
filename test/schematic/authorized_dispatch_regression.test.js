import assert from "node:assert/strict";
import test from "node:test";
import { authorizedGameplayEdit } from "../../src/utils/schematic/authorized_gameplay_edit.js";
import { captureSchematicAttemptIdentity } from "../../src/utils/schematic/obstruction_policy.js";
import { fixture } from "./destructive_ingress_fixture.js";

test("cleanup abort rechecks synthetic revocation after reentrant transport reads and keeps the uncertain lease", { timeout: 2000 }, async () => {
  const f = fixture(["air"]);
  f.bot.game.gameMode = "creative";
  f.world.set("0,64,0", "poppy");
  f.dependencies.noConfirmation = true;
  f.dependencies.digTimeMs = 1000;
  let allowed = true, started = false, revokedByGetter = false;
  const packets = [];
  const write = f.bot._client.write;
  f.bot._client.write = (name, packet) => {
    if (name === "block_dig") { packets.push(packet.status); if (packet.status === 0) started = true; }
    return write(name, packet);
  };
  Object.defineProperty(f.bot._client.socket, "destroyed", { get() {
    if (started) { allowed = false; revokedByGetter = true; }
    return false;
  } });
  const target = f.bot.blockAt(f.bot.entity.position.offset(-100, 0, -100));
  const options = { kind: "dig", block: target, target: target.position,
    identity: captureSchematicAttemptIdentity(f.bot), authorize() {},
    assertCurrent() { if (!allowed) throw new Error("synthetic authorization revoked"); }, timeoutMs: 50 };
  await assert.rejects(authorizedGameplayEdit(f.bot, options), /Timed out|revoked/);
  assert.equal(revokedByGetter, true);
  assert.deepEqual(packets, [0], "a synthetic revocation must prevent even a cleanup cancellation packet");
  await assert.rejects(authorizedGameplayEdit(f.bot, options), /still settling|lacks server confirmation/);
});

test("authorized cleanup still cancels a started dig while retaining its uncertain lease", { timeout: 2000 }, async () => {
  const f = fixture(["air"]);
  f.bot.game.gameMode = "creative";
  f.world.set("0,64,0", "poppy");
  f.dependencies.noConfirmation = true;
  f.dependencies.digTimeMs = 1000;
  const packets = [];
  const write = f.bot._client.write;
  f.bot._client.write = (name, packet) => {
    if (name === "block_dig") packets.push(packet.status);
    return write(name, packet);
  };
  const target = f.bot.blockAt(f.bot.entity.position.offset(-100, 0, -100));
  const options = { kind: "dig", block: target, target: target.position,
    identity: captureSchematicAttemptIdentity(f.bot), authorize() {}, assertCurrent() {}, timeoutMs: 50 };
  await assert.rejects(authorizedGameplayEdit(f.bot, options), /Timed out/);
  assert.deepEqual(packets, [0, 1]);
  await assert.rejects(authorizedGameplayEdit(f.bot, options), /still settling|lacks server confirmation/);
});
