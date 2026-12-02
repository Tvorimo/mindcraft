import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers";
import { createRequire } from "node:module";
import { fixture } from "./destructive_ingress_fixture.js";
import { trackObservedGameplayConnection, hasObservedGameplayConnection } from "../../src/utils/schematic/observed_gameplay_connection.js";
import { trackBotWorldLifecycle } from "../../src/utils/schematic/world_lifecycle.js";
import { authorizedGameplayEdit } from "../../src/utils/schematic/authorized_gameplay_edit.js";
import { captureSchematicAttemptIdentity, isSchematicAttemptIdentityCurrent } from "../../src/utils/schematic/obstruction_policy.js";

const require = createRequire(import.meta.url);
const Vec3 = require("vec3");
const nbt = require("prismarine-nbt");
const pos = new Vec3(0, 64, 0);
const token = packet => JSON.parse(packet.command.slice(packet.command.indexOf("{"))).text;

function offline(version = "1.21.4", login = true) {
  const f = fixture(["cobblestone"], 1, version);
  f.world.set("0,64,0", "dirt");
  f.bot.game.gameMode = "creative";
  const client = f.bot._client;
  Object.assign(client, { state: "play", version, socket: Object.assign(new EventEmitter(), { destroyed: false }) });
  trackBotWorldLifecycle(f.bot);
  trackObservedGameplayConnection(f.bot);
  if (login) client.emit("login", { enforcesSecureChat: false });
  f.dependencies.serverWorld = new Map([["0,64,0", "dirt"]]);
  f.dependencies.noConfirmation = true;
  f.dependencies.noReadConfirmation = true;
  f.dependencies.digTimeMs = 1000;
  f.packets = []; f.phases = []; f.aims = 0;
  f.dependencies.onAim = () => { f.aims++; };
  f.bot.on("schematicEditAuthorization", event => f.phases.push(event));
  f.dependencies.onWrite = (name, packet) => { f.packets.push([name, packet]); };
  return f;
}
function dig(f, timeoutMs = 75) {
  const identity = captureSchematicAttemptIdentity(f.bot);
  const block = f.bot.blockAt(pos);
  return authorizedGameplayEdit(f.bot, { kind: "dig", block, target: pos, identity, timeoutMs,
    assertCurrent() { assert.ok(isSchematicAttemptIdentityCurrent(f.bot, identity), "world identity changed"); },
    authorize() { assert.equal(f.bot.blockAt(pos).stateId, block.stateId, "target changed"); },
  });
}
function successWriter(f, section = false) {
  f.dependencies.onWrite = (name, packet) => {
    f.packets.push([name, packet]);
    if (name === "chat_command") setImmediate(() => f.replyRead(packet));
    if (name === "block_dig" && packet.status === 0) setImmediate(() => {
      f.dependencies.serverWorld.set("0,64,0", "air");
      if (section) f.inboundSection(pos, "air"); else f.inbound(pos, "air");
      f.acknowledge(pos, { sequenceId: packet.sequence });
    });
  };
}
function noDig(f) {
  assert.deepEqual(f.writes, []);
  assert.equal(f.aims, 0);
  assert.equal(f.packets.some(([name]) => name === "block_dig"), false);
}

for (const section of [false, true]) {
  test(`offline codec: owned fence, fresh conditional nonce and server ${section ? "section" : "block"} air succeed`, async () => {
    const f = offline(); successWriter(f, section);
    assert.equal(f.bot._client.session, undefined);
    assert.equal(f.bot._client.cipher, undefined);
    assert.equal(f.bot._client.decipher, undefined);
    await dig(f, 200);
    const commands = f.packets.filter(([name]) => name === "chat_command").map(([, packet]) => packet);
    const digPacket = f.packets.find(([name]) => name === "block_dig")[1];
    assert.equal(commands.length, 2);
    assert.match(commands[0].command, /if loaded 0 64 0 if block 0 64 0 minecraft:dirt/);
    assert.match(commands[1].command, /if loaded 0 64 0 if block 0 64 0 minecraft:air/);
    assert.match(token(commands[0]), /^mindcraft-dig-[a-f0-9]{48}$/);
    assert.notEqual(token(commands[0]), token(commands[1]));
    assert.ok(digPacket.sequence >= 0x40000000);
    assert.ok(f.phases.some(event => event.phase === "dig-authoritative-target-air-observed"));
  });
}

