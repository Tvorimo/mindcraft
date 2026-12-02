import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { readReference } from '../../../src/utils/schematic/provenance.js';
const linuxOnlySkipReason = feature => process.platform === 'linux' ? false : `${feature} requires Linux (current platform: ${process.platform})`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sha = data => createHash('sha256').update(data).digest('hex');

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'provenance-adversarial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['src/utils/schematic/provenance.js', 'src/utils/schematic/sponge_structure.js', 'src/utils/schematic/bounded_nbt.js',
    'src/utils/schematic/paths.js', 'schematics/tooling/history_registry.mjs', 'schematics/tooling/convert_history.mjs',
    'schematics/tooling/historical_artifacts.v1.json', 'schematics/tooling/block_history.v1.json']) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await copyFile(path.join(root, name), path.join(dir, name));
  }
  for (const name of ['schematics/tooling/block_history', 'schematics/blueprints/pack1', 'schematics/schems/pack1']) {
    await cp(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const provenance = await import(pathToFileURL(path.join(dir, 'src/utils/schematic/provenance.js')).href);
  const paths = await import(pathToFileURL(path.join(dir, 'src/utils/schematic/paths.js')).href);
  return { dir, ...provenance, ...paths };
}

async function pair(file, text) {
  await writeFile(`${file}.provenance.json`, text);
  await writeFile(`${file}.provenance.sha256`, `${sha(text)}\n`);
}

test('all 58 pinned assets reject source-matching strict reclassification in an isolated copy', async t => {
  const f = await fixture(t);
  const inventory = JSON.parse(await readFile(path.join(f.dir, 'schematics/tooling/historical_artifacts.v1.json'))).artifacts;
  const variants = Object.entries(inventory).filter(([name]) => /\.mc\d+(?:\.\d+)+\.schem$/.test(name));
  assert.equal(variants.length, 58);
  const aliasDir = path.join(f.dir, 'schematics', 'unlisted');
  await mkdir(aliasDir);
  let strictCopies = 0;
  for (const [name, digest] of variants) {
    const file = path.join(f.dir, name), base = path.basename(name);
    const match = /^(.*)\.mc(\d+(?:\.\d+)+)\.schem$/.exec(base);
    const blueprint = `schematics/blueprints/pack1/${match[1]}.json`;
    const report = { artifact: base, blueprint, blueprintSha256: sha(await readFile(path.join(f.dir, blueprint))),
      convertTo: match[2], packReport: null, packReportSha256: null, schemaVersion: 1, sha256: digest,
      targetVersion: null, validation: 'STRICT_VALIDATED' };
    assert.equal(sha(await readFile(file)), digest);
    // An identical out-of-inventory copy demonstrates that the strict report
    // really matches the source and content, rather than merely being malformed.
    const alias = path.join(aliasDir, base);
    await copyFile(file, alias); await pair(alias, JSON.stringify(report));
    const control = await f.schematicProvenance(alias);
    assert.equal(control.validationStatus, 'STRICT_VALIDATED', `${name}: ${control.reason}`);
    strictCopies++;
    await pair(file, JSON.stringify(report));
    const result = await f.schematicProvenance(file);
    assert.equal(result.validationStatus, 'INVALID', name);
    assert.match(result.reason, /pinned historical/);
  }
  assert.equal(strictCopies, 58);
  const selected = variants.find(([name]) => name.endsWith('.mc1.21.4.schem'))[0];
  await assert.rejects(f.resolveSchematicPath(`pack1:${path.basename(selected)}`, f.SCHEMATICS_DIR,
    { version: '1.21.4', requireStrictSchematicValidation: true }), /INVALID|No compatible/);
  for (const name of ['02_bee_hot_air_balloon.mc1.21.4.schem', '02_bee_hot_air_balloon.mc26.1.schem']) {
    const result = await f.schematicProvenance(path.join(f.dir, 'schematics/schems/pack1', name));
    assert.equal(result.validationStatus, 'STRICT_VALIDATED', `${name}: ${result.reason}`);
  }
});

test('decoded duplicate keys, nesting, malformed inputs and bounds fail closed', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const original = await readFile(`${file}.provenance.json`, 'utf8');
  const cases = [
    original.replace('"validation":', '"validation":"NONVALIDATED","\\u0076alidation":'),
    original.replace('"validation":', '"\\u0076alidation":"NONVALIDATED","validation":'),
    original.replace('{', '{"extra":[{"a":1,"\\u0061":2}],'),
    original.replace('{', '{"extra":{"a\\"b":1,"a\\u0022b":2},'),
    original.replace('{', '{"extra":{"😀":1,"\\ud83d\\ude00":2},'),
  ];
  for (const text of cases) {
    await pair(file, text);
    assert.match((await f.schematicProvenance(file)).reason, /duplicate provenance fields/);
  }
  for (const text of ['{', original + 'x', original.replace('{', '{"extra":' + '['.repeat(130) + '0' + ']'.repeat(130) + ','),
    original + ' '.repeat(1024 * 1024)]) {
    await pair(file, text);
    assert.equal((await f.schematicProvenance(file)).validationStatus, 'INVALID');
  }
  // Equal keys in distinct objects and string contents are not duplicates.
  await pair(file, original.replace('{', '{"extra":[{"x":"\\"x\\":1"},{"x":2}],'));
  assert.match((await f.schematicProvenance(file)).reason, /invalid or mismatched provenance/);
  await pair(file, original.replace('"validation":', '"\\u0076alidation":'));
  assert.equal((await f.schematicProvenance(file)).validationStatus, 'STRICT_VALIDATED');
});

