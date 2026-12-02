import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('native offline schematic provenance remains separate from authenticated commands', () => {
    const env = { ...process.env, MINDCRAFT_OFFLINE_SOCKET_TEST: '1', MINDCRAFT_OFFLINE_PROBE: '1' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--experimental-loader', fileURLToPath(new URL('./native_offline_ingress_loader.js', import.meta.url)),
        '--test', fileURLToPath(new URL('./native_offline_ingress_fixture.js', import.meta.url))],
    { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const pack1Cases = ['real indexed asset is selected once and handed to an ordinary native action',
        'real indexed asset reaches production reader and fails closed on unsupported blocks',
        'real local selector resolves a provenance and hash before asking'];
    for (const name of pack1Cases) {
        const executed = result.stdout.includes(` - ${name}\n`);
        assert.equal(executed, env.SCHEMATIC_GENERIC_ISOLATION !== '1', `pack1 case selection: ${name}`);
    }
    assert.match(result.stdout, /pack1-specific native cases are explicitly classified/);
    console.log(result.stdout);
});
