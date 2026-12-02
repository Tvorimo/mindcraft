#!/usr/bin/env node
// The creator owns cleanup; a Linux subreaper proves descendant completion.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { setImmediate as yieldToSignals } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const markerName = '.mindcraft-ci-marker';
const supervisorScript = fileURLToPath(new URL('./temp_root_supervisor.py', import.meta.url));
const rootKey = 'MINDCRAFT_CI_TMP_ROOT', markerKey = 'MINDCRAFT_CI_TMP_MARKER';

function validate(root, marker) {
    if (!root || path.dirname(root) !== '/tmp' || path.resolve(root) !== root || !/^[0-9a-f]{64}$/.test(marker || '')) throw new Error('Invalid inherited CI temporary context');
    const stat = lstatSync(root), canonical = realpathSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o022) || canonical !== root) throw new Error('Unsafe CI temporary root');
    const file = path.join(root, markerName), meta = lstatSync(file);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.uid !== stat.uid || (meta.mode & 0o077) || readFileSync(file, 'utf8') !== marker) throw new Error('Invalid CI temporary marker');
    const lock = lstatSync(path.join(root, '.mindcraft-ci-lock'));
    let state;
    try { state = lstatSync(path.join(root, '.mindcraft-ci-state')); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        state = lstatSync(path.join(root, '.mindcraft-ci-closing'));
    }
    const leases = lstatSync(path.join(root, '.mindcraft-ci-leases'));
    if (!lock.isFile() || lock.isSymbolicLink() || lock.uid !== stat.uid || (lock.mode & 0o077) || !state.isFile() || state.isSymbolicLink() || state.uid !== stat.uid || (state.mode & 0o077) || !leases.isDirectory() || leases.isSymbolicLink() || leases.uid !== stat.uid || (leases.mode & 0o077)) throw new Error('Invalid CI lifecycle identity');
    return { dev: stat.dev, ino: stat.ino, uid: stat.uid, canonical, marker, markerDev: meta.dev, markerIno: meta.ino, lockDev: lock.dev, lockIno: lock.ino, stateDev: state.dev, stateIno: state.ino, leasesDev: leases.dev, leasesIno: leases.ino };
}

function verifyInherited(identity) {
    if (JSON.stringify(identity) !== process.env.MINDCRAFT_CI_TMP_IDENTITY) throw new Error('Invalid inherited CI temporary identity');
}

