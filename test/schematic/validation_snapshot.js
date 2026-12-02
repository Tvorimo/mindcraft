import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

// Git must not inherit repository, object store, discovery, tracing, or config
// overrides. Keep only execution/temp settings and disable user/system config.
export function snapshotGitEnv() {
  const env = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

// The caller must use a disposable snapshot, not a developer checkout. Its
// index supplies the tracked inventory without consulting source-repository refs.
export function validationSnapshotTree(root, expected = process.env.SCHEMATIC_VALIDATION_TREE) {
  const guidance = 'Use a clean disposable validation snapshot; see schematics/README.md.';
  assert(typeof expected === 'string' && /^[0-9a-f]{40,64}$/.test(expected), guidance);
  let gitDirectory;
  try { gitDirectory = lstatSync(path.join(root, '.git')); } catch { /* reported below */ }
  assert(gitDirectory?.isDirectory(), guidance);
  const run = args => {
    const result = spawnSync('git', args, { cwd: root, env: snapshotGitEnv(), encoding: 'utf8' });
    assert.equal(result.status, 0, `${guidance}\n${result.stderr || result.error || ''}`);
    return result.stdout.trim();
  };
  assert.equal(path.resolve(run(['rev-parse', '--show-toplevel'])), path.resolve(root), guidance);
  const tree = run(['write-tree']);
  assert.equal(tree, expected, `Snapshot index differs from SCHEMATIC_VALIDATION_TREE. ${guidance}`);
  return tree;
}