test('production reference reader rejects a real directory and oversized regular file', async () => {
  await assert.rejects(readReference(path.join(root, 'schematics/blueprints/pack1')), /invalid or oversized reference file/);
  const file = path.join(root, 'schematics/blueprints/pack1/02_bee_hot_air_balloon.json');
  await assert.rejects(readReference(file, { limit: 1 }), /invalid or oversized reference file/);
  assert.ok((await readReference(file)).length > 1);
});

test('production reference reader rejects a procfs symlink',
  { skip: linuxOnlySkipReason('Linux procfs symlink check') }, async () => {
  assert.equal(fs.lstatSync('/proc/self').isSymbolicLink(), true);
  await assert.rejects(readReference('/proc/self/status'), error => ['ENOTDIR', 'ELOOP'].includes(error.code));
});

// The pipe and socketpair are anonymous kernel objects: no directory, socket
// pathname, recursive cleanup, or same-UID pathname race is involved. The
// final descriptor-relative open is intercepted, not the production verifier.
// A pipe fd can be reopened through proc; a socket fd correctly fails ENXIO.
test('simulated intercepted final open rejects anonymous FIFO and socket descriptors',
  { skip: linuxOnlySkipReason('Anonymous descriptor reopening through Linux procfs') }, () => {
  const artifact = path.join(root, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const module = pathToFileURL(path.join(root, 'src/utils/schematic/provenance.js')).href;
  const script = `
    import assert from 'node:assert/strict';
    import {createHash} from 'node:crypto';
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import path from 'node:path';
    import {schematicProvenance} from ${JSON.stringify(module)};
    const type = process.argv[1], fd = Number(process.argv[2]), reference = process.argv[3];
    const artifact = ${JSON.stringify(artifact)};
    const sidecar = artifact + '.provenance.json', checksum = artifact + '.provenance.sha256';
    const originalReport = fs.readFileSync(sidecar);
    const report = JSON.parse(originalReport);
    report.blueprint = reference === 'blueprint-traversal' ? '../outside' : 'x';
    if (reference !== 'blueprint-traversal') {
      report.packReport = reference === 'pack-traversal' ? '../outside' : 'x';
      report.packReportSha256 = '0'.repeat(64);
    }
    const compact = JSON.stringify(report);
    assert.ok(Buffer.byteLength(compact) <= originalReport.length);
    const replacement = Buffer.from(compact.padEnd(originalReport.length));
    const digest = Buffer.from(createHash('sha256').update(replacement).digest('hex') + '\\n');
    assert.equal(type === 'fifo' ? fs.fstatSync(fd).isFIFO() : fs.fstatSync(fd).isSocket(), true);
    const original = fs.promises.open; let reached = 0, sawNonregular = false, socketError, packReady = false;
    try {
    fs.promises.open = async (name, flags, ...rest) => {
      const leaf = path.basename(String(name));
      if (reference !== 'blueprint' && (leaf === path.basename(sidecar) || leaf === path.basename(checksum))) {
        const handle = await original(name, flags, ...rest);
        const bytes = leaf === path.basename(sidecar) ? replacement : digest;
        let position = 0;
        handle.read = async (buffer, offset, length) => {
          const count = bytes.copy(buffer, offset, position, position + length); position += count;
          return {bytesRead: count, buffer};
        };
        if (leaf === path.basename(checksum)) packReady = true;
        return handle;
      }
      if ((reference === 'blueprint' && leaf === '02_bee_hot_air_balloon.json') ||
          (reference === 'pack' && packReady && leaf === 'x')) {
        reached++;
        assert.ok(flags & fs.constants.O_NOFOLLOW);
        assert.ok(flags & fs.constants.O_NONBLOCK);
        try {
          const handle = await original('/proc/self/fd/' + fd, flags & ~fs.constants.O_NOFOLLOW, ...rest);
          const stat = await handle.stat(); sawNonregular = stat.isFIFO();
          return handle;
        } catch (error) { socketError = error.code; throw error; }
      }
      return original(name, flags, ...rest);
    }; syncBuiltinESMExports();
      const result = await schematicProvenance(artifact);
      if (reference.endsWith('-traversal')) {
        assert.equal(reached, 0); assert.equal(result.validationStatus, 'INVALID');
        assert.match(result.reason, reference === 'pack-traversal' ? /invalid pack report reference/ : /blueprint provenance mismatch/);
        console.log(reference + ': rejected');
      } else {
        assert.equal(reached, 1);
        assert.equal(result.validationStatus, 'INVALID');
        if (type === 'fifo') { assert.equal(sawNonregular, true); assert.match(result.reason, /invalid or oversized reference file/); }
        else assert.equal(socketError, 'ENXIO');
        console.log(reference + ' ' + type + ': final open reached, ' + (type === 'fifo' ? 'FIFO fstat rejected' : 'socket open ENXIO'));
      }
    } finally { fs.promises.open = original; syncBuiltinESMExports(); }
  `;
  const python = `import os,socket,subprocess,sys\nr,w=os.pipe()\na,b=socket.socketpair()\nfor reference in ('blueprint','pack','blueprint-traversal','pack-traversal'):\n for kind,fd in ([('fifo',r)] if reference.endswith('-traversal') else [('fifo',r),('socket',a.fileno())]):\n  p=subprocess.run([sys.argv[1],'--input-type=module','-e',sys.argv[2],kind,str(fd),reference],pass_fds=(fd,),timeout=10)\n  if p.returncode: sys.exit(p.returncode)`;
  const child = spawnSync('python3', ['-c', python, process.execPath, script], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', TMPDIR: `/nonexistent/${'x'.repeat(200)}` },
  });
  assert.equal(child.status, 0, child.error?.message || child.stdout + child.stderr);
  for (const reference of ['blueprint', 'pack']) {
    assert.match(child.stdout, new RegExp(`${reference} fifo: final open reached, FIFO fstat rejected`));
    assert.match(child.stdout, new RegExp(`${reference} socket: final open reached, socket open ENXIO`));
  }
  assert.match(child.stdout, /blueprint-traversal: rejected/);
  assert.match(child.stdout, /pack-traversal: rejected/);
});

