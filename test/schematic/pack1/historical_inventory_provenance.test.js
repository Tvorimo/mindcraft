import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { historicalInventoryMetadata, provenanceAllowed, schematicProvenance } from '../../../src/utils/schematic/provenance.js';
import { resolveSchematicPath, SCHEMATICS_DIR } from '../../../src/utils/schematic/paths.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const inventoryName = 'schematics/tooling/historical_artifacts.v1.json';
const sha = data => createHash('sha256').update(data).digest('hex');
const digestPath = file => `${file}.provenance.sha256`;
const reportPath = file => `${file}.provenance.json`;

test('all 58 active pinned variants have exact historical pairs and policy', async () => {
  const inventory = JSON.parse(await readFile(path.join(root, inventoryName))).artifacts;
  const variants = Object.entries(inventory).filter(([name]) => /\.mc\d+(?:\.\d+)+\.schem$/.test(name));
  assert.equal(variants.length, 58);
  for (const [name, digest] of variants) {
    const file = path.join(root, name), version = /\.mc(\d+(?:\.\d+)+)\.schem$/.exec(name)[1];
    const bytes = await readFile(file), text = await readFile(reportPath(file), 'utf8');
    assert.equal(sha(bytes), digest, name);
    assert.equal(text, historicalInventoryMetadata(name, digest, version), name);
    assert.equal(await readFile(digestPath(file), 'utf8'), `${sha(text)}\n`, name);
    const result = await schematicProvenance(file, bytes);
    assert.equal(result.validationStatus, 'HISTORICAL_UNKNOWN', `${name}: ${result.reason}`);
    assert.equal(provenanceAllowed(result), true);
    assert.equal(provenanceAllowed(result, { allowNonvalidatedSchematic: true, requireStrictSchematicValidation: true }), false);
  }
  const name = variants.find(([file]) => file.endsWith('.mc1.21.4.schem'))[0];
  const selector = `pack1:${path.basename(name)}`;
  assert.equal(await resolveSchematicPath(selector, SCHEMATICS_DIR, { version: '1.21.4' }), path.join(root, name));
  await assert.rejects(resolveSchematicPath(selector, SCHEMATICS_DIR, {
    version: '1.21.4', allowNonvalidatedSchematic: true, requireStrictSchematicValidation: true,
  }), /HISTORICAL_UNKNOWN|No compatible/);
});

test('historical metadata rejects tampering and missing pairs fail closed', async () => {
  // The isolated miniature repository contains only copies; mutations never touch
  // the real inventory, assets, sidecars, or any pre-existing fixture directory.
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'mindcraft-historical-provenance-'));
  try {
    const copy = async name => {
      await mkdir(path.dirname(path.join(sandbox, name)), { recursive: true });
      await copyFile(path.join(root, name), path.join(sandbox, name));
    };
    for (const name of ['src/utils/schematic/provenance.js', 'src/utils/schematic/sponge_structure.js', 'src/utils/schematic/bounded_nbt.js',
      'schematics/tooling/history_registry.mjs', 'schematics/tooling/convert_history.mjs', inventoryName]) await copy(name);
    await cp(path.join(root, 'schematics/tooling/block_history/generated'), path.join(sandbox, 'schematics/tooling/block_history/generated'), { recursive: true });
    await writeFile(path.join(sandbox, 'package.json'), '{"type":"module"}\n');
    await symlink(path.join(root, 'node_modules'), path.join(sandbox, 'node_modules'), 'dir');
    const inventory = JSON.parse(await readFile(path.join(root, inventoryName))).artifacts;
    const [name, expected] = Object.entries(inventory).find(([p]) => /\.mc1\.21\.4\.schem$/.test(p));
    await copy(name);
    const file = path.join(sandbox, name), inventoryFile = path.join(sandbox, inventoryName);
    const { schematicProvenance: check, historicalInventoryMetadata: metadata } = await import(pathToFileURL(path.join(sandbox, 'src/utils/schematic/provenance.js')).href);
    const original = await readFile(file), text = metadata(name, expected, '1.21.4');
    const writePair = async content => {
      await writeFile(reportPath(file), content);
      await writeFile(digestPath(file), `${sha(content)}\n`);
    };
    const invalid = async () => assert.equal((await check(file)).validationStatus, 'INVALID');
    await invalid(); // pre-migration pair absent
    await writePair(text);
    assert.equal((await check(file)).validationStatus, 'HISTORICAL_UNKNOWN');
    const report = JSON.parse(text);
    for (const change of [
      { artifact: 'wrong.mc1.21.4.schem' }, { artifactPath: `${name}.other` },
      { targetVersion: '26.1' }, { sha256: '0'.repeat(64) },
      { inventorySha256: '0'.repeat(64) }, { validation: 'STRICT_VALIDATED' },
      { format: 'historical-inventory-v2' }, { extra: true },
    ]) {
      await writePair(JSON.stringify({ ...report, ...change }, null, 2) + '\n');
      await invalid();
    }
    for (const malformed of [text.replace('"artifactPath":', '"artifactPath": "duplicate",\n  "artifactPath":'),
      text.replace('"artifactPath":', '"artifact\\u0050ath": "duplicate",\n  "artifactPath":'), '{', `${text} `]) {
      await writePair(malformed); await invalid();
    }
    await writePair(text);
    await writeFile(digestPath(file), `${'0'.repeat(64)}\n`); await invalid();
    const invalidUtf8 = Buffer.concat([Buffer.from(text), Buffer.from([0xff])]);
    await writePair(invalidUtf8); await invalid();
    await writePair(text);
    await writeFile(file, Buffer.concat([original, Buffer.from([0])])); await invalid();
    assert.equal((await check(file, original)).validationStatus, 'INVALID');
    await writeFile(file, original);
    const copied = path.join(path.dirname(file), 'copied.mc1.21.4.schem');
    await copyFile(file, copied); await copyFile(reportPath(file), reportPath(copied)); await copyFile(digestPath(file), digestPath(copied));
    assert.equal((await check(copied)).validationStatus, 'INVALID');
    const artifactLink = path.join(path.dirname(file), 'linked.mc1.21.4.schem');
    await symlink(file, artifactLink);
    assert.equal((await check(artifactLink)).validationStatus, 'INVALID');
    await rm(digestPath(file)); await invalid();
    await rm(reportPath(file));
    await invalid();
    await symlink(path.join(sandbox, 'missing'), digestPath(file)); await invalid();
    await rm(digestPath(file));
    await symlink(path.join(sandbox, 'missing'), reportPath(file)); await invalid();
    await rm(reportPath(file));
    await writePair(text);
    const otherReport = path.join(sandbox, 'other-report.json');
    await writeFile(otherReport, text);
    await rm(reportPath(file)); await symlink(otherReport, reportPath(file)); await invalid();
    await rm(reportPath(file)); await writePair(text);
    const otherDigest = path.join(sandbox, 'other-digest.txt');
    await writeFile(otherDigest, `${sha(text)}\n`);
    await rm(digestPath(file)); await symlink(otherDigest, digestPath(file)); await invalid();
    await rm(digestPath(file)); await writePair(text);
    const inventoryBytes = await readFile(inventoryFile);
    await writeFile(inventoryFile, Buffer.concat([inventoryBytes, Buffer.from(' ')])); await invalid();
    await writeFile(inventoryFile, inventoryBytes);
    await rm(inventoryFile); await symlink(path.join(sandbox, 'missing'), inventoryFile); await invalid();
    assert.equal((await lstat(inventoryFile)).isSymbolicLink(), true);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