test("offline successive operations do not reuse owned fences or probe nonces", async () => {
  const f = offline(); successWriter(f);
  await dig(f, 200);
  f.world.set("0,64,0", "dirt");
  f.dependencies.serverWorld.set("0,64,0", "dirt");
  await dig(f, 200);
  const digs = f.packets.filter(([name]) => name === "block_dig").map(([, packet]) => packet);
  const probes = f.packets.filter(([name, packet]) => name === "chat_command" && packet.command.includes("minecraft:dirt")).map(([, packet]) => token(packet));
  assert.equal(digs.length, 2);
  assert.ok(digs[1].sequence > digs[0].sequence);
  assert.equal(probes.length, 2);
  assert.notEqual(probes[0], probes[1]);
});

for (const change of ["respawn", "client replacement"]) {
  test(`offline ${change} during probe cannot dispatch a dig`, async () => {
    const f = offline();
    f.dependencies.onWrite = (name, packet) => {
      f.packets.push([name, packet]);
      if (name === "chat_command") setImmediate(() => {
        if (change === "respawn") f.bot._client.emit("respawn", {});
        else f.bot._client = Object.assign(new EventEmitter(), { state: "play", socket: { destroyed: false }, write() {} });
        f.bot.emit("game");
      });
    };
    await assert.rejects(dig(f), /connection|identity changed/);
    noDig(f);
  });
}

for (const mode of ["missing permission", "wrong nonce", "noncanonical nonce", "actionbar", "player message", "replayed nonce"]) {
  test(`offline preflight rejects ${mode} without aiming or digging`, async () => {
    const f = offline();
    let previous;
    if (mode === "replayed nonce") {
      // A real prior probe is retired by a timeout; the next operation gets a new nonce.
      f.dependencies.onWrite = (name, packet) => { f.packets.push([name, packet]); if (name === "chat_command") previous = token(packet); };
      await assert.rejects(dig(f, 30), /Timed out/);
      noDig(f);
    }
    f.dependencies.onWrite = (name, packet) => {
      f.packets.push([name, packet]);
      if (name !== "chat_command") return;
      setImmediate(() => {
        const value = token(packet);
        if (mode === "wrong nonce") f.replyRead(packet, { token: value + "0" });
        if (mode === "replayed nonce") { assert.notEqual(value, previous); f.replyRead(packet, { token: previous }); }
        if (mode === "noncanonical nonce") f.receive("system_chat", { content: nbt.comp({ text: nbt.string(value), bold: nbt.byte(1) }), isActionBar: false });
        if (mode === "actionbar") f.replyRead(packet, { isActionBar: true });
        if (mode === "player message") {
          f.bot.emit("message", { text: value });
          f.bot._client.emit("playerChat", { plainMessage: value, verified: true });
          f.bot._client.emit("profileless_chat", { message: nbt.comp({ text: nbt.string(value) }) });
        }
      });
    };
    await assert.rejects(dig(f, 45), /Timed out.*confirmation/);
    noDig(f);
  });
}