// Intercept the actual descriptor open in production, not a substitute verifier.
// The awaited callback is a deterministic barrier between open and stat/read.
async function interceptOpen(callback, run, sync = syncBuiltinESMExports) {
  const original = fs.promises.open;
  try {
    fs.promises.open = (...args) => callback(original, ...args);
    sync();
    return await run();
  } finally { fs.promises.open = original; syncBuiltinESMExports(); }
}

test('intercepted open is restored after a failure', async () => {
  const original = fs.promises.open, failure = new Error('injected interception failure');
  await assert.rejects(interceptOpen(() => {}, () => {
    assert.notEqual(fs.promises.open, original);
    throw failure;
  }), error => error === failure);
  assert.equal(fs.promises.open, original);
});

test('intercepted open is restored after setup fails', async () => {
  const original = fs.promises.open, failure = new Error('injected setup failure');
  await assert.rejects(interceptOpen(() => {}, () => assert.fail('must not run'), () => {
    assert.notEqual(fs.promises.open, original);
    throw failure;
  }), error => error === failure);
  assert.equal(fs.promises.open, original);
});

test('descriptor barriers reject replacement of artifacts, metadata, inventory and strict references', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const report = JSON.parse(await readFile(`${file}.provenance.json`, 'utf8'));
  const targets = [file, `${file}.provenance.json`, `${file}.provenance.sha256`,
    path.join(f.dir, 'schematics/tooling/historical_artifacts.v1.json'),
    path.join(f.dir, report.blueprint), path.join(f.dir, 'schematics/tooling/block_history.v1.json')];
  for (const target of targets) {
    const held = `${target}.held`;
    let triggered = false;
    try {
      const result = await interceptOpen(async (open, name, ...args) => {
        const handle = await open(name, ...args);
        if (!triggered && String(name).endsWith(`/${path.basename(target)}`)) {
          triggered = true;
          await rename(target, held);
          await copyFile(held, target); // identical bytes, different inode
        }
        return handle;
      }, () => f.schematicProvenance(file));
      assert.equal(triggered, true, target);
      assert.equal(result.validationStatus, 'INVALID', `${target}: ${result.reason}`);
    } finally {
      if (triggered) { await rm(target); await rename(held, target); }
    }
  }
  assert.equal((await f.schematicProvenance(file)).validationStatus, 'STRICT_VALIDATED');
});

