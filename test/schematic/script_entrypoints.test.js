import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scripts = join(root, 'scripts');
// The other script inventory, diagnostic, CI and Docker helpers are PR3/PR4-owned.
const owned = ['start_bots.sh', 'update_project.sh', 'verify_patch.js'];

test('PR1 script entry points have conventional names, interpreters and permissions', () => {
    for (const name of owned) {
        assert.match(name, /^[a-z]+_[a-z]+\.(sh|js)$/);
        const file = join(scripts, name);
        assert.equal(statSync(file).mode & 0o111, 0o111, `${name} must be executable`);
        const shebang = name.endsWith('.sh') ? '#!/bin/sh\n' : '#!/usr/bin/env node\n';
        assert.ok(readFileSync(file, 'utf8').startsWith(shebang));
    }
});

test('PR1 shell entry points provide safe help and start targets the Mindcraft service', t => {
    const temp = mkdtempSync(join(tmpdir(), 'mindcraft-script-test-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const log = join(temp, 'docker.log');
    writeFileSync(join(temp, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_TEST_LOG"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${temp}:${process.env.PATH}`, DOCKER_TEST_LOG: log };
    const run = (name, args = []) => spawnSync(join(scripts, name), args, { cwd: root, env, encoding: 'utf8' });
    for (const name of ['start_bots.sh', 'update_project.sh']) {
        const result = run(name, ['--help']);
        assert.equal(result.status, 0, result.error || result.stderr);
        assert.match(result.stdout, /usage:/i);
    }
    assert.throws(() => readFileSync(log), { code: 'ENOENT' });
    const invalid = run('start_bots.sh', ['--invalid']);
    assert.equal(invalid.status, 2);
    assert.throws(() => readFileSync(log), { code: 'ENOENT' });
    const result = run('start_bots.sh');
    assert.equal(result.status, 0, result.error || result.stderr);
    assert.equal(readFileSync(log, 'utf8'), 'compose up --force-recreate mindcraft\n');
});
