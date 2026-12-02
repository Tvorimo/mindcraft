import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const helper = fileURLToPath(new URL('../ci/run_with_temp_root.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('../ci/temp_root_supervisor.py', import.meta.url));

test('containment runs fresh commands and rejects invalid inherited contexts', t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'temp-root-containment-'));
    t.after(() => rmdirSync(dir));
    const sentinel = path.join(dir, 'sentinel');
    const clean = { ...process.env };
    for (const key of ['MINDCRAFT_CI_TMP_ROOT', 'MINDCRAFT_CI_TMP_MARKER', 'MINDCRAFT_CI_TMP_IDENTITY']) delete clean[key];
    const inherited = { ...clean, MINDCRAFT_CI_TMP_ROOT: dir, MINDCRAFT_CI_TMP_MARKER: 'fixture', MINDCRAFT_CI_TMP_IDENTITY: 'fixture' };
    const fresh = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sentinel)},process.env.MINDCRAFT_CI_TMP_ROOT)`], { env: clean, encoding: 'utf8', timeout: 10000 });
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.equal(existsSync(readFileSync(sentinel, 'utf8')), false);
    unlinkSync(sentinel);
    for (const [env, args] of [
        [inherited, ['--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'started')`]],
        [inherited, ['--check']],
    ]) {
        const result = spawnSync(process.execPath, [helper, ...args], { env, encoding: 'utf8', timeout: 10000 });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Invalid inherited CI temporary context/);
        assert.equal(existsSync(sentinel), false);
    }
});

test('direct interlock cleanup refuses a legacy synthetic root without lifecycle metadata', t => {
    const dir = process.env.MINDCRAFT_CONTAINMENT_TEST_ROOT;
    if (!dir) { t.skip('requires an exclusively owned direct /tmp test root'); return; }
    assert.equal(path.dirname(dir), '/tmp');
    const root = lstatSync(dir);
    assert.ok(root.isDirectory()); assert.equal(root.uid, process.getuid());
    assert.equal(root.mode & 0o077, 0); assert.deepEqual(readdirSync(dir), []);
    const markerPath = path.join(dir, '.mindcraft-ci-marker');
    const sentinel = path.join(dir, 'sentinel'), marker = 'a'.repeat(64);
    writeFileSync(markerPath, marker, { mode: 0o600, flag: 'wx' });
    writeFileSync(sentinel, 'preserve', { flag: 'wx' });
    const contextDirs = ['tmp', 'home', 'cache', 'config', 'data'].map(name => path.join(dir, name));
    for (const contextDir of contextDirs) mkdirSync(contextDir, { mode: 0o700 });
    const created = new Map([dir, markerPath, sentinel, ...contextDirs].map(file => [file, lstatSync(file)]));
    t.after(() => {
        // Remove only the exact files and empty directories created by this test.
        for (const [file, original] of created) {
            const current = lstatSync(file);
            assert.equal(current.dev, original.dev); assert.equal(current.ino, original.ino);
        }
        assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');
        assert.equal(readFileSync(markerPath, 'utf8'), marker);
        for (const contextDir of contextDirs) assert.deepEqual(readdirSync(contextDir), []);
        unlinkSync(sentinel); unlinkSync(markerPath);
        for (const contextDir of contextDirs) rmdirSync(contextDir);
    });
    const markerStat = lstatSync(markerPath);
    const identity = { dev: root.dev, ino: root.ino, uid: root.uid, canonical: dir, marker,
        markerDev: markerStat.dev, markerIno: markerStat.ino };
    const options = { env: { ...process.env, MINDCRAFT_CI_TMP_ROOT: dir, MINDCRAFT_CI_TMP_MARKER: marker,
        MINDCRAFT_CI_TMP_IDENTITY: JSON.stringify(identity), TMPDIR: contextDirs[0], TMP: contextDirs[0], TEMP: contextDirs[0],
        HOME: contextDirs[1], XDG_CACHE_HOME: contextDirs[2], XDG_CONFIG_HOME: contextDirs[3], XDG_DATA_HOME: contextDirs[4] },
        encoding: 'utf8', timeout: 10000 };
    const check = spawnSync(process.execPath, [helper, '--check'], options);
    assert.equal(check.status, 1, check.stderr); assert.match(check.stderr, /mindcraft-ci-lock/);
    const borrower = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', 'process.exit(0)'], options);
    assert.equal(borrower.status, 1, borrower.stderr); assert.match(borrower.stderr, /mindcraft-ci-lock/);
    const result = spawnSync('python3', ['-B', supervisor, '--cleanup'], options);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /invalid or unrecognized temporary identity fields/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve');
});