test('directory replacement and non-atomic missing historical pair fail closed', async t => {
  const f = await fixture(t);
  const inventory = JSON.parse(await readFile(path.join(f.dir, 'schematics/tooling/historical_artifacts.v1.json'))).artifacts;
  const name = Object.keys(inventory).find(key => key.endsWith('.mc1.21.4.schem'));
  const file = path.join(f.dir, name), sidecar = `${file}.provenance.json`, checksum = `${file}.provenance.sha256`;
  const text = await readFile(sidecar);
  await rm(sidecar);
  let triggered = false;
  const result = await interceptOpen(async (open, target, ...args) => {
    try { return await open(target, ...args); } catch (error) {
      if (!triggered && String(target).endsWith(`/${path.basename(sidecar)}`) && error.code === 'ENOENT') {
        triggered = true;
        await writeFile(sidecar, text);
        await rm(checksum);
      }
      throw error;
    }
  }, () => f.schematicProvenance(file));
  assert.equal(triggered, true);
  assert.equal(result.validationStatus, 'INVALID');

  const strict = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const directory = path.join(f.dir, 'schematics/blueprints/pack1'), held = `${directory}.held`;
  triggered = false;
  try {
    const changed = await interceptOpen(async (open, target, ...args) => {
      const handle = await open(target, ...args);
      if (!triggered && String(target).endsWith('/02_bee_hot_air_balloon.json')) {
        triggered = true;
        await rename(directory, held);
        await cp(held, directory, { recursive: true });
      }
      return handle;
    }, () => f.schematicProvenance(strict));
    assert.equal(triggered, true);
    assert.equal(changed.validationStatus, 'INVALID');
  } finally {
    if (triggered) { await rm(directory, { recursive: true }); await rename(held, directory); }
  }
});

test('oversized metadata is rejected before any content read', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  for (const [target, size] of [[`${file}.provenance.json`, 1024 * 1024 + 1], [`${file}.provenance.sha256`, 66]]) {
    const original = await readFile(target);
    await truncate(target, size);
    let opened = false, reads = 0;
    try {
      const result = await interceptOpen(async (open, name, ...args) => {
        const handle = await open(name, ...args);
        if (String(name).endsWith(`/${path.basename(target)}`)) {
          opened = true;
          const read = handle.read.bind(handle);
          handle.read = (...params) => { reads++; return read(...params); };
        }
        return handle;
      }, () => f.schematicProvenance(file));
      assert.equal(opened, true);
      assert.equal(reads, 0);
      assert.equal(result.validationStatus, 'INVALID');
    } finally { await writeFile(target, original); }
  }
});

