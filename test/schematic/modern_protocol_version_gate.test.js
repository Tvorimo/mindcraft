import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const mineflayerRoot = dirname(require.resolve("mineflayer/package.json"));
const protocolRoot = dirname(require.resolve("minecraft-protocol/package.json"));
const source = fileURLToPath(new URL("../../src/utils/schematic/", import.meta.url));
const protocolManifest = JSON.parse(readFileSync(join(protocolRoot, "package.json"), "utf8"));

const cases = [
  { name: "accepts nested reviewed protocol even when top-level version differs", nested: "1.68.0", top: "9.9.9", accepted: true },
  { name: "rejects nested incompatible protocol despite reviewed top-level and identical schemas", nested: "1.68.1", top: "1.68.0" },
  { name: "rejects an older schema-identical nested protocol", nested: "1.67.0", top: "1.68.0" },
  { name: "rejects missing protocol version", nested: null, top: "1.68.0" },
  { name: "rejects missing protocol package name", nested: "1.68.0", noName: true, top: "1.68.0" },
  { name: "rejects missing nested manifest instead of falling back to top-level", missing: true, top: "1.68.0" },
  { name: "rejects duplicate escaped version keys", duplicate: true, top: "1.68.0" },
  { name: "rejects malformed package metadata", malformed: true, top: "1.68.0" },
  { name: "rejects an unidentifiable supplied client even with a reviewed nested version", nested: "1.68.0", top: "1.68.0", custom: true },
  { name: "rejects a client from a different protocol package", nested: "1.68.0", top: "1.68.0", otherClient: true },
];

for (const scenario of cases) {
  test(scenario.name, t => {
    // Real, independently resolved package copies: only their metadata differs.
    const root = mkdtempSync(join(tmpdir(), "mindcraft-protocol-gate-"));
    if (!process.env.MINDCRAFT_TEST_KEEP_TEMP) t.after(() => rmSync(root, { recursive: true, force: true }));
    const modules = join(root, "node_modules");
    const mineflayer = join(modules, "mineflayer");
    const nested = join(mineflayer, "node_modules", "minecraft-protocol");
    const top = join(modules, "minecraft-protocol");
    mkdirSync(modules, { recursive: true });
    cpSync(mineflayerRoot, mineflayer, { recursive: true });
    cpSync(protocolRoot, nested, { recursive: true });
    cpSync(protocolRoot, top, { recursive: true });
    writeFileSync(join(top, "package.json"), JSON.stringify({ ...protocolManifest, version: scenario.top }));
    // Make the nested module resolvable even without its metadata, as npm/Node
    // can fall back to index.js and accidentally find a different manifest.
    writeFileSync(join(nested, "index.js"), "module.exports = require('./src/index.js');\n");
    const nestedManifest = join(nested, "package.json");
    if (scenario.missing) {
      // A directory in place of the manifest simulates unreadable metadata without deleting files.
      cpSync(join(nested, "src"), join(root, "no-manifest", "src"), { recursive: true });
      writeFileSync(join(root, "no-manifest", "index.js"), "module.exports = require('./src/index.js');\n");
      // Rename the fixture copy, leaving the original untouched.
      const { renameSync } = require("node:fs");
      renameSync(nested, join(root, "original-nested"));
      renameSync(join(root, "no-manifest"), nested);
    } else if (scenario.duplicate) {
      writeFileSync(nestedManifest, '{"name":"minecraft-protocol","version":"1.68.0","\\u0076ersion":"1.68.0","main":"src/index.js"}');
    } else if (scenario.malformed) {
      writeFileSync(nestedManifest, JSON.stringify({ ...protocolManifest, version: "1.68.0" }));
    } else {
      const metadata = { ...protocolManifest };
      if (scenario.nested === null) delete metadata.version;
      else metadata.version = scenario.nested;
      if (scenario.noName) delete metadata.name;
      writeFileSync(nestedManifest, JSON.stringify(metadata));
    }
    const target = join(root, "src");
    mkdirSync(target);
    for (const file of ["authorized_gameplay_edit.js", "observed_gameplay_connection.js", "world_lifecycle.js"])
      cpSync(join(source, file), join(target, file));
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    const script = `
      import assert from 'node:assert/strict';
      import { EventEmitter } from 'node:events';
      import { createRequire } from 'node:module';
      const require = createRequire(${JSON.stringify(pathToFileURL(join(root, 'entry.js')).href)});
      const loaderRequire = createRequire(require.resolve('mineflayer/lib/loader.js'));
      const protocol = loaderRequire('minecraft-protocol');
      assert.notEqual(loaderRequire.resolve('minecraft-protocol'), require.resolve('minecraft-protocol'));
      require('mineflayer/lib/loader.js');
      if (${Boolean(scenario.malformed)}) require('node:fs').writeFileSync(${JSON.stringify(nestedManifest)}, '{"name":"minecraft-protocol",');
      const Client = ${Boolean(scenario.otherClient)} ? require('minecraft-protocol').Client : protocol.Client;
      const client = ${Boolean(scenario.custom)} ? new EventEmitter() : new Client(false, '1.21.4');
      Object.defineProperty(client, 'state', { value: 'play', writable: true });
      client.ended = false; client.socket = { destroyed: false }; client.write = (...args) => packets.push(args);
      const packets = [], bot = Object.assign(new EventEmitter(), { _client: client, version: '1.21.4',
        world: {}, game: { dimension: 'overworld' }, digTime: () => 0,
        supportFeature: require('minecraft-data')('1.21.4').supportFeature });
      // Neither this field nor identical minecraft-data schemas can authorize a different client.
      bot.protocolVersion = '1.68.0'; client.protocolPackageVersion = ${scenario.accepted ? "'9.9.9'" : "'1.68.0'"};
      const { trackObservedGameplayConnection } = await import(${JSON.stringify(pathToFileURL(join(target, 'observed_gameplay_connection.js')).href)});
      const { assertAuthorizedGameplaySupport, authorizedGameplayEdit } = await import(${JSON.stringify(pathToFileURL(join(target, 'authorized_gameplay_edit.js')).href)});
      trackObservedGameplayConnection(bot); client.emit('login');
      if (${Boolean(scenario.accepted)}) assert.doesNotThrow(() => assertAuthorizedGameplaySupport(bot, 'dig'));
      else {
        assert.throws(() => assertAuthorizedGameplaySupport(bot, 'dig'), /minecraft-protocol 1\\.68\\.0/);
        await assert.rejects(authorizedGameplayEdit(bot, { kind: 'dig' }), /minecraft-protocol 1\\.68\\.0/);
        assert.deepEqual(packets, [], 'no read probe or dig packet');
      }
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      env: process.env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  });
}
