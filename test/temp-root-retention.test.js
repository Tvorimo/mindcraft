import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const wrapper = fileURLToPath(new URL('../ci/run_with_temp_root.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('../ci/temp_root_supervisor.py', import.meta.url));
const clean = { ...process.env };
for (const key of ['MINDCRAFT_CI_TMP_ROOT', 'MINDCRAFT_CI_TMP_MARKER', 'MINDCRAFT_CI_TMP_IDENTITY', 'MINDCRAFT_CI_TMP_LEASE', 'NODE_OPTIONS']) delete clean[key];

function synthetic(t, setup) {
    const result = spawnSync(process.execPath, [wrapper, '--', process.execPath, '-e', `
        const fs=require('fs'), root=process.env.MINDCRAFT_CI_TMP_ROOT;
        console.log(JSON.stringify({root, marker:process.env.MINDCRAFT_CI_TMP_MARKER, identity:JSON.parse(process.env.MINDCRAFT_CI_TMP_IDENTITY)}));
        fs.writeFileSync(root+'/ordinary-sentinel','keep');
        ${setup}
    `], { env: clean, encoding: 'utf8', timeout: 15000 });
    const context = JSON.parse(result.stdout.trim());
    t.after(() => {
        if (!existsSync(context.root)) return;
        const stat = lstatSync(context.root);
        assert.ok(stat.isDirectory());
        assert.equal(stat.dev, context.identity.dev); assert.equal(stat.ino, context.identity.ino);
        // This test created all entries itself and never started external resources.
        rmSync(context.root, { recursive: true });
    });
    return { ...context, result };
}

function cleanup(context, identity = JSON.stringify(context.identity), marker = context.marker) {
    return spawnSync('python3', ['-B', supervisor, '--cleanup'], {
        env: { ...clean, MINDCRAFT_CI_TMP_ROOT: context.root, MINDCRAFT_CI_TMP_MARKER: marker, MINDCRAFT_CI_TMP_IDENTITY: identity },
        encoding: 'utf8', timeout: 15000,
    });
}

for (const [name, setup, artifact] of [
    ['retained record', "fs.mkdirSync(root+'/.mindcraft-ci-retain');fs.writeFileSync(root+'/.mindcraft-ci-retain/record','synthetic');", '.mindcraft-ci-retain/record'],
    ['full legacy registry', "fs.mkdirSync(root+'/.mindcraft-ci-retain');fs.mkdirSync(root+'/.mindcraft-ci-stores');fs.writeFileSync(root+'/.mindcraft-ci-retain/record','synthetic');fs.writeFileSync(root+'/.mindcraft-ci-registry','{\"record\":[1,2,\"digest\"]}');", '.mindcraft-ci-retain/record'],
    ['empty legacy retention directory', "fs.mkdirSync(root+'/.mindcraft-ci-retain');", '.mindcraft-ci-retain'],
    ['malformed legacy registry', "fs.writeFileSync(root+'/.mindcraft-ci-registry','{');", '.mindcraft-ci-registry'],
    ['partial storage metadata', "fs.writeFileSync(root+'/.mindcraft-ci-stores','partial');", '.mindcraft-ci-stores'],
    ['unknown resource metadata', "fs.writeFileSync(root+'/.mindcraft-ci-resource-v2','unknown');", '.mindcraft-ci-resource-v2'],
    ['nested retention metadata', "fs.mkdirSync(root+'/nested');fs.writeFileSync(root+'/nested/.mindcraft-ci-retain','partial');", 'nested/.mindcraft-ci-retain'],
    ['reserved symlink', "fs.symlinkSync('/nonexistent/synthetic',root+'/.mindcraft-ci-registry');", '.mindcraft-ci-registry'],
]) test(`wrapper and direct cleanup preserve ${name}`, t => {
    const context = synthetic(t, setup);
    assert.equal(context.result.status, 1, context.result.stderr);
    assert.match(context.result.stderr, /cleanup.*(refused|failed)|reserved.*metadata/i);
    assert.ok(lstatSync(path.join(context.root, artifact)));
    const direct = cleanup(context);
    assert.notEqual(direct.status, 0, direct.stderr);
    assert.match(direct.stderr, /reserved.*metadata/i);
    assert.ok(lstatSync(path.join(context.root, artifact)));
    assert.equal(readFileSync(path.join(context.root, 'ordinary-sentinel'), 'utf8'), 'keep');
});

test('refused retention cleanup closes the context to new borrowers', t => {
    const context = synthetic(t, "fs.writeFileSync(root+'/.mindcraft-ci-resource','synthetic'); process.exit(37);");
    assert.equal(context.result.status, 37, context.result.stderr);
    assert.ok(existsSync(path.join(context.root, '.mindcraft-ci-closing')));
    const result = spawnSync(process.execPath, [wrapper, '--', process.execPath, '-e', "require('fs').writeFileSync(process.env.MINDCRAFT_CI_TMP_ROOT+'/borrowed','bad')"], {
        env: { ...clean, MINDCRAFT_CI_TMP_ROOT: context.root, MINDCRAFT_CI_TMP_MARKER: context.marker, MINDCRAFT_CI_TMP_IDENTITY: JSON.stringify(context.identity) },
        encoding: 'utf8', timeout: 15000,
    });
    assert.notEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /closing/);
    assert.equal(existsSync(path.join(context.root, 'borrowed')), false);
});

test('direct cleanup rejects unknown, partial, duplicate and malformed identities', t => {
    const context = synthetic(t, "fs.writeFileSync(root+'/.mindcraft-ci-resource','synthetic');");
    assert.equal(context.result.status, 1, context.result.stderr);
    // Isolate identity validation from the reserved-metadata guard.
    rmSync(path.join(context.root, '.mindcraft-ci-resource'));
    writeFileSync(path.join(context.root, 'ordinary-sentinel'), 'keep');
    const original = JSON.stringify(context.identity);
    const invalid = [
        JSON.stringify({ ...context.identity, retainDev: 1 }),
        JSON.stringify({ ...context.identity, retainDev: 1, retainIno: 2, storesDev: 3, storesIno: 4, registryDev: 5, registryIno: 6 }),
        JSON.stringify({ ...context.identity, futureField: {} }),
        JSON.stringify({ ...context.identity, uid: context.identity.uid + 1 }),
        JSON.stringify({ ...context.identity, dev: true }),
        JSON.stringify(Object.fromEntries(Object.entries(context.identity).filter(([key]) => key !== 'leasesIno'))),
        original.replace('{', '{"dev":0,'),
        '{',
    ];
    for (const identity of invalid) {
        const result = cleanup(context, identity);
        assert.notEqual(result.status, 0, identity);
        assert.equal(readFileSync(path.join(context.root, 'ordinary-sentinel'), 'utf8'), 'keep');
        assert.ok(existsSync(path.join(context.root, '.mindcraft-ci-closing')));
    }
    // The exact generic identity can recover this known synthetic fixture.
    const result = cleanup(context);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(context.root), false);
});