test('in-place writes and a symlink swapped before open fail closed', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const original = await readFile(file);
  let triggered = false;
  const changed = await interceptOpen(async (open, name, ...args) => {
    const handle = await open(name, ...args);
    if (!triggered && String(name).endsWith(`/${path.basename(file)}`)) {
      triggered = true;
      const read = handle.read.bind(handle);
      handle.read = async (...params) => {
        const result = await read(...params);
        await writeFile(file, Buffer.concat([original, Buffer.from([0])]));
        return result;
      };
    }
    return handle;
  }, () => f.schematicProvenance(file));
  assert.equal(triggered, true);
  assert.equal(changed.validationStatus, 'INVALID');
  await writeFile(file, original);

  const held = `${file}.held`;
  triggered = false;
  try {
    const replaced = await interceptOpen(async (open, name, ...args) => {
      if (!triggered && String(name).endsWith(`/${path.basename(file)}`)) {
        triggered = true;
        await rename(file, held);
        await symlink(held, file);
      }
      return open(name, ...args);
    }, () => f.schematicProvenance(file));
    assert.equal(triggered, true);
    assert.equal(replaced.validationStatus, 'INVALID');
  } finally {
    if (triggered) { await rm(file); await rename(held, file); }
  }
});

test('strict referenced JSON rejects malformed UTF-8 and decoded duplicate keys', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const original = JSON.parse(await readFile(`${file}.provenance.json`, 'utf8'));
  const ref = path.join(path.dirname(file), 'test-report.json');
  for (const data of [Buffer.from('{"schemaVersion":2,"schema\\u0056ersion":2}'), Buffer.from([0xff]), Buffer.from('{')]) {
    await writeFile(ref, data);
    await pair(file, JSON.stringify({ ...original, packReport: path.basename(ref), packReportSha256: sha(data) }));
    assert.equal((await f.schematicProvenance(file)).validationStatus, 'INVALID');
  }
  const blueprint = path.join(f.dir, 'schematics', 'test-blueprint.json');
  for (const data of [Buffer.from('{"x":1,"\\u0078":2}'), Buffer.from([0xff]), Buffer.from('{')]) {
    await writeFile(blueprint, data);
    await pair(file, JSON.stringify({ ...original, blueprint: path.relative(f.dir, blueprint), blueprintSha256: sha(data) }));
    assert.equal((await f.schematicProvenance(file)).validationStatus, 'INVALID');
  }
});

test('four strict snapshots and real selector regressions preserve verified bytes', async t => {
  const f = await fixture(t);
  const pack = path.join(f.dir, 'schematics/schems/pack1');
  for (const version of ['1.21.4', '26.1']) {
    const base = `02_bee_hot_air_balloon.mc${version}.schem`;
    const source = path.join(pack, base);
    const alias = path.join(f.dir, 'schematics', `strict_alias.mc${version}.schem`);
    await copyFile(source, alias);
    const report = JSON.parse(await readFile(`${source}.provenance.json`, 'utf8'));
    await pair(alias, JSON.stringify({ ...report, artifact: path.basename(alias) }));
    for (const file of [source, alias]) {
      const result = await f.schematicProvenanceSnapshot(file);
      assert.equal(result.provenance.validationStatus, 'STRICT_VALIDATED', result.provenance.reason);
      assert.equal(result.source.equals(await readFile(file)), true);
      const selector = file === source ? `pack1:${base}` : path.basename(alias);
      const selected = await f.resolveSchematicPath(selector, f.SCHEMATICS_DIR,
        { version, requireStrictSchematicValidation: true, returnSnapshot: true });
      assert.equal(selected.path, file);
      assert.equal(selected.source.equals(result.source), true);
    }
  }
});

