import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('native provenance and loopback attacks use stubbed commands and in-memory sockets', () => {
    const env = { ...process.env, MINDCRAFT_OFFLINE_SOCKET_TEST: '1' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
        '--experimental-loader', fileURLToPath(new URL('./offline_socket_loader.js', import.meta.url)),
        '--test', fileURLToPath(new URL('./chat_provenance_offline_fixture.js', import.meta.url)),
    ], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /# pass 5\b/);
    console.log(result.stdout);
});
