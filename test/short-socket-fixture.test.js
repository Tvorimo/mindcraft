import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createConnection, createServer } from 'node:net';
import process from 'node:process';
import test from 'node:test';
import { abstractSocketFixture, linuxOnlySkipReason } from './short-socket-fixture.js';

const listen = (server, address) => new Promise((resolve, reject) => {
    server.once('error', reject).listen(address, resolve);
});
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

async function withForbiddenFilesystemFixture(run, afterPatch = () => {}) {
    const originalTmp = process.env.TMPDIR;
    const original = fs.mkdtempSync;
    let attempts = 0;
    try {
        fs.mkdtempSync = () => { attempts++; throw new Error('filesystem fixture forbidden'); };
        afterPatch();
        process.env.TMPDIR = `/unavailable/${'é'.repeat(200)}`;
        return await run(() => attempts);
    } finally {
        fs.mkdtempSync = original;
        if (originalTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmp;
    }
}

test('abstract sockets close without any filesystem fixture or pathname cleanup',
    { skip: linuxOnlySkipReason('Abstract Unix sockets and /proc/net/unix') }, async () => {
    await withForbiddenFilesystemFixture(async attempts => {
        const f = abstractSocketFixture(), server = createServer();
        try {
            await listen(server, f.address);
            assert.equal(server.address(), f.address);
            const external = spawnSync('python3', ['-c',
                "import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect('\\0'+sys.argv[1][1:]); s.close()", f.name],
            { encoding: 'utf8', timeout: 5000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
            assert.equal(external.status, 0, external.error?.message || external.stderr);
            const client = createConnection(f.address);
            await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
            client.destroy();
            await close(server);
            assert.equal(attempts(), 0);
            assert.equal(fs.readFileSync('/proc/net/unix', 'utf8').includes(f.name), false);
        } finally {
            if (server.listening) await close(server);
        }
    });
});

test('concurrent sockets are unique and leave no abstract namespace entries',
    { skip: linuxOnlySkipReason('Abstract Unix sockets and /proc/net/unix') }, async () => {
    const fixtures = Array.from({ length: 64 }, abstractSocketFixture);
    assert.equal(new Set(fixtures.map(f => f.name)).size, fixtures.length);
    const servers = fixtures.map(() => createServer());
    try {
        await Promise.all(servers.map((server, i) => listen(server, fixtures[i].address)));
        const live = fs.readFileSync('/proc/net/unix', 'utf8');
        for (const f of fixtures) assert.ok(live.includes(f.name));
    } finally {
        await Promise.all(servers.filter(server => server.listening).map(close));
    }
    const remaining = fs.readFileSync('/proc/net/unix', 'utf8');
    for (const f of fixtures) assert.equal(remaining.includes(f.name), false);
});

test('global fixture interception is restored when fixture execution throws', async () => {
    const originalTmp = process.env.TMPDIR, original = fs.mkdtempSync;
    const failure = new Error('injected fixture failure');
    await assert.rejects(withForbiddenFilesystemFixture(() => {
        assert.notEqual(fs.mkdtempSync, original);
        assert.match(process.env.TMPDIR, /^\/unavailable\//);
        throw failure;
    }), error => error === failure);
    assert.equal(fs.mkdtempSync, original);
    assert.equal(process.env.TMPDIR, originalTmp);
});

test('global fixture interception is restored when setup throws', async () => {
    const originalTmp = process.env.TMPDIR, original = fs.mkdtempSync;
    const failure = new Error('injected setup failure');
    await assert.rejects(withForbiddenFilesystemFixture(() => assert.fail('must not run'), () => {
        assert.notEqual(fs.mkdtempSync, original);
        throw failure;
    }), error => error === failure);
    assert.equal(fs.mkdtempSync, original);
    assert.equal(process.env.TMPDIR, originalTmp);
});

test('platform guards skip only unsupported platforms and do not hide failures', () => {
    assert.equal(linuxOnlySkipReason('socket check', 'linux'), false);
    assert.match(linuxOnlySkipReason('socket check', 'darwin'), /socket check requires Linux.*darwin/);
    assert.match(linuxOnlySkipReason('socket check', 'win32'), /socket check requires Linux.*win32/);
    const module = new URL('./short-socket-fixture.js', import.meta.url).href;
    const script = `import test from 'node:test';
        import { linuxOnlySkipReason } from ${JSON.stringify(module)};
        test('guarded check', { skip: linuxOnlySkipReason('socket check', process.argv[1]) }, () => { throw new Error('ordinary failure'); });`;
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const [platform, status] of [['darwin', 0], ['linux', 1]]) {
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, platform], { encoding: 'utf8', env });
        assert.equal(child.status, status, child.error?.message || child.stderr || child.stdout);
        assert.match(child.stdout, platform === 'darwin' ? /SKIP socket check requires Linux/ : /ordinary failure/);
    }
});

test('registered Linux socket and procfs checks skip on an unsupported platform', () => {
    const files = ['./short-socket-fixture.test.js']
        .map(file => new URL(file, import.meta.url).href);
    const script = `const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
        try {
            Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
            for (const file of ${JSON.stringify(files)}) await import(file);
        } finally { Object.defineProperty(process, 'platform', descriptor); }`;
    const pattern = 'abstract sockets close|concurrent sockets are unique';
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test-name-pattern', pattern, '--input-type=module', '-e', script],
        { encoding: 'utf8', env, timeout: 10000 });
    assert.equal(child.status, 0, child.error?.message || child.stderr || child.stdout);
    assert.match(child.stdout, /# skipped 2/);
    for (const name of ['abstract sockets close', 'concurrent sockets are unique']) {
        assert.match(child.stdout, new RegExp(`${name}.*# SKIP .*requires Linux.*darwin`));
    }
});

test('unsupported platforms fail explicitly instead of using a filesystem socket', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        assert.throws(() => abstractSocketFixture(), /Linux abstract Unix sockets are required/);
    } finally { Object.defineProperty(process, 'platform', descriptor); }
});