test('FIFO targets and selector replacement barriers never block', async t => {
  const f = await fixture(t);
  const file = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const module = pathToFileURL(path.join(f.dir, 'src/utils/schematic/provenance.js')).href;
  for (const target of [file, `${file}.provenance.json`, `${file}.provenance.sha256`,
    path.join(f.dir, 'schematics/tooling/historical_artifacts.v1.json')]) {
    const held = `${target}.held`;
    await rename(target, held);
    try {
      const fifo = spawnSync('mkfifo', [target], { encoding: 'utf8' });
      assert.equal(fifo.status, 0, fifo.stderr);
      const child = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import {schematicProvenance} from ${JSON.stringify(module)}; console.log(JSON.stringify(await schematicProvenance(process.argv[1])));`, file],
      { timeout: 5000, encoding: 'utf8' });
      assert.equal(child.status, 0, child.error?.message || child.stderr);
      assert.equal(JSON.parse(child.stdout).validationStatus, 'INVALID');
    } finally { await rm(target); await rename(held, target); }
  }
  const pathsModule = pathToFileURL(path.join(f.dir, 'src/utils/schematic/paths.js')).href;
  const index = path.join(path.dirname(file), 'index.json'), heldIndex = `${index}.held`;
  await rename(index, heldIndex);
  try {
    const fifo = spawnSync('mkfifo', [index], { encoding: 'utf8' });
    assert.equal(fifo.status, 0, fifo.stderr);
    const script = `import {resolveSchematicPath} from ${JSON.stringify(pathsModule)};
      try { await resolveSchematicPath('pack1:1:1', process.argv[1], {version:'1.21.4'}); process.exitCode = 1; }
      catch { console.log('rejected'); }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.SCHEMATICS_DIR],
      { timeout: 5000, encoding: 'utf8' });
    assert.equal(child.status, 0, child.error?.message || child.stderr);
    assert.match(child.stdout, /rejected/);
  } finally { await rm(index); await rename(heldIndex, index); }
  const program = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawnSync } from 'node:child_process';
    const file = process.argv[1], root = process.argv[2];
    const originalOpen = fs.promises.open, originalRead = fs.promises.readFile;
    let triggered = false;
    async function replace() {
      if (triggered) return;
      triggered = true;
      await fs.promises.rename(file, file + '.held');
      if (spawnSync('mkfifo', [file]).status !== 0) throw Error('mkfifo failed');
    }
    try {
    fs.promises.open = async (name, ...args) => {
      if (String(name).endsWith('/' + file.split('/').at(-1))) await replace();
      return originalOpen(name, ...args);
    };
    fs.promises.readFile = async (name, ...args) => {
      if (String(name) === file) await replace();
      return originalRead(name, ...args);
    };
    syncBuiltinESMExports();
    const { resolveSchematicPath } = await import(${JSON.stringify(pathsModule)});
    let rejected = false;
    try { await resolveSchematicPath('pack1:02_bee_hot_air_balloon.mc1.21.4.schem', root,
      { version: '1.21.4', requireStrictSchematicValidation: true, returnSnapshot: true }); }
    catch { rejected = true; }
    console.log(JSON.stringify({ triggered, rejected }));
    } finally { fs.promises.open = originalOpen; fs.promises.readFile = originalRead; syncBuiltinESMExports(); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, file, f.SCHEMATICS_DIR],
    { timeout: 5000, encoding: 'utf8' });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { triggered: true, rejected: true });
});

test('generated registry FIFOs fail promptly through historical, strict and transitive conversion provenance', async t => {
  const f = await fixture(t);
  const generated = path.join(f.dir, 'schematics/tooling/block_history/generated');
  const strict = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const historical = path.join(f.dir, 'schematics/schems/pack1/01_wardrobe_nether_portal.mc1.21.4.schem');
  const module = pathToFileURL(path.join(f.dir, 'src/utils/schematic/provenance.js')).href;
  for (const [file, expected] of [[strict, 'STRICT_VALIDATED'], [historical, 'HISTORICAL_UNKNOWN']]) {
    const result = await f.schematicProvenance(file);
    assert.equal(result.validationStatus, expected, result.reason);
  }
  // 1.16 is neither the strict artifact's source nor target: it is loaded by
  // convertBlueprint -> validateHistory while checking an introduction boundary.
  const cases = [
    ['index.json', [strict, historical]],
    ['releases/1.21.4.json', [strict, historical]],
    ['releases/1.21.3.json', [strict, historical]],
    ['registries/1.21.4.json.gz', [strict, historical]],
    ['deltas/1.21.4.json.gz', [strict, historical]],
    ['releases/1.16.json', [strict]],
    ['registries/1.16.json.gz', [strict]],
  ];
  for (const [relative, files] of cases) {
    const target = path.join(generated, relative), held = `${target}.held`;
    await rename(target, held);
    try {
      const fifo = spawnSync('mkfifo', [target], { encoding: 'utf8' });
      assert.equal(fifo.status, 0, fifo.stderr);
      for (const file of files) {
        const script = `import {schematicProvenance} from ${JSON.stringify(module)};
          const result = await schematicProvenance(process.argv[1]); console.log(JSON.stringify(result));`;
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, file], { timeout: 8000, encoding: 'utf8' });
        assert.equal(child.status, 0, `${relative}: ${child.error?.message || child.stderr}`);
        assert.equal(JSON.parse(child.stdout).validationStatus, 'INVALID', relative);
      }
    } finally { await rm(target); await rename(held, target); }
  }
});

