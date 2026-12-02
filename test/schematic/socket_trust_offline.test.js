import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('socket settings and command trust regressions use an in-memory transport', () => {
    const env = { ...process.env, MINDCRAFT_OFFLINE_SOCKET_TEST: '1' };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
        '--experimental-loader', fileURLToPath(new URL('./offline_socket_loader.js', import.meta.url)),
        '--test', fileURLToPath(new URL('./socket_trust_offline_fixture.js', import.meta.url)),
    ], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stderr + child.stdout);
    assert.match(child.stdout, /# tests 4\b/);
    assert.match(child.stdout, /# pass 4\b/);
    console.log(child.stdout);
});
