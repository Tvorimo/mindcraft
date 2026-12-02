import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { snapshotGitEnv, validationSnapshotTree } from './validation_snapshot.js';

test('validation inventory requires the exact disposable snapshot index', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'schematic-snapshot-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => validationSnapshotTree(root, ''), /clean disposable validation snapshot/);
  assert.throws(() => validationSnapshotTree(root, '0'.repeat(40)), /clean disposable validation snapshot/);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, env: snapshotGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error);
    return result.stdout.trim();
  };
  git('init', '-q');
  writeFileSync(path.join(root, 'file.txt'), 'fixture\n');
  git('add', '--', 'file.txt');
  const tree = git('write-tree');
  assert.equal(validationSnapshotTree(root, tree), tree);
  assert.throws(() => validationSnapshotTree(root, '0'.repeat(tree.length)), /index differs/);
  writeFileSync(path.join(root, 'file.txt'), 'changed\n');
  git('add', '--', 'file.txt');
  assert.throws(() => validationSnapshotTree(root, tree), /index differs/);
});

test('Git environment overrides cannot redirect snapshot validation or inventory', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'schematic-snapshot-redirect-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'snapshot');
  const other = path.join(base, 'other');
  mkdirSync(root);
  mkdirSync(other);
  const git = (cwd, args, options = {}) => {
    const result = spawnSync('git', args, { cwd, env: snapshotGitEnv(), encoding: 'utf8', ...options });
    assert.equal(result.status, 0, result.stderr || result.error);
    return result.stdout.trim();
  };
  for (const [dir, name, ignored] of [[root, 'snapshot.txt', 'snapshot-ignored'], [other, 'other.txt', 'other-ignored']]) {
    git(dir, ['init', '-q']);
    writeFileSync(path.join(dir, name), name);
    writeFileSync(path.join(dir, '.gitignore'), `${ignored}\n`);
    git(dir, ['add', '--', name, '.gitignore']);
  }
  const tree = git(root, ['write-tree']);
  const otherTree = git(other, ['write-tree']);
  assert.notEqual(tree, otherTree);
  const otherObject = path.join(other, '.git', 'objects', otherTree.slice(0, 2), otherTree.slice(2));
  rmSync(otherObject);
  const files = dir => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => entry.isDirectory() ? files(path.join(dir, entry.name)) :
      [[path.relative(other, path.join(dir, entry.name)), readFileSync(path.join(dir, entry.name)).toString('hex')]]);
  const before = files(other);
  const trace = path.join(other, 'trace');
  const poisoned = {
    GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: root,
    GIT_INDEX_FILE: path.join(other, '.git', 'index'),
    GIT_OBJECT_DIRECTORY: path.join(other, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(other, '.git', 'objects'),
    GIT_COMMON_DIR: path.join(other, '.git'), GIT_CEILING_DIRECTORIES: root,
    GIT_DISCOVERY_ACROSS_FILESYSTEM: '1', GIT_CONFIG: path.join(other, '.git', 'config'),
    GIT_CONFIG_SYSTEM: path.join(other, '.git', 'config'), GIT_CONFIG_GLOBAL: path.join(other, '.git', 'config'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'true',
    GIT_CONFIG_PARAMETERS: "'core.bare=true'", GIT_NAMESPACE: 'other', GIT_TRACE: trace,
    GIT_TRACE2: trace, GIT_EXEC_PATH: other, GIT_TEMPLATE_DIR: other,
  };
  const previous = Object.fromEntries(Object.keys(poisoned).map(key => [key, process.env[key]]));
  try {
    // Test each override independently as well as all at once, so one invalid
    // override cannot mask a successful redirection through another.
    for (const overrides of [...Object.entries(poisoned).map(([key, value]) => ({ [key]: value })), poisoned]) {
      for (const key of Object.keys(poisoned)) delete process.env[key];
      Object.assign(process.env, overrides);
      const env = snapshotGitEnv();
      for (const key of Object.keys(poisoned)) {
        if (key === 'GIT_CONFIG_GLOBAL') assert.equal(env[key], os.devNull);
        else assert.equal(env[key], undefined, key);
      }
      assert.equal(validationSnapshotTree(root, tree), tree);
      assert.throws(() => validationSnapshotTree(root, otherTree), /index differs/);
      assert.deepEqual(git(root, ['ls-tree', '-r', '--name-only', tree]).split('\n'), ['.gitignore', 'snapshot.txt']);
      assert.equal(git(root, ['check-ignore', '--no-index', '--stdin'], { input: 'snapshot-ignored\nother-ignored\n' }), 'snapshot-ignored');
      assert.equal(existsSync(otherObject), false);
      assert.equal(existsSync(trace), false);
      assert.deepEqual(files(other), before);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