test('generated registry descriptor and directory replacement races fail closed', async t => {
  const f = await fixture(t);
  const generated = path.join(f.dir, 'schematics/tooling/block_history/generated');
  const strict = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const targets = ['index.json', 'releases/1.21.4.json', 'releases/1.21.3.json',
    'registries/1.21.4.json.gz', 'deltas/1.21.4.json.gz', 'releases/1.16.json'];
  const originalOpen = fs.openSync;
  try {
    for (const relative of targets) {
      const target = path.join(generated, relative), held = `${target}.held`;
      let triggered = false;
      try {
      fs.openSync = (name, ...args) => {
        const fd = originalOpen(name, ...args);
        if (!triggered && String(name).endsWith(`/${path.basename(target)}`) &&
            fs.realpathSync(path.dirname(name)) === path.dirname(target)) {
          triggered = true; fs.renameSync(target, held); fs.copyFileSync(held, target);
        }
        return fd;
      };
      syncBuiltinESMExports();
        const result = await f.schematicProvenance(strict);
        assert.equal(triggered, true, relative);
        assert.equal(result.validationStatus, 'INVALID', `${relative}: ${result.reason}`);
      } finally {
        fs.openSync = originalOpen; syncBuiltinESMExports();
        if (triggered) { fs.rmSync(target); fs.renameSync(held, target); }
      }
    }
    const directory = path.join(generated, 'registries'), held = `${directory}.held`;
    let triggered = false;
    try {
    fs.openSync = (name, ...args) => {
      const fd = originalOpen(name, ...args);
      if (!triggered && String(name).endsWith('/1.21.4.json.gz')) {
        triggered = true; fs.renameSync(directory, held); fs.cpSync(held, directory, { recursive: true });
      }
      return fd;
    };
    syncBuiltinESMExports();
      const result = await f.schematicProvenance(strict);
      assert.equal(triggered, true);
      assert.equal(result.validationStatus, 'INVALID');
    } finally {
      fs.openSync = originalOpen; syncBuiltinESMExports();
      if (triggered) { fs.rmSync(directory, { recursive: true }); fs.renameSync(held, directory); }
    }
  } finally { fs.openSync = originalOpen; syncBuiltinESMExports(); }
  assert.equal((await f.schematicProvenance(strict)).validationStatus, 'STRICT_VALIDATED');
});