test('malformed marker and a symlinked marker refuse direct and wrapper cleanup', t => {
    for (const setup of [
        "fs.writeFileSync(root+'/.mindcraft-ci-marker','malformed');",
        "fs.unlinkSync(root+'/.mindcraft-ci-marker');fs.symlinkSync('/nonexistent/synthetic',root+'/.mindcraft-ci-marker');",
        "fs.writeFileSync(root+'/.mindcraft-ci-state','invalid');",
        "fs.unlinkSync(root+'/.mindcraft-ci-state');fs.symlinkSync('/nonexistent/synthetic',root+'/.mindcraft-ci-state');",
    ]) {
        const context = synthetic(t, setup);
        assert.equal(context.result.status, 1, context.result.stderr);
        assert.notEqual(cleanup(context).status, 0);
        assert.ok(lstatSync(context.root));
    }
});

test('nested wrappers reject extra legacy identity fields before launch', () => {
    const program = `const cp=require('child_process'),env={...process.env};
      env.MINDCRAFT_CI_TMP_IDENTITY=JSON.stringify({...JSON.parse(env.MINDCRAFT_CI_TMP_IDENTITY),retainDev:1});
      const r=cp.spawnSync(process.execPath,[${JSON.stringify(wrapper)},'--',process.execPath,'-e','process.exit(99)'],{env,encoding:'utf8'});
      if(r.status!==1 || !/Invalid inherited/.test(r.stderr)) process.exit(4);`;
    const result = spawnSync(process.execPath, [wrapper, '--', process.execPath, '-e', program], { env: clean, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
});

test('identity without the rest of the inherited context is rejected', t => {
    const dir = mkdtempSync('/tmp/mindcraft-partial-test-');
    t.after(() => rmSync(dir, { recursive: true }));
    const sentinel = path.join(dir, 'started');
    const result = spawnSync(process.execPath, [wrapper, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sentinel)},'bad')`], {
        env: { ...clean, MINDCRAFT_CI_TMP_IDENTITY: '{}' }, encoding: 'utf8', timeout: 15000,
    });
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(existsSync(sentinel), false);
});

test('a reserved symlink never affects an external synthetic sentinel', t => {
    const dir = mkdtempSync('/tmp/mindcraft-retention-sentinel-');
    t.after(() => rmSync(dir, { recursive: true }));
    const sentinel = path.join(dir, 'sentinel'); writeFileSync(sentinel, 'keep');
    const context = synthetic(t, `fs.symlinkSync(${JSON.stringify(dir)},root+'/.mindcraft-ci-retain');`);
    assert.equal(context.result.status, 1, context.result.stderr);
    assert.notEqual(cleanup(context).status, 0);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
});
