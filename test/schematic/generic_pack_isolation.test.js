import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { syntheticLock } from './audit_source_fixture.js';
import { snapshotGitEnv, validationSnapshotTree } from './validation_snapshot.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const absent = ['.git', 'schematic-archive/pack1_originals', 'schematics/blueprints/pack1',
  'schematics/schems/pack1', 'schematics/tooling/pack1', 'schematics/tooling/validation/pack1', 'test/schematic/pack1'];

// Support files are explicit; test files are discovered rather than enumerated.
const support = ['audit_source_fixture.js', 'audit_source_manifest.json', 'commands-loader.js',
  'provenance_fixture.js', 'start_notice_fixture.js', 'synthetic_sponge.js', 'validation_snapshot.js',
  'chat_provenance_offline_fixture.js', 'destructive_ingress_fixture.js',
  'offline_socket_fixture.js', 'offline_socket_loader.js', 'routing_fixture.js',
  'settings_preservation_loader.js', 'signed_chat_test_fixture.js', 'socket_trust_offline_fixture.js',
  'native_offline_ingress_fixture.js', 'native_offline_ingress_loader.js'];

function ignoredPaths(names) {
  // The isolated child contains only files the parent already filtered.
  if (!names.length || process.env.SCHEMATIC_GENERIC_ISOLATION === '1') return new Set();
  validationSnapshotTree(root);
  const result = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: root, env: snapshotGitEnv(), input: `${names.join('\0')}\0`, encoding: 'utf8',
  });
  assert([0, 1].includes(result.status), result.stderr || result.error);
  return new Set(result.stdout.split('\0').filter(Boolean));
}

// Open each component relative to an already-open directory; a replaced path
// or final symlink cannot redirect reads. The isolation test requires Linux's
// descriptor paths, just as the screenshot converter requires Linux APIs.
function openSource(name, directory = false, sourceRoot = root) {
  const parts = name.split('/');
  assert(parts.every(part => part && part !== '.' && part !== '..'));
  let fd = openSync(sourceRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const [index, part] of parts.entries()) {
      const dir = directory || index < parts.length - 1;
      const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_NOFOLLOW |
        (dir ? constants.O_DIRECTORY : constants.O_NONBLOCK));
      closeSync(fd);
      fd = next;
    }
    const stat = fstatSync(fd);
    assert(directory ? stat.isDirectory() : stat.isFile(), `unsafe source: ${name}`);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function sourceEntries(name) {
  const fd = openSource(name, true);
  try { return readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true }); }
  finally { closeSync(fd); }
}

function copySource(name, target) {
  const fd = openSource(name);
  try {
    const stat = fstatSync(fd);
    writeFileSync(target, readFileSync(fd), { mode: stat.mode & 0o777 });
  } finally { closeSync(fd); }
}

const excludedPart = part => part.startsWith('.') || part === 'pack1' || part === 'pack1_originals' ||
  /^(?:ci|skins?|auth|diagnostics?|credentials?|secrets?|keys\.json)(?:\.|$)/i.test(part);

function discoverSchematicFiles(readDir = sourceEntries, ignore = ignoredPaths) {
  const files = [];
  function visit(dir) {
    const entries = readDir(dir).filter(entry => !excludedPart(entry.name));
    const paths = entries.map(entry => `${dir}/${entry.name}${entry.isDirectory() ? '/' : ''}`);
    const ignored = ignore(paths);
    for (const [index, entry] of entries.entries()) {
      if (ignored.has(paths[index])) continue;
      const name = `${dir}/${entry.name}`;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && (entry.name.endsWith('.test.js') ||
          (dir === 'test/schematic' && support.includes(entry.name)))) files.push(name);
    }
  }
  visit('test/schematic');
  return files.sort();
}

