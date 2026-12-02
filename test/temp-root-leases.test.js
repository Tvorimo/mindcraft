import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const helper = fileURLToPath(new URL('../ci/run_with_temp_root.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('../ci/temp_root_supervisor.py', import.meta.url));
const fresh = { ...process.env };
for (const key of ['MINDCRAFT_CI_TMP_ROOT', 'MINDCRAFT_CI_TMP_MARKER', 'MINDCRAFT_CI_TMP_IDENTITY']) delete fresh[key];

async function waitFor(file) {
    for (let i = 0; i < 500 && !existsSync(file); i++) await delay(20);
    assert.ok(existsSync(file), `Timed out waiting for ${file}`);
}
function start(command, args, env) {
    const child = spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, stderr })));
    return { child, done };
}
function runWrapper(program, env) {
    return start(process.execPath, [helper, '--', process.execPath, '-e', program], env);
}
function worker(ready, release, context = false) {
    return `const fs=require('fs');fs.writeFileSync(${JSON.stringify(ready)},${context ? 'JSON.stringify(process.env)' : 'process.env.MINDCRAFT_CI_TMP_ROOT'});setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)}))process.exit(0)},20);`;
}
function recover(env) {
    return spawnSync('python3', ['-B', supervisor, '--cleanup'], { env, encoding: 'utf8', timeout: 10000 });
}

