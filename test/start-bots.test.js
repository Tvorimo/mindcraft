import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/start_bots.sh');

test('launcher uses the existing unified service from the project root and propagates failure', t => {
    const dir = mkdtempSync(join(tmpdir(), 'mindcraft-launcher-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, 'args');
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\npwd > "$CAPTURE"\nprintf "%s\\n" "$@" >> "$CAPTURE"\nexit 23\n', { mode: 0o755 });
    const result = spawnSync(script, [], { cwd: dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE: output } });
    assert.equal(result.status, 23);
    assert.deepEqual(readFileSync(output, 'utf8').trim().split('\n'), [root, 'compose', 'up', '--force-recreate', 'mindcraft']);
    assert.match(readFileSync(join(root, 'docker-compose.yml'), 'utf8'), /^ {2}mindcraft:/m);
});

test('help does not run Docker and all invalid argument combinations fail', t => {
    const dir = mkdtempSync(join(tmpdir(), 'mindcraft-launcher-args-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, 'called');
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\n: > "$CAPTURE"\n', { mode: 0o755 });
    const options = { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE: output } };
    for (const args of [['--help'], ['-h']]) assert.equal(spawnSync(script, args, options).status, 0);
    for (const args of [['--invalid'], [''], ['', '--invalid'], ['--help', '--invalid'], ['-h', 'extra']]) {
        assert.equal(spawnSync(script, args, options).status, 2, JSON.stringify(args));
    }
    assert.equal(existsSync(output), false);
});