function assertChildPassed(child) {
  assert.equal(child.status, 0, `${child.error || ''}\n${child.stderr}\n${child.stdout}`);
  assert.match(child.stdout, /^ok \d+ - conversion handles hostile names, extensions and no-clobber repeats\s*$/m);
  assert.match(child.stdout, /^# fail 0$/m);
  assert.match(child.stdout, /^# skipped 0$/m);
  assert.match(child.stdout, /^# todo 0$/m);
  assert.match(child.stdout, /^# pass [1-9]\d*$/m);
  const count = /^# tests (\d+)$/m.exec(child.stdout);
  assert(count && Number(count[1]) > 0, 'missing or empty child test summary');
  return count[1];
}

test('generic schematic discovery includes nested tests and excludes hidden, ignored and symlink entries', () => {
  const entry = (name, kind = 'file') => ({ name, isFile: () => kind === 'file', isDirectory: () => kind === 'dir' });
  const tree = {
    'test/schematic': [entry('new.test.js'), entry('screenshot_convert.test.js'), entry('.hidden.test.js'),
      entry('ignored.test.js'), entry('linked.test.js', 'link'), entry('pack1', 'dir'), entry('ignored', 'dir'),
      entry('nested', 'dir'), entry('secret.json'), entry('audit_source_manifest.json'), entry('synthetic_sponge.js')],
    'test/schematic/nested': [entry('more.test.js'), entry('linked', 'link')],
  };
  const found = discoverSchematicFiles(dir => { assert(tree[dir], `unexpected traversal: ${dir}`); return tree[dir]; },
    () => new Set(['test/schematic/ignored.test.js', 'test/schematic/ignored/']));
  assert.deepEqual(found, ['test/schematic/audit_source_manifest.json', 'test/schematic/nested/more.test.js',
    'test/schematic/new.test.js', 'test/schematic/screenshot_convert.test.js', 'test/schematic/synthetic_sponge.js']);
  if (process.env.SCHEMATIC_GENERIC_ISOLATION !== '1') {
    assert(ignoredPaths(['test/schematic/__pycache__/fixture.test.js']).has('test/schematic/__pycache__/fixture.test.js'));
  }
  const selected = discoverSchematicFiles();
  assert(selected.includes('test/schematic/screenshot_convert.test.js'), 'restored screenshot test must be discovered');
  for (const name of support) assert(selected.includes(`test/schematic/${name}`), `missing test support: ${name}`);
});

test('child result rejects skipped, todo, missing and failed screenshot tests', () => {
  const passed = 'ok 1 - conversion handles hostile names, extensions and no-clobber repeats\n' +
    '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n';
  const result = stdout => ({ status: 0, stdout, stderr: '' });
  assert.equal(assertChildPassed(result(passed)), '1');
  for (const stdout of [passed.replace('# todo 0', '# todo 1'), passed.replace('# skipped 0', '# skipped 1'),
    passed.replace('ok 1 -', 'not ok 1 -'), passed.replace('# pass 1', '# pass 0'),
    passed.replace('ok 1 -', '# Subtest:')]) assert.throws(() => assertChildPassed(result(stdout)));
  assert.throws(() => assertChildPassed({ ...result(passed), status: null, error: new Error('timeout') }));
});

test('source descriptors reject symlinks and pin files across replacement', t => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'schematic-safe-copy-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(path.join(fixture, 'source'));
  writeFileSync(path.join(fixture, 'source/file'), 'safe');
  writeFileSync(path.join(fixture, 'secret'), 'secret');
  const fd = openSource('source/file', false, fixture);
  try {
    renameSync(path.join(fixture, 'source/file'), path.join(fixture, 'source/old'));
    symlinkSync(path.join(fixture, 'secret'), path.join(fixture, 'source/file'));
    assert.equal(readFileSync(fd, 'utf8'), 'safe');
    assert.throws(() => openSource('source/file', false, fixture));
    renameSync(path.join(fixture, 'source'), path.join(fixture, 'moved'));
    symlinkSync(path.join(fixture, 'moved'), path.join(fixture, 'source'));
    assert.throws(() => openSource('source/old', false, fixture));
  } finally { closeSync(fd); }
});

test('discovered screenshot test executes in an isolated child', { timeout: 30000 }, t => {
  const candidates = discoverSchematicFiles();
  const screenshot = 'test/schematic/screenshot_convert.test.js';
  assert(candidates.includes(screenshot), 'restored screenshot test must be discovered');
  const copy = mkdtempSync(path.join(os.tmpdir(), 'screenshot-child-isolation-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const name of [screenshot, 'package.json', 'schematics/screenshots/convert.sh', 'schematics/screenshots/convert.py']) {
    assert(!ignoredPaths([name]).has(name), `ignored source file: ${name}`);
    const target = path.join(copy, name);
    mkdirSync(path.dirname(target), { recursive: true });
    copySource(name, target);
  }
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', screenshot], {
    cwd: copy, env, encoding: 'utf8', timeout: 25000, maxBuffer: 20 * 1024 * 1024,
  });
  assertChildPassed(child);
});

test('all generic schematic tests run in a source copy without real pack1 or Git', { timeout: 600000 }, async t => {
  if (process.env.SCHEMATIC_GENERIC_ISOLATION === '1') {
    for (const name of absent) assert.equal(existsSync(path.join(root, name)), false, name);
    assert(existsSync(path.join(root, 'test/schematic/screenshot_convert.test.js')), 'screenshot test missing from child');
    for (const pack of ['pack2', 'pack3']) assert(existsSync(path.join(root, 'schematics/schems', pack, 'fixture.mc1.21.4.schem')));
    return; // This is the child invocation of this same test, not an omitted test.
  }
  const { syntheticSponge } = await import('./synthetic_sponge.js');
  const copy = mkdtempSync(path.join(os.tmpdir(), 'schematic-generic-isolation-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  // Inspect only the disposable snapshot's indexed source paths and the explicit generic test directory.
  // Never traverse the checkout or read ignored, hidden, secret or symlink data.
  const tree = validationSnapshotTree(root);
  const inventory = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', tree], { cwd: root, env: snapshotGitEnv(), encoding: 'utf8' });
  assert.equal(inventory.status, 0, inventory.stderr || inventory.error);
  const restoredSupport = ['main.js', 'profiles/defaults/_default.json', 'scripts/verify_patch.js'];
  const testCandidates = discoverSchematicFiles();
  const candidates = [...new Set([...inventory.stdout.split('\0').filter(Boolean), ...restoredSupport, ...testCandidates])]
    .filter(name => {
      const allowed = ['README.md', 'package.json', 'settings.js', 'test/run_schematic_tests.mjs',
        'main.js', 'profiles/defaults/_default.json', 'scripts/verify_patch.js'].includes(name) ||
        /^(?:src\/|schematics\/|patches\/)/.test(name) || testCandidates.includes(name);
      const parts = name.split('/');
      return allowed && name !== 'src/utils/keys.js' && name !== 'schematics/tooling/compiler-image/Dockerfile' && !/\.log$/i.test(name) &&
        !/(?:^|\/)(?:ci|skins?|auth|diagnostics?|credentials?|secrets?|keys\.json)(?:\/|\.|$)/i.test(name) &&
        !parts.some(excludedPart);
    });
  const ignored = ignoredPaths(candidates);
  const selectedTests = testCandidates.filter(name => !ignored.has(name));
  assert(selectedTests.includes('test/schematic/screenshot_convert.test.js'), 'restored screenshot test must be copied');
  for (const name of support) assert(selectedTests.includes(`test/schematic/${name}`), `missing test support: ${name}`);
  for (const name of candidates) {
    if (ignored.has(name)) continue;
    const target = path.join(copy, name);
    mkdirSync(path.dirname(target), { recursive: true });
    copySource(name, target);
  }
  writeFileSync(path.join(copy, 'package-lock.json'), syntheticLock);
  symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  for (const pack of ['pack2', 'pack3']) {
    const blueprints = path.join(copy, 'schematics/blueprints', pack);
    const schems = path.join(copy, 'schematics/schems', pack);
    mkdirSync(blueprints, { recursive: true }); mkdirSync(schems, { recursive: true });
    writeFileSync(path.join(blueprints, 'fixture.json'), JSON.stringify({ minecraft_version:'1.21.4', data_version:4189,
      width_x:1, height_y:1, length_z:1, legend:{s:'minecraft:stone'}, layers:[['s']] }));
    writeFileSync(path.join(schems, 'index.json'), JSON.stringify({ schemaVersion:2, groups:{7:{1:'fixture.schem'}} }));
    const file = path.join(schems, 'fixture.mc1.21.4.schem'), bytes = syntheticSponge();
    writeFileSync(file, bytes);
    const digest = data => createHash('sha256').update(data).digest('hex');
    const blueprint = `schematics/blueprints/${pack}/fixture.json`;
    const report = JSON.stringify({ schemaVersion: 1, artifact: path.basename(file), sha256: digest(bytes),
      validation: 'NONVALIDATED', blueprint, blueprintSha256: digest(readFileSync(path.join(copy, blueprint))),
      convertTo: null, targetVersion: null, packReport: null, packReportSha256: null });
    writeFileSync(`${file}.provenance.json`, report);
    writeFileSync(`${file}.provenance.sha256`, `${digest(report)}\n`);
  }
  for (const name of absent) assert.equal(existsSync(path.join(copy, name)), false, name);
  const files = selectedTests.filter(name => name.endsWith('.test.js')).map(name => path.join(copy, name));
  assert(files.length > 0 && files.includes(path.join(copy, 'test/schematic/generic_pack_isolation.test.js')));
  assert(files.includes(path.join(copy, 'test/schematic/screenshot_convert.test.js')), 'screenshot test must run in child');
  for (const file of files) assert(existsSync(file), `test not copied: ${file}`);
  // Stub model credential imports in the isolated process without copying or
  // reading the checkout's credential/authentication implementation or data.
  const loader = path.join(copy, 'test', 'fixture-model-loader.mjs');
  writeFileSync(loader, `export function resolve(specifier, context, next) {
    if (specifier === '../utils/keys.js' && context.parentURL?.includes('/src/models/'))
      return { url: 'data:text/javascript,export const hasKey=()=>false;export const getKey=()=>{throw new Error(%22credentials unavailable in fixture%22)}', shortCircuit: true };
    return next(specifier, context);
  }
`);
  const registration = `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(loader).href)});`;
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE:'1', SCHEMATIC_GENERIC_ISOLATION:'1',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=data:text/javascript,${encodeURIComponent(registration)}`.trim() };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', ...files], {
    cwd: copy, env, encoding:'utf8', timeout:590000, maxBuffer:20 * 1024 * 1024,
  });
  const count = assertChildPassed(child);
  t.diagnostic(`${files.length} generic files executed ${count} tests without pack1 or Git`);
});