for (const timeout of [false, true]) test(`independent borrowers ${timeout ? 'preserve the root on timeout and allow recovery' : 'delay cleanup until both finish'}`, { timeout: 25000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-lease-test-');
    const ownerReady = path.join(dir, 'owner'), ownerRelease = path.join(dir, 'owner-release');
    const releases = [path.join(dir, 'release-a'), path.join(dir, 'release-b')];
    const owner = runWrapper(worker(ownerReady, ownerRelease, true), fresh);
    let env, root, borrowers = [];
    t.after(async () => {
        writeFileSync(ownerRelease, 'done'); for (const release of releases) writeFileSync(release, 'done');
        await Promise.all([owner.done, ...borrowers.map(item => item.done)]);
        if (root && existsSync(root)) {
            const result = recover(env);
            assert.equal(result.status, 0, `Refusing to remove ambiguous test root ${root}: ${result.stderr}`);
        }
        if (root) assert.equal(existsSync(root), false);
        rmSync(dir, { recursive: true });
    });
    await waitFor(ownerReady);
    env = JSON.parse(readFileSync(ownerReady, 'utf8')); root = env.MINDCRAFT_CI_TMP_ROOT;
    // A copied environment, without the inherited descriptor, cannot pass a check.
    const check = spawnSync(process.execPath, [helper, '--check'], { env, encoding: 'utf8' });
    assert.notEqual(check.status, 0);
    for (const file of [path.join(root, '.mindcraft-ci-lock'), path.join(root, '.mindcraft-ci-leases', env.MINDCRAFT_CI_TMP_LEASE)]) {
        const fd = openSync(file, 'r');
        try {
            const forged = spawnSync(process.execPath, [helper, '--check'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', fd] });
            assert.notEqual(forged.status, 0, 'a separately opened descriptor is not a supervisor lease');
        } finally { closeSync(fd); }
    }
    for (let i = 0; i < 2; i++) {
        const ready = path.join(dir, `borrower-${i}`);
        borrowers.push(runWrapper(worker(ready, releases[i]), env));
        await waitFor(ready);
        assert.equal(readFileSync(ready, 'utf8'), root);
    }
    writeFileSync(ownerRelease, 'done');
    await delay(600);
    assert.equal(existsSync(root), true);
    if (timeout) {
        const ended = await owner.done;
        assert.equal(ended.code, 1, ended.stderr);
        assert.match(ended.stderr, /timed out waiting for CI temporary borrowers/);
        assert.match(ended.stderr, /CI recovery context/);
        assert.equal(existsSync(root), true);
    } else {
        writeFileSync(releases[0], 'done');
        assert.equal((await borrowers[0].done).code, 0);
        assert.equal(existsSync(root), true);
    }
    for (const release of releases) writeFileSync(release, 'done');
    for (const borrower of borrowers) assert.equal((await borrower.done).code, 0);
    if (timeout) assert.equal(recover(env).status, 0);
    else assert.equal((await owner.done).code, 0);
    assert.equal(existsSync(root), false);
});

test('a borrower waiting on an exclusive closing lock cannot enter', { timeout: 20000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-closing-test-');
    const ready = path.join(dir, 'owner'), release = path.join(dir, 'release'), locked = path.join(dir, 'locked'), unlock = path.join(dir, 'unlock');
    const cleanupReady = path.join(dir, 'cleanup-ready'), cleanupRelease = path.join(dir, 'cleanup-release');
    const transition = path.join(dir, 'transition'), closingReady = path.join(dir, 'closing'), attempted = path.join(dir, 'attempted');
    const preload = path.join(dir, 'pause-cleanup.cjs'), bin = path.join(dir, 'bin'); mkdirSync(bin);
    writeFileSync(preload, `const fs=require('fs'),cp=require('child_process'),m=require('module'),run=cp.spawnSync;
      cp.spawnSync=function(...a){if(a[1]?.includes('--cleanup')){
        fs.writeFileSync(${JSON.stringify(cleanupReady)},'ready');while(!fs.existsSync(${JSON.stringify(cleanupRelease)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)}return run.apply(this,a)};m.syncBuiltinESMExports();`);
    writeFileSync(path.join(bin, 'python3'), `#!/usr/bin/python3
import fcntl,os,runpy,sys
original=fcntl.flock
def traced(fd,operation):
 if operation & fcntl.LOCK_SH: open(${JSON.stringify(attempted)},'w').close()
 return original(fd,operation)
fcntl.flock=traced
sys.argv=sys.argv[1:]
runpy.run_path(sys.argv[0],run_name='__main__')
`, { mode: 0o700 });
    const owner = runWrapper(worker(ready, release, true), { ...fresh, NODE_OPTIONS: `--require=${preload}` });
    let locker, borrower, env, root;
    t.after(async () => {
        writeFileSync(release, 'done'); writeFileSync(transition, 'done'); writeFileSync(unlock, 'done'); writeFileSync(cleanupRelease, 'done');
        await Promise.all([owner.done, ...(locker ? [locker.done] : []), ...(borrower ? [borrower.done] : [])]);
        if (root && existsSync(root)) assert.equal(recover(env).status, 0, `Test root remains: ${root}`);
        if (root) assert.equal(existsSync(root), false);
        rmSync(dir, { recursive: true });
    });
    await waitFor(ready); env = JSON.parse(readFileSync(ready, 'utf8')); root = env.MINDCRAFT_CI_TMP_ROOT;
    writeFileSync(release, 'done'); await waitFor(cleanupReady);
    const program = `import fcntl,os,time\nf=open(os.environ['MINDCRAFT_CI_TMP_ROOT']+'/.mindcraft-ci-lock','r')\nfcntl.flock(f,fcntl.LOCK_EX)\nr=os.environ['MINDCRAFT_CI_TMP_ROOT']\nopen(${JSON.stringify(locked)},'w').write('yes')\nwhile not os.path.exists(${JSON.stringify(transition)}): time.sleep(.02)\nos.rename(r+'/.mindcraft-ci-state',r+'/.mindcraft-ci-closing')\nopen(${JSON.stringify(closingReady)},'w').write('yes')\nwhile not os.path.exists(${JSON.stringify(unlock)}): time.sleep(.02)`;
    locker = start('python3', ['-B', '-c', program], env);
    await waitFor(locked);
    const side = path.join(dir, 'started');
    const borrowEnv = { ...env, PATH: `${bin}:${fresh.PATH}` }; delete borrowEnv.NODE_OPTIONS;
    borrower = runWrapper(`require('fs').writeFileSync(${JSON.stringify(side)},'bad')`, borrowEnv);
    await waitFor(attempted); assert.equal(existsSync(side), false);
    writeFileSync(transition, 'done'); await waitFor(closingReady);
    writeFileSync(unlock, 'done');
    assert.equal((await locker.done).code, 0);
    const result = await borrower.done;
    assert.notEqual(result.code, 0); assert.match(result.stderr, /closing/); assert.equal(existsSync(side), false);
    writeFileSync(cleanupRelease, 'done');
    const ended = await owner.done;
    assert.equal(ended.code, 0, ended.stderr); assert.equal(existsSync(root), false);
});

test('replacing the lock path rejects a new borrower', { timeout: 15000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-lock-test-');
    const ready = path.join(dir, 'ready'), release = path.join(dir, 'release');
    const owner = runWrapper(worker(ready, release, true), fresh);
    let root, lock, saved;
    t.after(async () => {
        if (saved && existsSync(saved)) { if (existsSync(lock)) unlinkSync(lock); renameSync(saved, lock); }
        writeFileSync(release, 'done'); await owner.done;
        if (root) assert.equal(existsSync(root), false, `Test root remains: ${root}`);
        rmSync(dir, { recursive: true });
    });
    await waitFor(ready);
    const env = JSON.parse(readFileSync(ready, 'utf8')); root = env.MINDCRAFT_CI_TMP_ROOT;
    lock = path.join(root, '.mindcraft-ci-lock'); saved = `${lock}.saved`;
    renameSync(lock, saved); writeFileSync(lock, '', { mode: 0o600 });
    const side = path.join(dir, 'started');
    const borrower = runWrapper(`require('fs').writeFileSync(${JSON.stringify(side)},'bad')`, env);
    assert.notEqual((await borrower.done).code, 0); assert.equal(existsSync(side), false);
    unlinkSync(lock); renameSync(saved, lock);
    writeFileSync(release, 'done');
    const ended = await owner.done; assert.equal(ended.code, 0, ended.stderr);
    assert.equal(existsSync(root), false);
});

for (const kind of ['both', 'neither', 'replacement']) test(`invalid lifecycle marker (${kind}) rejects a borrower`, { timeout: 15000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-marker-test-');
    const ready = path.join(dir, 'ready'), release = path.join(dir, 'release'), side = path.join(dir, 'started');
    const owner = runWrapper(worker(ready, release, true), fresh);
    let root, state, closing, saved;
    function restore() {
        if (saved && existsSync(saved)) {
            if (existsSync(state)) unlinkSync(state);
            renameSync(saved, state);
        }
        if (closing && existsSync(closing)) unlinkSync(closing);
    }
    t.after(async () => {
        restore(); writeFileSync(release, 'done'); await owner.done;
        if (root) assert.equal(existsSync(root), false, `Test root remains: ${root}`);
        rmSync(dir, { recursive: true });
    });
    await waitFor(ready);
    const env = JSON.parse(readFileSync(ready, 'utf8')); root = env.MINDCRAFT_CI_TMP_ROOT;
    state = path.join(root, '.mindcraft-ci-state'); closing = path.join(root, '.mindcraft-ci-closing'); saved = `${state}.saved`;
    if (kind === 'both') copyFileSync(state, closing);
    else {
        renameSync(state, saved);
        if (kind === 'replacement') writeFileSync(state, 'active\n', { mode: 0o600, flag: 'wx' });
    }
    const borrower = runWrapper(`require('fs').writeFileSync(${JSON.stringify(side)},'bad')`, env);
    assert.notEqual((await borrower.done).code, 0); assert.equal(existsSync(side), false);
    restore(); writeFileSync(release, 'done');
    const ended = await owner.done; assert.equal(ended.code, 0, ended.stderr);
    assert.equal(existsSync(root), false);
});

test('mount-safe opener refuses crossing an existing proc mount', () => {
    const program = `import errno,importlib.util,os\ns=importlib.util.spec_from_file_location('supervisor',${JSON.stringify(supervisor)});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\nf=os.open('/',os.O_RDONLY|os.O_DIRECTORY)\ntry:\n m.open_beneath(f,'proc',os.O_PATH)\n raise SystemExit('crossed mount')\nexcept OSError as e:\n assert e.errno == errno.EXDEV, e\nfinally: os.close(f)`;
    const result = spawnSync('python3', ['-B', '-c', program], { env: fresh, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('a transferred capability holds the owner lease until its recipient closes it', { timeout: 15000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-transfer-test-');
    const sock = path.join(dir, 'socket'), listening = path.join(dir, 'listening'), received = path.join(dir, 'received'), release = path.join(dir, 'release'), context = path.join(dir, 'context');
    const receiverCode = `import array,os,socket,time\ns=socket.socket(socket.AF_UNIX);s.bind(${JSON.stringify(sock)});s.listen(1);open(${JSON.stringify(listening)},'w').write('ready')\nc,_=s.accept();_,anc,_,_=c.recvmsg(1,socket.CMSG_SPACE(4));fds=array.array('i');fds.frombytes(anc[0][2][:4]);open(${JSON.stringify(received)},'w').write('ready')\nwhile not os.path.exists(${JSON.stringify(release)}): time.sleep(.02)\nos.close(fds[0]);c.close();s.close()`;
    const receiver = start('python3', ['-B', '-c', receiverCode], fresh);
    let owner, root;
    t.after(async () => {
        writeFileSync(release, 'done');
        if (receiver.child.exitCode === null && !owner) receiver.child.kill('SIGTERM');
        await Promise.all([receiver.done, ...(owner ? [owner.done] : [])]);
        if (root) assert.equal(existsSync(root), false, `Test root remains: ${root}`);
        rmSync(dir, { recursive: true });
    });
    await waitFor(listening);
    const sender = `import array,os,socket\nopen(${JSON.stringify(context)},'w').write(os.environ['MINDCRAFT_CI_TMP_ROOT'])\ns=socket.socket(socket.AF_UNIX);s.connect(${JSON.stringify(sock)});s.sendmsg([b'x'],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array('i',[9]))]);s.close()`;
    owner = start(process.execPath, [helper, '--', 'python3', '-B', '-c', sender], fresh);
    await waitFor(received); await waitFor(context); root = readFileSync(context, 'utf8');
    await delay(500); assert.equal(existsSync(root), true);
    writeFileSync(release, 'done');
    assert.equal((await receiver.done).code, 0);
    const ended = await owner.done; assert.equal(ended.code, 0, ended.stderr);
    assert.equal(existsSync(root), false);
});

test('a killed borrower supervisor leaves a durable recovery record', { timeout: 20000 }, async t => {
    const dir = mkdtempSync('/tmp/mindcraft-dead-lease-test-');
    const ready = path.join(dir, 'owner'), release = path.join(dir, 'release'), borrowerReady = path.join(dir, 'borrower'), borrowerRelease = path.join(dir, 'borrower-release'), watcherReady = path.join(dir, 'watcher'), killSupervisor = path.join(dir, 'kill-supervisor'), checked = path.join(dir, 'checked');
    const owner = runWrapper(worker(ready, release, true), fresh);
    let env, root, borrower, watcher;
    t.after(async () => {
        writeFileSync(release, 'done'); writeFileSync(borrowerRelease, 'done');
        await Promise.all([owner.done, ...(borrower ? [borrower.done] : []), ...(watcher ? [watcher.done] : [])]);
        if (root && existsSync(root)) {
            const result = recover(env);
            assert.equal(result.status, 0, `Uncertain test root preserved at ${root}: ${result.stderr}`);
        }
        if (root) assert.equal(existsSync(root), false);
        rmSync(dir, { recursive: true });
    });
    await waitFor(ready); env = JSON.parse(readFileSync(ready, 'utf8')); root = env.MINDCRAFT_CI_TMP_ROOT;
    const program = `const fs=require('fs'),cp=require('child_process');fs.writeFileSync(${JSON.stringify(borrowerReady)},String(process.pid));let killed=false;setInterval(()=>{if(!killed&&fs.existsSync(${JSON.stringify(killSupervisor)})){killed=true;process.kill(process.ppid,'SIGKILL');setTimeout(()=>{const r=cp.spawnSync(process.execPath,[${JSON.stringify(helper)},'--check'],{stdio:['ignore','ignore','ignore','ignore','ignore','ignore','ignore','ignore','ignore',9]});fs.writeFileSync(${JSON.stringify(checked)},String(r.status))},300)}if(fs.existsSync(${JSON.stringify(borrowerRelease)}))process.exit(0)},20);`;
    borrower = runWrapper(program, env);
    await waitFor(borrowerReady);
    const pid = Number(readFileSync(borrowerReady, 'utf8'));
    watcher = start('python3', ['-B', '-c', `import ctypes,select\nf=ctypes.CDLL(None,use_errno=True).pidfd_open(${pid},0);assert f>=0,ctypes.get_errno();open(${JSON.stringify(watcherReady)},'w').write('ready')\np=select.poll();p.register(f,select.POLLIN);assert p.poll(10000)`], fresh);
    try { await waitFor(watcherReady); } catch (error) { throw new Error(`${error.message}: ${JSON.stringify(await watcher.done)}`); }
    writeFileSync(killSupervisor, 'done');
    await waitFor(checked); assert.notEqual(readFileSync(checked, 'utf8'), '0');
    writeFileSync(release, 'done');
    const ended = await owner.done;
    assert.equal(ended.code, 1, ended.stderr);
    assert.match(ended.stderr, /uncertain borrower supervision/);
    assert.equal(existsSync(root), true);
    writeFileSync(borrowerRelease, 'done');
    assert.equal((await watcher.done).code, 0);
    assert.notEqual((await borrower.done).code, 0);
    const records = readdirSync(path.join(root, '.mindcraft-ci-leases'));
    assert.equal(records.length, 1);
    assert.match(records[0], /^[0-9a-f]{64}$/);
    // This synthetic borrower launched no descendant. Its pidfd is
    // readable, so the one record can be resolved explicitly for this fixture.
    unlinkSync(path.join(root, '.mindcraft-ci-leases', records[0]));
    const result = recover(env); assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(root), false);
});
