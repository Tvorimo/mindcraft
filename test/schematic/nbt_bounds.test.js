import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fixtureBlueprint } from './provenance_fixture.js';

test('selector, provenance and reader bound gzip expansion before parsing or delegation', async (t) => {
  const require = createRequire(import.meta.url);
  const zlib = require('node:zlib');
  const original = zlib.gunzip;
  const calls = [];
  zlib.gunzip = function (bytes, options, callback) {
    return original.call(this, bytes, options, (error, output) => {
      calls.push({ limit: options?.maxOutputLength, length: output?.length, error });
      callback(error, output);
    });
  };
  syncBuiltinESMExports();
  t.after(() => { zlib.gunzip = original; syncBuiltinESMExports(); });
  const { SCHEMATIC_NBT_LIMIT: limit, boundedNbtBytes } = await import('../../src/utils/schematic/bounded_nbt.js');
  const { resolveSchematicPath } = await import('../../src/utils/schematic/paths.js');
  const { schematicProvenance } = await import('../../src/utils/schematic/provenance.js');
  const { readSchematic } = await import('../../src/utils/schematic/reader.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'schematic-nbt-bounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const digest = data => createHash('sha256').update(data).digest('hex');
  const compressed = zlib.gzipSync(Buffer.alloc(limit + 1));
  const filename = path.join(dir, 'bomb.mc1.21.4.schem');
  await writeFile(filename, compressed);

  await assert.rejects(resolveSchematicPath('bomb.schem', dir, { version: '1.21.4' }), /validation status UNKNOWN/);
  assert.equal(calls.length, 0, 'unknown provenance must not be parsed by the selector');

  const blueprint = fixtureBlueprint;
  const blueprintBytes = await readFile(new URL(`../../${blueprint}`, import.meta.url));
  const report = { schemaVersion: 1, artifact: path.basename(filename), sha256: digest(compressed),
    validation: 'NONVALIDATED', blueprint, blueprintSha256: digest(blueprintBytes),
    convertTo: null, targetVersion: null, packReport: null, packReportSha256: null };
  async function writeReport() {
    const text = JSON.stringify(report);
    await writeFile(`${filename}.provenance.json`, text);
    await writeFile(`${filename}.provenance.sha256`, `${digest(Buffer.from(text))}\n`);
  }
  await writeReport();
  await assert.rejects(resolveSchematicPath('bomb.schem', dir, { version: '1.21.4', allowNonvalidatedSchematic: true }));
  assert.equal(calls.length, 1, 'eligible provenance must reach the real selector parser');
  assert.equal(calls[0].limit, limit);
  assert.ok(calls[0].error);
  assert.equal(calls[0].length, undefined);

  report.targetVersion = '1.21.4';
  await writeReport();
  const provenance = await schematicProvenance(filename);
  assert.equal(provenance.validationStatus, 'INVALID');
  assert.equal(calls.at(-1).limit, limit);
  assert.ok(calls.at(-1).error);

  let delegated = false;
  await assert.rejects(readSchematic(compressed, '1.21.4', { read() { delegated = true; } }));
  assert.equal(delegated, false, 'an oversized input must never reach the upstream reader');
  assert.equal(calls.at(-1).limit, limit);
  assert.ok(calls.at(-1).error);

  await assert.rejects(boundedNbtBytes(Buffer.alloc(limit + 1)), /input exceeds size limit/);
  await assert.rejects(boundedNbtBytes(zlib.gzipSync(zlib.gzipSync(Buffer.from('nested')))), /Nested gzip/);
  const concatenated = Buffer.concat([zlib.gzipSync(Buffer.alloc(limit / 2)), zlib.gzipSync(Buffer.alloc(limit / 2 + 1))]);
  await assert.rejects(boundedNbtBytes(concatenated));
  const atLimit = await boundedNbtBytes(zlib.gzipSync(Buffer.alloc(limit)));
  assert.equal(atLimit.length, limit);

  const python = spawnSync('python3', ['-c', `
import pathlib, sys
sys.path.insert(0, 'schematics/tooling')
from compile_blueprint import read_schematic_nbt
try:
    read_schematic_nbt(pathlib.Path(sys.argv[1]))
except ValueError as error:
    assert 'schematic NBT exceeds size limit' in str(error), str(error)
else:
    raise AssertionError('oversized schematic was accepted')
`, filename], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(python.status, 0, python.stderr || python.error?.message);
});