for (const mode of ["wrong sequence", "no server update", "stale nonce"]) {
  test(`offline dispatched dig refuses ${mode} and quarantines`, async () => {
    const f = offline();
    let firstAir;
    f.dependencies.onWrite = (name, packet) => {
      f.packets.push([name, packet]);
      if (name === "chat_command" && !packet.command.includes("minecraft:air")) setImmediate(() => f.replyRead(packet));
      if (name === "block_dig" && packet.status === 0) setImmediate(() => {
        f.dependencies.serverWorld.set("0,64,0", "air");
        if (mode === "no server update") {
          f.world.set("0,64,0", "air");
          f.bot.emit(`blockUpdate:${pos}`, null, { type: 0 });
        } else f.inbound(pos, "air");
        f.acknowledge(pos, { sequenceId: packet.sequence + (mode === "wrong sequence" ? 1 : 0) });
      });
      if (name === "chat_command" && packet.command.includes("minecraft:air")) {
        if (mode === "no server update") setImmediate(() => f.replyRead(packet));
        if (mode === "stale nonce" && !firstAir) {
          firstAir = packet;
          setImmediate(() => { f.inboundSection(pos, "air"); f.replyRead(firstAir); });
        }
      }
    };
    await assert.rejects(dig(f, 65), /Timed out.*confirmation/);
    assert.equal(f.phases.some(event => event.phase === "server-confirmed"), false);
    if (mode === "stale nonce") assert.ok(f.phases.some(event => event.phase === "dig-stale-read-rejected"));
    await assert.rejects(dig(f), /lacks server confirmation/);
  });
}

for (const change of ["disconnect", "error", "socket close", "socket error", "repeated login", "client replacement", "socket replacement", "world replacement", "world missing", "dimension", "dimension missing", "respawn", "play exit"]) {
  test(`offline ${change} permanently revokes the observed lifetime before preflight`, async () => {
    const f = offline(), client = f.bot._client, socket = client.socket, world = f.bot.world, dimension = f.bot.game.dimension;
    assert.equal(hasObservedGameplayConnection(f.bot), true);
    if (change === "disconnect") client.emit("end");
    if (change === "error") client.emit("error", new Error("transport"));
    if (change === "socket close") socket.emit("close");
    if (change === "socket error") socket.emit("error", new Error("socket"));
    if (change === "repeated login") client.emit("login", {});
    if (change === "client replacement") f.bot._client = Object.assign(new EventEmitter(), { state: "play", socket, write() {} });
    if (change === "socket replacement") client.socket = { destroyed: false };
    if (change === "world replacement") f.bot.world = {};
    if (change === "world missing") f.bot.world = null;
    if (change === "dimension") f.bot.game.dimension = "nether";
    if (change === "dimension missing") f.bot.game.dimension = null;
    if (change === "respawn") client.emit("respawn", {});
    if (change === "play exit") { client.state = "configuration"; client.emit("state", "configuration", "play"); }
    assert.equal(hasObservedGameplayConnection(f.bot), false);
    f.bot._client = client; client.socket = socket; client.state = "play"; f.bot.world = world; f.bot.game.dimension = dimension;
    client.emit("login", { enforcesSecureChat: false });
    trackObservedGameplayConnection(f.bot);
    assert.equal(hasObservedGameplayConnection(f.bot), false);
    await assert.rejects(dig(f), /detailed acknowledgement/);
    noDig(f); assert.deepEqual(f.commands, []);
  });
}

test("offline disconnect after probe dispatch cannot admit a replay or dig on reconnect", async () => {
  const f = offline(), client = f.bot._client;
  f.dependencies.onWrite = (name, packet) => {
    f.packets.push([name, packet]);
    if (name === "chat_command") setImmediate(() => {
      client.emit("end"); client.emit("login", {}); f.replyRead(packet);
    });
  };
  await assert.rejects(dig(f), /connection|identity changed/);
  noDig(f);
  await assert.rejects(dig(f), /detailed acknowledgement/);
});

for (const version of ["1.20.5", "1.21.3", "1.21.5"]) {
  test(`offline unsupported ${version} fails before probe and dig`, async () => {
    const f = offline(version);
    await assert.rejects(dig(f), /sequence-only.*cannot distinguish/);
    noDig(f); assert.deepEqual(f.commands, []);
  });
}

test("offline tracking installed after login cannot fabricate a lifetime", async () => {
  const f = offline("1.21.4", false);
  await assert.rejects(dig(f), /detailed acknowledgement/);
  noDig(f); assert.deepEqual(f.commands, []);
});
