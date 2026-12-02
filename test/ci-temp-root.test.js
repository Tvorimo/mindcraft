import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const helper = fileURLToPath(new URL('../ci/run_with_temp_root.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('../ci/temp_root_supervisor.py', import.meta.url));
function freshEnv() {
    const env = { ...process.env, TMPDIR: '/nonexistent/ignored' };
    delete env.MINDCRAFT_CI_TMP_ROOT; delete env.MINDCRAFT_CI_TMP_MARKER;
    return env;
}
function invoke(program, env = freshEnv()) {
    return spawnSync(process.execPath, [helper, '--', process.execPath, '-e', program], { env, encoding: 'utf8', timeout: 12000 });
}
function fixture(t, beforeCleanup = () => {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-context-test-'));
    t.after(() => { beforeCleanup(); rmSync(dir, { recursive: true, force: true }); });
    return dir;
}
function removeIdentified(root, identity) {
    const current = lstatSync(root);
    assert.equal(current.dev, identity.dev); assert.equal(current.ino, identity.ino);
    assert.equal(current.uid, process.getuid()); assert.equal(current.mode, identity.mode);
    rmSync(root, { recursive: true });
}
function verifySyntheticRecovery(root) {
    console.error(`Intentionally preserved synthetic test root: ${root}`);
}
async function waitFor(file) {
    for (let i = 0; i < 400 && !existsSync(file); i++) await delay(25);
    assert.ok(existsSync(file), `Timed out waiting for ${file}`);
}

for (const code of [0, 37]) test(`private context is removed after exit ${code}`, t => {
    const dir = fixture(t), sentinel = path.join(dir, 'sentinel'); writeFileSync(sentinel, 'keep');
    const result = invoke(`const fs=require('fs'),p=require('path'),r=process.env.MINDCRAFT_CI_TMP_ROOT;
        fs.writeFileSync(p.join(r,'artifact'),'test'); console.log(JSON.stringify({r,mode:fs.statSync(r).mode&511,env:process.env})); process.exit(${code});`);
    assert.equal(result.status, code, result.stderr);
    const { r, mode, env } = JSON.parse(result.stdout);
    assert.match(r, /^\/tmp\/mindcraft-ci-[^/]+$/); assert.equal(mode, 0o700);
    for (const key of ['TMPDIR', 'TMP', 'TEMP', 'HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) assert.ok(env[key].startsWith(`${r}/`));
    assert.equal(existsSync(r), false); assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
    test(`${signal} queued in an immediate before a stalled supervisor spawn cancels launch`, t => {
        const dir = fixture(t), preload = path.join(dir, 'startup.cjs');
        const capture = path.join(dir, 'root'), spawned = path.join(dir, 'spawned'), sideEffect = path.join(dir, 'side-effect');
        writeFileSync(preload, `const fs=require('fs'),cp=require('child_process'),m=require('module');
          const make=fs.mkdtempSync,mkdir=fs.mkdirSync,spawn=cp.spawn;let root,scheduled=false;
          fs.mkdtempSync=function(...a){const r=make.apply(this,a);if(String(a[0])==='/tmp/mindcraft-ci-'){
            root=r;fs.writeFileSync(${JSON.stringify(capture)},r)}return r};
          fs.mkdirSync=function(p,...a){const r=mkdir.call(this,p,...a);
            if(root && p===root+'/tmp' && !scheduled){scheduled=true;setImmediate(()=>process.kill(process.pid,${JSON.stringify(signal)}))}return r};
          cp.spawn=function(...a){const child=spawn.apply(this,a);if(a[0]==='python3'){
            fs.writeFileSync(${JSON.stringify(spawned)},'yes');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500)}return child};
          m.syncBuiltinESMExports();`);
        const result = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sideEffect)},'started')`],
            { env: { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8', timeout: 12000 });
        assert.equal(existsSync(spawned), true, 'the supervisor spawn must occur before signal dispatch');
        assert.equal(result.signal, null, result.stderr);
        assert.equal(result.status, signal === 'SIGINT' ? 130 : 143, result.stderr);
        assert.equal(existsSync(sideEffect), false);
        assert.equal(existsSync(readFileSync(capture, 'utf8')), false);
    });
    for (const phase of ['creation', 'setup', 'creation-error', 'setup-error']) {
        test(`${signal} during ${phase} prevents command execution and removes the root`, t => {
            const dir = fixture(t), preload = path.join(dir, 'interrupt.cjs');
            const capture = path.join(dir, 'root'), sideEffect = path.join(dir, 'side-effect');
            writeFileSync(preload, `const fs=require('fs'),m=require('module');
              const make=fs.mkdtempSync,mkdir=fs.mkdirSync,chmod=fs.chmodSync; let root, sent=false;
              const interrupt=()=>{if(!sent){sent=true;process.kill(process.pid,${JSON.stringify(signal)});}};
              fs.mkdtempSync=function(...args){const result=make.apply(this,args);
                if(String(args[0])==='/tmp/mindcraft-ci-'){root=result;fs.writeFileSync(${JSON.stringify(capture)},root);
                  if(${JSON.stringify(phase)}==='creation')interrupt();}return result};
              fs.chmodSync=function(p,...args){if(p===root && ${JSON.stringify(phase)}==='creation-error'){
                interrupt();throw new Error('injected creation failure');}return chmod.call(this,p,...args)};
              fs.mkdirSync=function(p,...args){const result=mkdir.call(this,p,...args);
                if(root && String(p)===root+'/tmp' && ${JSON.stringify(phase)}.startsWith('setup')){
                  interrupt();if(${JSON.stringify(phase)}==='setup-error')throw new Error('injected setup failure');}return result};
              m.syncBuiltinESMExports();`);
            const result = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sideEffect)},'started')`],
                { env: { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8', timeout: 12000 });
            assert.equal(result.signal, null, result.stderr);
            assert.equal(result.status, signal === 'SIGINT' ? 130 : 143, result.stderr);
            if (phase.endsWith('-error')) assert.match(result.stderr, /injected .* failure/);
            assert.equal(existsSync(sideEffect), false);
            assert.equal(existsSync(readFileSync(capture, 'utf8')), false);
        });
    }
    test(`${signal} queued during cleanup determines exit status`, t => {
        const dir = fixture(t), preload = path.join(dir, 'cleanup.cjs'), capture = path.join(dir, 'root');
        writeFileSync(preload, `const fs=require('fs'),cp=require('child_process'),m=require('module'),make=fs.mkdtempSync,run=cp.spawnSync;let root;
          fs.mkdtempSync=function(...args){const result=make.apply(this,args);
            if(String(args[0])==='/tmp/mindcraft-ci-'){root=result;fs.writeFileSync(${JSON.stringify(capture)},root);}return result};
          cp.spawnSync=function(...args){const result=run.apply(this,args);
            if(args[1]?.includes('--cleanup'))process.kill(process.pid,${JSON.stringify(signal)});return result};m.syncBuiltinESMExports();`);
        const result = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', 'process.exit(37)'],
            { env: { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8', timeout: 12000 });
        assert.equal(result.signal, null, result.stderr);
        assert.equal(result.status, signal === 'SIGINT' ? 130 : 143, result.stderr);
        assert.equal(existsSync(readFileSync(capture, 'utf8')), false);
    });
}

for (const control of ['SIGINT', 'SIGTERM', 'EOF', 'INVALID']) {
    test(`supervisor waits for authorization and handles ${control} before launch`, { timeout: 12000 }, async t => {
        const dir = fixture(t), sideEffect = path.join(dir, 'side-effect');
        const child = spawn('python3', [supervisor, process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sideEffect)},'started')`],
            { env: freshEnv(), detached: true, stdio: ['pipe', 'ignore', 'pipe', 'pipe', 'ignore'] });
        let output = '', error = '';
        child.stdio[3].setEncoding('utf8'); child.stderr.on('data', data => { error += data; });
        const ready = new Promise((resolve, reject) => {
            child.stdio[3].on('data', data => { output += data; if (output.includes('\n')) resolve(); });
            child.once('error', reject);
            child.once('close', () => { if (!output.startsWith('READY\n')) reject(new Error(`Supervisor not ready: ${output} ${error}`)); });
        });
        const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
        try {
            await ready;
            assert.equal(output, 'READY\n');
            await delay(200);
            assert.equal(existsSync(sideEffect), false);
            if (control === 'EOF') child.stdin.end();
            else child.stdin.end(`${control}\n`);
            assert.deepEqual(await closed, { code: 0, signal: null }, error);
            const report = JSON.parse(output.slice('READY\n'.length));
            assert.equal(report.safe, true);
            if (control === 'EOF' || control === 'INVALID') assert.match(report.error, /control/);
            else assert.equal(report.signal, control);
            assert.equal(existsSync(sideEffect), false);
        } finally {
            if (child.exitCode === null && child.signalCode === null) { child.stdin.destroy(); await closed; }
        }
    });
}

for (const signal of ['SIGINT', 'SIGTERM']) test(`supervisor accepts ${signal} sent before readiness`, { timeout: 12000 }, async t => {
    const dir = fixture(t), sideEffect = path.join(dir, 'side-effect');
    const child = spawn('python3', [supervisor, process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sideEffect)},'started')`],
        { env: freshEnv(), detached: true, stdio: ['pipe', 'ignore', 'pipe', 'pipe', 'ignore'] });
    let output = '', error = '';
    child.stdio[3].setEncoding('utf8'); child.stdio[3].on('data', data => { output += data; });
    child.stderr.on('data', data => { error += data; });
    const closed = new Promise(resolve => child.on('close', (code, sig) => resolve({ code, sig })));
    child.stdin.end(`${signal}\n`);
    assert.deepEqual(await closed, { code: 0, sig: null }, error);
    assert.ok(output.startsWith('READY\n'));
    const report = JSON.parse(output.slice('READY\n'.length));
    assert.equal(report.safe, true); assert.equal(report.signal, signal);
    assert.equal(existsSync(sideEffect), false);
});

for (const [code, signal] of [[0, null], [37, null], [37, 'SIGINT'], [0, 'SIGTERM']]) {
    test(`cleanup exception preserves ${signal || `exit ${code}`} status`, t => {
        const dir = fixture(t), preload = path.join(dir, 'cleanup-error.cjs'), capture = path.join(dir, 'root');
        writeFileSync(preload, `const fs=require('fs'),cp=require('child_process'),m=require('module'),make=fs.mkdtempSync,run=cp.spawnSync;let root;
          fs.mkdtempSync=function(...args){const result=make.apply(this,args);
            if(String(args[0])==='/tmp/mindcraft-ci-'){root=result;const s=fs.lstatSync(root);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({root,dev:s.dev,ino:s.ino}));}return result};
          cp.spawnSync=function(...args){if(args[1]?.includes('--cleanup')){${signal ? `process.kill(process.pid,${JSON.stringify(signal)});` : ''}throw new Error('injected cleanup failure');}return run.apply(this,args)};
          m.syncBuiltinESMExports();`);
        const result = spawnSync(process.execPath, [helper, '--', process.execPath, '-e', `process.exit(${code})`],
            { env: { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8', timeout: 12000 });
        const created = JSON.parse(readFileSync(capture, 'utf8')), identity = lstatSync(created.root);
        assert.match(created.root, /^\/tmp\/mindcraft-ci-[^/]+$/);
        assert.equal(identity.dev, created.dev); assert.equal(identity.ino, created.ino);
        assert.equal(identity.uid, process.getuid()); assert.ok(identity.isDirectory());
        const markerPath = path.join(created.root, '.mindcraft-ci-marker'), markerIdentity = lstatSync(markerPath);
        const marker = readFileSync(markerPath, 'utf8');
        t.after(() => {
            const currentMarker = lstatSync(markerPath);
            assert.equal(currentMarker.dev, markerIdentity.dev); assert.equal(currentMarker.ino, markerIdentity.ino);
            assert.equal(readFileSync(markerPath, 'utf8'), marker);
            verifySyntheticRecovery(created.root);
            removeIdentified(created.root, identity);
        });
        assert.match(marker, /^[0-9a-f]{64}$/);
        assert.equal(result.signal, null); assert.equal(result.status, signal ? (signal === 'SIGINT' ? 130 : 143) : (code || 1));
        assert.match(result.stderr, /injected cleanup failure/);
    });
}

test('a missing command reports failure and removes the root', t => {
    const dir = fixture(t), preload = path.join(dir, 'capture.cjs'), capture = path.join(dir, 'root');
    writeFileSync(preload, `const fs=require('fs'),m=require('module'),make=fs.mkdtempSync;
      fs.mkdtempSync=function(...args){const root=make.apply(this,args);if(String(args[0])==='/tmp/mindcraft-ci-')fs.writeFileSync(${JSON.stringify(capture)},root);return root};m.syncBuiltinESMExports();`);
    const result = spawnSync(process.execPath, [helper, '--', '/nonexistent-mindcraft-test-command'], { env: { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, /could not start/);
    assert.equal(existsSync(readFileSync(capture, 'utf8')), false);
});

test('a child terminated by a signal preserves its signal status', () => {
    const result = invoke("console.log(process.env.MINDCRAFT_CI_TMP_ROOT); process.kill(process.pid, 'SIGTERM')");
    assert.equal(result.status, 143, result.stderr);
    assert.equal(existsSync(result.stdout.trim()), false);
});

test('a child terminated by an unnamed realtime signal preserves its numeric status', () => {
    const result = spawnSync(process.execPath, [helper, '--', 'python3', '-B', '-c', "import os;print(os.environ['MINDCRAFT_CI_TMP_ROOT'],flush=True);os.kill(os.getpid(),35)"], { env: freshEnv(), encoding: 'utf8' });
    assert.equal(result.status, 163, result.stderr);
    assert.equal(existsSync(result.stdout.trim()), false);
});

test('a supervisor without a completion report fails closed', t => {
    const dir = fixture(t), python = path.join(dir, 'python3'), sideEffect = path.join(dir, 'child-started');
    writeFileSync(python, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const result = invoke(`require('fs').writeFileSync(${JSON.stringify(sideEffect)}, 'started')`, { ...freshEnv(), PATH: dir });
    assert.equal(result.status, 1); assert.match(result.stderr, /descendants may remain/);
    assert.equal(existsSync(sideEffect), false, 'the fake supervisor did not launch its child');
    const root = /cleanup refused for (\/tmp\/mindcraft-ci-[^:]+):/.exec(result.stderr)?.[1];
    assert.ok(root); const identity = lstatSync(root), marker = readFileSync(path.join(root, '.mindcraft-ci-marker'), 'utf8');
    t.after(() => {
        const current = lstatSync(root);
        assert.equal(current.dev, identity.dev); assert.equal(current.ino, identity.ino);
        assert.equal(readFileSync(path.join(root, '.mindcraft-ci-marker'), 'utf8'), marker);
        verifySyntheticRecovery(root);
        removeIdentified(root, identity);
    });
    assert.match(marker, /^[0-9a-f]{64}$/); assert.equal(identity.uid, process.getuid());
});

test('nested wrapper validates and borrows the context without removing it', () => {
    const result = invoke(`const cp=require('child_process'), fs=require('fs'), p=require('path');
        const root=process.env.MINDCRAFT_CI_TMP_ROOT;
        const nested=cp.spawnSync(process.execPath,[${JSON.stringify(helper)},'--',process.execPath,'-e','console.log(process.env.MINDCRAFT_CI_TMP_ROOT)'],{encoding:'utf8'});
        if(nested.status!==0 || nested.stdout.trim()!==root || !fs.existsSync(p.join(root,'.mindcraft-ci-marker'))) process.exit(4);
        console.log(root);`);
    assert.equal(result.status, 0, result.stderr); assert.equal(existsSync(result.stdout.trim()), false);
    const invalid = invoke('process.exit(0)', { ...freshEnv(), MINDCRAFT_CI_TMP_ROOT: '/tmp', MINDCRAFT_CI_TMP_MARKER: 'bad' });
    assert.equal(invalid.status, 1); assert.match(invalid.stderr, /Invalid inherited/);
});

test('inherited contexts reject bad marker, writable mode and unsafe environment', () => {
    const result = invoke(`const cp=require('child_process'),fs=require('fs'),p=require('path');
        const root=process.env.MINDCRAFT_CI_TMP_ROOT, helper=${JSON.stringify(helper)};
        function check(env) { return cp.spawnSync(process.execPath,[helper,'--check'],{env,encoding:'utf8'}).status; }
        if(check({...process.env,MINDCRAFT_CI_TMP_MARKER:'bad'})===0) process.exit(2);
        if(check({...process.env,TMPDIR:'/tmp'})===0) process.exit(3);
        fs.chmodSync(root,0o722); if(check(process.env)===0) process.exit(4); fs.chmodSync(root,0o700);
        fs.renameSync(p.join(root,'tmp'),p.join(root,'old-tmp')); fs.symlinkSync('/tmp',p.join(root,'tmp'));
        if(check(process.env)===0) process.exit(5); fs.unlinkSync(p.join(root,'tmp')); fs.renameSync(p.join(root,'old-tmp'),p.join(root,'tmp'));`);
    assert.equal(result.status, 0, result.stderr);
});

for (const nested of [false, true]) test(`${nested ? 'nested wrapper' : 'direct command'} waits for detached descendants before root removal`, { timeout: 12000 }, async t => {
    const dir = fixture(t), ready = path.join(dir, 'ready'), release = path.join(dir, 'release'), finished = path.join(dir, 'finished');
    const worker = `const fs=require('fs'); const root=process.env.MINDCRAFT_CI_TMP_ROOT;
      fs.writeFileSync(${JSON.stringify(ready)},root);
      const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);fs.writeFileSync(${JSON.stringify(finished)},String(fs.existsSync(root)));}},10);`;
    const launch = `const cp=require('child_process'); cp.spawn(process.execPath,['-e',${JSON.stringify(worker)}],{detached:true,stdio:'ignore'}).unref();`;
    const program = nested ? `const cp=require('child_process'); const result=cp.spawnSync(process.execPath,[${JSON.stringify(helper)},'--',process.execPath,'-e',${JSON.stringify(launch)}],{stdio:'inherit'}); process.exit(result.status ?? 1);` : launch;
    const child = spawn(process.execPath, [helper, '--', process.execPath, '-e', program], { env: freshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '', ended = false; child.stderr.on('data', data => { error += data; });
    const closed = new Promise(resolve => child.on('close', (code, sig) => { ended = true; resolve({ code, sig }); }));
    try {
        await waitFor(ready);
        const root = readFileSync(ready, 'utf8');
        assert.equal(ended, false); assert.equal(existsSync(root), true);
        writeFileSync(release, 'release');
        assert.deepEqual(await closed, { code: 0, sig: null }, error);
        assert.equal(readFileSync(finished, 'utf8'), 'true');
        assert.equal(existsSync(root), false);
    } finally {
        if (!ended) { writeFileSync(release, 'release'); await closed; }
    }
});

test('interruption reaches an adopted detached child and waits for its cleanup', { timeout: 12000 }, async t => {
    const dir = fixture(t), ready = path.join(dir, 'ready'), stopped = path.join(dir, 'stopped'), release = path.join(dir, 'release');
    const worker = `const fs=require('fs');process.on('SIGINT',()=>{fs.writeFileSync(${JSON.stringify(stopped)},String(fs.existsSync(process.env.MINDCRAFT_CI_TMP_ROOT)));});
      fs.writeFileSync(${JSON.stringify(ready)},process.env.MINDCRAFT_CI_TMP_ROOT);
      setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)}))process.exit(0)},10);`;
    const program = `const cp=require('child_process');cp.spawn(process.execPath,['-e',${JSON.stringify(worker)}],{detached:true,stdio:'ignore'}).unref();
      process.on('SIGINT',()=>process.exit(0));setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, [helper, '--', process.execPath, '-e', program], { env: freshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '', ended = false; child.stderr.on('data', data => { error += data; }); child.stdout.resume();
    const closed = new Promise(resolve => child.on('close', (code, sig) => { ended = true; resolve({ code, sig }); }));
    try {
        await waitFor(ready); const root = readFileSync(ready, 'utf8');
        child.kill('SIGINT'); await waitFor(stopped);
        assert.equal(readFileSync(stopped, 'utf8'), 'true'); assert.equal(ended, false); assert.equal(existsSync(root), true);
        writeFileSync(release, 'release');
        assert.deepEqual(await closed, { code: 130, sig: null }, error); assert.equal(existsSync(root), false);
    } finally {
        if (!ended) { writeFileSync(release, 'release'); child.kill('SIGINT'); await closed; }
    }
});

for (const interrupted of [false, true]) test(`unrelated unreadable proc environment does not block ${interrupted ? 'SIGINT' : 'normal'} cleanup`, { timeout: 12000 }, async t => {
    const dir = fixture(t), preload = path.join(dir, 'deny.cjs'), touched = path.join(dir, 'touched'), ready = path.join(dir, 'ready');
    writeFileSync(preload, `const fs=require('fs'),builtinModule=require('module');
      const readdir=fs.readdirSync,read=fs.readFileSync,stat=fs.lstatSync;
      fs.readdirSync=function(p,...a){if(p==='/proc')return ['999999999'];return readdir.call(this,p,...a)};
      fs.lstatSync=function(p,...a){if(p==='/proc/999999999')return stat.call(this,'/proc/self');return stat.call(this,p,...a)};
      fs.readFileSync=function(p,...a){if(p==='/proc/999999999/stat')return '999999999 (unrelated) S 1 1 1 0';
        if(p==='/proc/999999999/environ'){fs.writeFileSync(${JSON.stringify(touched)},'attempted');const e=new Error('denied');e.code='EACCES';throw e}return read.call(this,p,...a)};
      builtinModule.syncBuiltinESMExports();`);
    const env = { ...freshEnv(), NODE_OPTIONS: `--require=${preload}` };
    const probe = spawnSync(process.execPath, ['-e', "try { require('fs').readFileSync('/proc/999999999/environ'); process.exit(2); } catch (e) { if(e.code!=='EACCES') process.exit(3); }"], { env });
    assert.equal(probe.status, 0); assert.equal(existsSync(touched), true); rmSync(touched);
    const program = `const fs=require('fs'),cp=require('child_process');
      const nested=cp.spawnSync(process.execPath,[${JSON.stringify(helper)},'--',process.execPath,'-e','process.exit(0)']);
      if(nested.status!==0){console.error('nested failure',nested.status,nested.stderr?.toString());process.exit(9)} fs.writeFileSync(${JSON.stringify(ready)},process.env.MINDCRAFT_CI_TMP_ROOT);
      ${interrupted ? "process.on('SIGINT',()=>process.exit(0));setInterval(()=>{},1000);" : ''}`;
    const child = spawn(process.execPath, [helper, '--', process.execPath, '-e', program], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '', ended = false; child.stderr.on('data', data => { error += data; });
    const closed = new Promise(resolve => child.on('close', (code, sig) => { ended = true; resolve({ code, sig }); }));
    for (let i = 0; i < 400 && !existsSync(ready) && !ended; i++) await delay(25);
    assert.ok(existsSync(ready), `Child did not become ready: ${error}`); const root = readFileSync(ready, 'utf8');
    if (interrupted) child.kill('SIGINT');
    assert.deepEqual(await closed, { code: interrupted ? 130 : 0, sig: null }, error);
    assert.equal(existsSync(root), false); assert.equal(existsSync(touched), false);
});

for (const kind of ['marker', 'marker-swap', 'replacement', 'symlink']) test(`unsafe ${kind} prevents cleanup and preserves child status`, t => {
    let root, rootIdentity, failedRoot, failedIdentity, originalIdentity;
    const dir = fixture(t, () => {
        if (rootIdentity) removeIdentified(root, rootIdentity);
        if (failedIdentity) removeIdentified(failedRoot, failedIdentity);
        if (originalIdentity && existsSync(saved)) removeIdentified(saved, originalIdentity);
    }), saved = path.join(dir, 'saved');
    const program = `const fs=require('fs'),p=require('path'),r=process.env.MINDCRAFT_CI_TMP_ROOT;
        const s=fs.lstatSync(r); console.log(JSON.stringify({r,dev:s.dev,ino:s.ino,mode:s.mode})); const saved=${JSON.stringify(saved)};
        if (${JSON.stringify(kind)}==='marker') fs.unlinkSync(p.join(r,'.mindcraft-ci-marker'));
        else if (${JSON.stringify(kind)}==='marker-swap') { const m=p.join(r,'.mindcraft-ci-marker'), value=fs.readFileSync(m); fs.renameSync(m,p.join(r,'old-marker')); fs.writeFileSync(m,value,{mode:0o600}); }
        else { fs.renameSync(r,saved); if (${JSON.stringify(kind)}==='symlink') fs.symlinkSync(saved,r); else { fs.mkdirSync(r); fs.writeFileSync(p.join(r,'sentinel'),'keep'); } }`;
    const result = invoke(program), original = JSON.parse(result.stdout.trim());
    root = original.r; originalIdentity = original;
    assert.match(root, /^\/tmp\/mindcraft-ci-[^/]+$/);
    rootIdentity = lstatSync(root);
    if (kind === 'marker' || kind === 'marker-swap') {
        assert.equal(rootIdentity.dev, original.dev); assert.equal(rootIdentity.ino, original.ino);
    }
    assert.equal(result.status, 1); assert.match(result.stderr, /cleanup (failed|refused)/i);
    assert.equal(existsSync(root), true);
    if (kind === 'replacement') assert.equal(readFileSync(path.join(root, 'sentinel'), 'utf8'), 'keep');
    const failed = invoke(`const fs=require('fs'),p=require('path'),r=process.env.MINDCRAFT_CI_TMP_ROOT,s=fs.lstatSync(r); console.log(JSON.stringify({r,dev:s.dev,ino:s.ino,mode:s.mode})); fs.unlinkSync(p.join(r,'.mindcraft-ci-marker')); process.exit(37);`);
    const failedOriginal = JSON.parse(failed.stdout.trim()); failedRoot = failedOriginal.r;
    assert.match(failedRoot, /^\/tmp\/mindcraft-ci-[^/]+$/); failedIdentity = lstatSync(failedRoot);
    assert.equal(failedIdentity.dev, failedOriginal.dev); assert.equal(failedIdentity.ino, failedOriginal.ino);
    assert.equal(failed.status, 37); assert.match(failed.stderr, /cleanup (failed|refused)/i);
});

for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} reaches descendants before temporary cleanup`, { timeout: 12000 }, async t => {
    const dir = fixture(t), ready = path.join(dir, 'ready'), stopped = path.join(dir, 'stopped');
    const program = `const cp=require('child_process'),fs=require('fs'); console.log(process.env.MINDCRAFT_CI_TMP_ROOT);
      cp.spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('fs'); process.on('${signal}',()=>{fs.writeFileSync(${JSON.stringify(stopped)},'yes');process.exit()}); fs.writeFileSync(${JSON.stringify(ready)},'yes'); setInterval(()=>{},1000);`)}],{stdio:'ignore'});
      process.on('${signal}',()=>setTimeout(()=>process.exit(0),300)); setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, [helper, '--', process.execPath, '-e', program], { env: freshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', error = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { error += data; });
    const closed = new Promise(resolve => child.on('close', (code, sig) => resolve({ code, sig })));
    for (let i = 0; i < 200 && !existsSync(ready); i++) await delay(25);
    assert.ok(existsSync(ready)); child.kill(signal);
    assert.deepEqual(await closed, { code: signal === 'SIGINT' ? 130 : 143, sig: null }, error);
    assert.equal(readFileSync(stopped, 'utf8'), 'yes'); assert.equal(existsSync(output.trim()), false);
});

for (const signal of ['SIGINT', 'SIGTERM']) for (const detached of [false, true]) {
    test(`${signal} reaches a direct child ${detached ? 'in a new session' : 'in the original group'} exactly once`, { timeout: 12000 }, async t => {
        const dir = fixture(t), ready = path.join(dir, 'ready'), stopped = path.join(dir, 'stopped');
        const release = path.join(dir, 'release'), finished = path.join(dir, 'finished');
        const program = `import json, os, signal, time
${detached ? 'os.setsid()' : ''}
root = os.environ['MINDCRAFT_CI_TMP_ROOT']
received = []
def record(path, data):
    with open(path + '.new', 'w', encoding='utf8') as output:
        json.dump(data, output)
    os.replace(path + '.new', path)
def handle(sig, frame):
    received.append(signal.Signals(sig).name)
    record(${JSON.stringify(stopped)}, {'root_exists': os.path.isdir(root)})
signal.signal(signal.${signal}, handle)
record(${JSON.stringify(ready)}, {'root': root, 'pid': os.getpid(), 'pgid': os.getpgrp(), 'parent_pgid': os.getpgid(os.getppid())})
deadline = time.monotonic() + 4
while not os.path.exists(${JSON.stringify(release)}) and time.monotonic() < deadline:
    time.sleep(0.02)
time.sleep(0.15)
record(${JSON.stringify(finished)}, {'received': received, 'root_exists': os.path.isdir(root)})`;
        const child = spawn(process.execPath, [helper, '--', 'python3', '-B', '-c', program], { env: freshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        let error = '', ended = false, info; child.stdout.resume(); child.stderr.on('data', data => { error += data; });
        const closed = new Promise(resolve => child.on('close', (code, sig) => { ended = true; resolve({ code, sig }); }));
        try {
            for (let i = 0; i < 200 && !existsSync(ready) && !ended; i++) await delay(20);
            assert.ok(existsSync(ready), `Child did not become ready: ${error}`);
            info = JSON.parse(readFileSync(ready, 'utf8'));
            assert.equal(info.pgid === info.parent_pgid, !detached);
            if (detached) assert.equal(info.pgid, info.pid);
            assert.equal(child.kill(signal), true);
            for (let i = 0; i < 200 && !existsSync(stopped) && !ended; i++) await delay(20);
            assert.ok(existsSync(stopped), `Direct child did not receive ${signal}: ${error}`);
            assert.equal(JSON.parse(readFileSync(stopped, 'utf8')).root_exists, true);
            assert.equal(ended, false); assert.equal(existsSync(info.root), true);
            writeFileSync(release, 'release');
            assert.deepEqual(await closed, { code: signal === 'SIGINT' ? 130 : 143, sig: null }, error);
            assert.deepEqual(JSON.parse(readFileSync(finished, 'utf8')), { received: [signal], root_exists: true });
            assert.equal(existsSync(info.root), false);
        } finally {
            if (!ended) { writeFileSync(release, 'release'); await closed; }
            if (info) assert.equal(existsSync(info.root), false, `Temporary root was not removed: ${info.root}`);
        }
    });
}
