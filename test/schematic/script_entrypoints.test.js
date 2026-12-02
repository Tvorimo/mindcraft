import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('patch verification entry point has a conventional name, interpreter and permissions', () => {
    const name = 'verify_patch.js';
    const file = join(root, 'scripts', name);
    assert.match(name, /^[a-z]+_[a-z]+\.js$/);
    assert.equal(statSync(file).mode & 0o111, 0o111, `${name} must be executable`);
    assert.ok(readFileSync(file, 'utf8').startsWith('#!/usr/bin/env node\n'));
});