function validateEnvironment(root) {
    for (const key of ['TMPDIR', 'TMP', 'TEMP', 'HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
        const dir = process.env[key];
        if (!dir || !dir.startsWith(`${root}/`) || path.resolve(dir) !== dir || realpathSync(dir) !== dir) throw new Error(`Unsafe CI environment: ${key}`);
        const stat = lstatSync(dir);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error(`Unsafe CI environment: ${key}`);
    }
}

async function main() {
    if (process.platform !== 'linux' || typeof process.getuid !== 'function') throw new Error('CI temporary supervision requires Linux');
    const args = process.argv.slice(2);
    if (args[0] === '--check') {
        verifyInherited(validate(process.env[rootKey], process.env[markerKey])); validateEnvironment(process.env[rootKey]);
        const check = spawnSync('python3', ['-B', supervisorScript, '--check-lease'], { stdio: ['ignore', 'ignore', 'inherit', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 9] });
        if (check.status !== 0) throw new Error('No active CI temporary lease');
        return;
    }
    if (args[0] === '--') args.shift();
    if (!args.length) throw new Error('Usage: run_with_temp_root.mjs -- command [args...]');
    let root = process.env[rootKey], marker = process.env[markerKey], owned = false, identity, created;
    let status = 1, supervisor, reported, interrupted, safe = true;
    // Keep these listeners through process exit, including asynchronous cleanup and
    // error paths. Node delivers signal events only after returning to the loop.
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => {
            interrupted ||= signal;
            process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
            if (supervisor?.stdin?.writable) supervisor.stdin.write(`${signal}\n`, () => {});
        });
    }
    try {
        if ([rootKey, markerKey, 'MINDCRAFT_CI_TMP_IDENTITY'].some(key => process.env[key] !== undefined)) {
            identity = validate(root, marker); verifyInherited(identity);
        }
        else {
            root = mkdtempSync('/tmp/mindcraft-ci-');
            owned = true;
            created = lstatSync(root);
            chmodSync(root, 0o700);
            marker = randomBytes(32).toString('hex');
            writeFileSync(path.join(root, markerName), marker, { mode: 0o600, flag: 'wx' });
            writeFileSync(path.join(root, '.mindcraft-ci-lock'), '', { mode: 0o600, flag: 'wx' });
            writeFileSync(path.join(root, '.mindcraft-ci-state'), 'active\n', { mode: 0o600, flag: 'wx' });
            mkdirSync(path.join(root, '.mindcraft-ci-leases'), { mode: 0o700 });
            identity = validate(root, marker);
        }
        const env = { ...process.env, [rootKey]: root, [markerKey]: marker, MINDCRAFT_CI_TMP_IDENTITY: JSON.stringify(identity) };
        if (owned) {
            if (process.env.HOME !== undefined) env.MINDCRAFT_CI_CALLER_HOME = process.env.HOME;
            if (process.env.XDG_CONFIG_HOME !== undefined) env.MINDCRAFT_CI_CALLER_XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
        }
        for (const [key, name] of Object.entries({ TMPDIR: 'tmp', TMP: 'tmp', TEMP: 'tmp', HOME: 'home', XDG_CACHE_HOME: 'cache', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data' })) {
            env[key] = path.join(root, name);
            if (owned) {
                mkdirSync(env[key], { recursive: true, mode: 0o700 });
                const dir = lstatSync(env[key]);
                if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== identity.uid || (dir.mode & 0o022)) throw new Error(`Unsafe CI context directory: ${env[key]}`);
            }
        }
        // Give signals raised during synchronous setup an opportunity to run.
        await yieldToSignals();
        if (interrupted) return;
        safe = false;
        supervisor = spawn('python3', [supervisorScript, ...args], { env, detached: true, stdio: ['pipe', 'inherit', 'inherit', 'pipe', 'inherit'] });
        let report = '', ready = false;
        supervisor.stdio[3].setEncoding('utf8');
        supervisor.stdio[3].on('data', data => {
            report += data;
            if (!ready && report.startsWith('READY\n')) {
                ready = true;
                report = report.slice('READY\n'.length);
                // Readiness arrives in an I/O turn after spawn. Yield again so
                // queued signal events can cancel before we authorize launch.
                setImmediate(() => {
                    if (supervisor?.stdin?.writable) supervisor.stdin.write(`${interrupted || 'START'}\n`, () => {});
                });
            }
        });
        supervisor.stdin.on('error', () => {});
        let spawnError;
        supervisor.on('error', error => { spawnError = error; });
        if (interrupted && supervisor.stdin.writable) supervisor.stdin.write(`${interrupted}\n`, () => {});
        const ended = await new Promise(resolve => supervisor.on('close', (code, signal) => resolve({ code, signal })));
        try { reported = JSON.parse(report); } catch { /* Missing or incomplete report is unsafe. */ }
        if (!reported || ended.code !== 0 || !reported.safe) {
            safe = Boolean(spawnError && supervisor.pid === undefined);
            console.error(`CI supervisor failed${safe ? '' : '; descendants may remain'}: ${reported?.error || spawnError?.message || ended.signal || ended.code}`);
        } else safe = true;
        if (reported?.error) console.error(`CI child could not start: ${reported.error}`);
        status = reported?.signal ? 128 + (reported.signalNumber || os.constants.signals[reported.signal] || 1) : reported?.code ?? 1;
        if (!safe && status === 0) status = 1;
        supervisor = undefined;
    } catch (error) {
        console.error(`CI temporary context: ${error.message}`);
    } finally {
        // An exception during synchronous setup can also leave a signal queued.
        await yieldToSignals();
        if (owned) {
            let preserved = false;
            try {
                if (!identity) {
                    const now = lstatSync(root);
                    if (created && now.isDirectory() && now.dev === created.dev && now.ino === created.ino && readdirSync(root).length === 0) rmdirSync(root);
                    else { preserved = true; console.error(`CI temporary cleanup refused after setup failure: ${root}`); }
                } else {
                    const current = safe ? validate(root, marker) : null;
                    if (!current || JSON.stringify(current) !== JSON.stringify(identity)) {
                        preserved = true;
                        console.error(`CI temporary cleanup refused for ${root}: process group or root identity is unsafe`);
                        if (status === 0) status = 1;
                    } else {
                        const cleanup = spawnSync('python3', ['-B', supervisorScript, '--cleanup'], {
                            env: { ...process.env, [rootKey]: root, [markerKey]: marker, MINDCRAFT_CI_TMP_IDENTITY: JSON.stringify(identity) }, stdio: 'inherit',
                        });
                        let remains = true;
                        try { lstatSync(root); } catch (error) { if (error.code === 'ENOENT') remains = false; else console.error(`Cannot verify temporary root removal: ${error.message}`); }
                        if (cleanup.status !== 0 || remains) {
                            preserved = true;
                            console.error(`CI temporary cleanup refused for ${root}: cleanup safety checks failed`);
                            if (status === 0) status = 1;
                        }
                    }
                }
            } catch (error) {
                preserved = true;
                console.error(`CI temporary cleanup failed for ${root}: ${error.message}`);
                if (status === 0) status = 1;
            }
            if (preserved && identity) {
                console.error(`CI recovery context (preserve until borrowers, descendants and mounts are verified): ${JSON.stringify({ root, marker, identity })}`);
                console.error(`Recovery: see ci/README.md; retained root ${root}`);
            }
        }
        // Cleanup itself is synchronous and may have queued another signal.
        await yieldToSignals();
        process.exitCode = interrupted ? (interrupted === 'SIGINT' ? 130 : 143) : status;
    }
}

main().catch(error => { console.error(`CI temporary context: ${error.message}`); process.exitCode = 1; });