test('generated registry pre-open FIFO swaps and in-place writes fail closed', async t => {
  const f = await fixture(t);
  const generated = path.join(f.dir, 'schematics/tooling/block_history/generated');
  const strict = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const module = pathToFileURL(path.join(f.dir, 'src/utils/schematic/provenance.js')).href;
  for (const relative of ['index.json', 'releases/1.16.json']) {
    const target = path.join(generated, relative);
    const script = `
      import fs from 'node:fs';
      import path from 'node:path';
      import {syncBuiltinESMExports} from 'node:module';
      import {spawnSync} from 'node:child_process';
      const target = process.argv[2], original = fs.openSync;
      let triggered = false;
      try {
      fs.openSync = (name, ...args) => {
        if (!triggered && String(name).endsWith('/' + path.basename(target)) &&
            fs.realpathSync(path.dirname(name)) === path.dirname(target)) {
          triggered = true; fs.renameSync(target, target + '.held');
          if (spawnSync('mkfifo', [target]).status !== 0) throw Error('mkfifo failed');
        }
        return original(name, ...args);
      };
      syncBuiltinESMExports();
      const {schematicProvenance} = await import(${JSON.stringify(module)});
      const result = await schematicProvenance(process.argv[1]);
      console.log(JSON.stringify({triggered, status: result.validationStatus}));
      } finally { fs.openSync = original; syncBuiltinESMExports(); }`;
    try {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, strict, target], { timeout: 8000, encoding: 'utf8' });
      assert.equal(child.status, 0, child.error?.message || child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), { triggered: true, status: 'INVALID' }, relative);
    } finally {
      if (fs.existsSync(`${target}.held`)) { await rm(target); await rename(`${target}.held`, target); }
    }
  }
  const target = path.join(generated, 'registries/1.21.4.json.gz'), originalBytes = await readFile(target);
  const open = fs.openSync, read = fs.readSync;
  let fd, triggered = false;
  try {
    fs.openSync = (name, ...args) => {
      const result = open(name, ...args);
      if (String(name).endsWith(`/${path.basename(target)}`) && fs.realpathSync(path.dirname(name)) === path.dirname(target)) fd = result;
      return result;
    };
    fs.readSync = (handle, ...args) => {
      const count = read(handle, ...args);
      if (handle === fd && !triggered) { triggered = true; fs.appendFileSync(target, Buffer.from([0])); }
      return count;
    };
    syncBuiltinESMExports();
    const result = await f.schematicProvenance(strict);
    assert.equal(triggered, true);
    assert.equal(result.validationStatus, 'INVALID');
  } finally {
    fs.openSync = open; fs.readSync = read; syncBuiltinESMExports();
    await writeFile(target, originalBytes);
  }
  const heldFile = `${target}.held`;
  await rename(target, heldFile); await symlink(heldFile, target);
  try { assert.equal((await f.schematicProvenance(strict)).validationStatus, 'INVALID'); }
  finally { await rm(target); await rename(heldFile, target); }
  const releases = path.join(generated, 'releases'), held = `${releases}.held`;
  await rename(releases, held); await symlink(held, releases, 'dir');
  try { assert.equal((await f.schematicProvenance(strict)).validationStatus, 'INVALID'); }
  finally { await rm(releases); await rename(held, releases); }
  assert.equal((await f.schematicProvenance(strict)).validationStatus, 'STRICT_VALIDATED');
});

test('generated registry size and decompression limits apply before unbounded reads', async t => {
  const f = await fixture(t);
  const generated = path.join(f.dir, 'schematics/tooling/block_history/generated');
  const strict = path.join(f.dir, 'schematics/schems/pack1/02_bee_hot_air_balloon.mc1.21.4.schem');
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  for (const [relative, size] of [['index.json', 1024 * 1024 + 1], ['releases/1.21.4.json', 1024 * 1024 + 1],
    ['registries/1.21.4.json.gz', 8 * 1024 * 1024 + 1]]) {
    const target = path.join(generated, relative), bytes = await readFile(target);
    await truncate(target, size);
    let targetFd, reads = 0;
    try {
      fs.openSync = (name, ...args) => {
        const fd = originalOpen(name, ...args);
        if (String(name).endsWith(`/${path.basename(target)}`) &&
            fs.realpathSync(path.dirname(name)) === path.dirname(target)) targetFd = fd;
        return fd;
      };
      fs.readSync = (fd, ...args) => { if (fd === targetFd) reads++; return originalRead(fd, ...args); };
      syncBuiltinESMExports();
      const result = await f.schematicProvenance(strict);
      assert.notEqual(targetFd, undefined, relative);
      assert.equal(reads, 0, relative);
      assert.equal(result.validationStatus, 'INVALID', relative);
    } finally {
      fs.openSync = originalOpen; fs.readSync = originalRead; syncBuiltinESMExports();
      await writeFile(target, bytes);
    }
  }
  // Re-pin a private fixture to ensure the gzip output bound, rather than a
  // digest mismatch, rejects a small authenticated compression bomb.
  const indexPath = path.join(generated, 'index.json');
  const index = JSON.parse(await readFile(indexPath));
  const entry = index.releases.find(e => e.release === '1.21.4');
  const configPath = path.join(generated, entry.config), config = JSON.parse(await readFile(configPath));
  const bomb = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1));
  await writeFile(path.join(generated, config.registry.path), bomb);
  config.registry.sha256 = sha(bomb);
  const configBytes = Buffer.from(JSON.stringify(config));
  await writeFile(configPath, configBytes); entry.sha256 = sha(configBytes);
  const indexBytes = Buffer.from(JSON.stringify(index)); await writeFile(indexPath, indexBytes);
  const { loadRelease } = await import(pathToFileURL(path.join(f.dir, 'schematics/tooling/history_registry.mjs')).href);
  assert.throws(() => loadRelease('1.21.4', generated, sha(indexBytes)), /larger than|buffer|length/i);
});
