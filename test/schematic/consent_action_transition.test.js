import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers';
import { ActionManager } from '../../src/agent/action_manager.js';
import {
    consumeSchematicTransitionInterrupt, invalidatePendingSchematicConsent,
    setPendingSchematicCancellation,
} from '../../src/agent/schematic_consent_cancellation.js';

function makeAgent() {
    const agent = {
        bot: { interrupt_code: false, output: '', emit() {} },
        self_prompter: { isActive: () => false },
        isIdle() { return !this.actions.executing; },
        clearBotLogs() { this.bot.interrupt_code = false; this.bot.output = ''; },
        requestInterrupt(permit) {
            if (!consumeSchematicTransitionInterrupt(this, permit)) setPendingSchematicCancellation(this, null);
            this.bot.interrupt_code = true;
            this.onInterrupt?.();
        },
        cleanKill() { assert.fail('unexpected stop timeout'); },
    };
    agent.actions = new ActionManager(agent);
    return agent;
}

function register(agent, onCancel = () => {}) {
    return setPendingSchematicCancellation(agent, onCancel);
}
function run(agent, handle, fn = () => {}, guard = () => true) {
    return agent.actions.runSchematicConsentAction(handle, 'action:approved', fn, guard, { timeout: 0 });
}
const tick = () => new Promise(resolve => setImmediate(resolve));

// The tests deliberately use only a cancellation handle, not a builder grant.
test('claim is synchronous, identity-bound, one-use, and independent of normal actions', async () => {
    const agent = makeAgent();
    const other = makeAgent();
    let entries = 0;
    const handle = register(agent);
    assert.equal((await run(other, handle)).success, false);
    assert.equal((await run(agent, {})).success, false);
    const first = run(agent, handle, () => { entries++; });
    const duplicate = run(agent, handle, () => { entries++; });
    assert.equal((await duplicate).success, false);
    assert.equal((await first).success, true);
    assert.equal((await run(agent, handle)).success, false);
    assert.equal(entries, 1);
    let cancelled = 0;
    register(agent, () => { cancelled++; });
    await agent.actions.runAction('action:ordinary', () => {}, { timeout: 0 });
    assert.equal(cancelled, 1);
});

test('own cleanup and interrupts preserve the claimed scope; permits are one-use', async () => {
    const agent = makeAgent();
    let cancelled = 0;
    let managedCancelled = 0;
    agent.actions.registerResume('old', () => {}, { cancelOnReplacement: true, onCancel: () => { managedCancelled++; } });
    agent.actions.executing = true;
    agent.onInterrupt = () => { agent.actions.executing = false; };
    const handle = register(agent, () => { cancelled++; });
    let entries = 0;
    const result = await run(agent, handle, () => { entries++; });
    assert.equal(result.success, true);
    assert.equal(managedCancelled, 1);
    assert.equal(cancelled, 0);
    assert.equal(entries, 1);
});

test('external cancellation while startup is suspended prevents entry', async t => {
    for (const kind of ['stop', 'replacement', 'resume cancellation', 'interrupt', 'death', 'reconnect']) {
        await t.test(kind, async () => {
            const agent = makeAgent();
            let cancelled = 0;
            let entries = 0;
            const handle = register(agent, () => { cancelled++; });
            const pending = run(agent, handle, () => { entries++; });
            let other;
            if (kind === 'stop') other = agent.actions.stop();
            if (kind === 'replacement') other = agent.actions.runAction('action:replacement', () => {}, { timeout: 0 });
            if (kind === 'resume cancellation') agent.actions.cancelResume();
            if (kind === 'interrupt') agent.requestInterrupt();
            // These are the lifecycle clear operations used by the agent, with
            // death additionally cancelling resume and stopping.
            if (kind === 'death') { setPendingSchematicCancellation(agent, null); agent.actions.cancelResume(); other = agent.actions.stop(); }
            if (kind === 'reconnect') setPendingSchematicCancellation(agent, null);
            assert.equal((await pending).success, false);
            if (other) await other;
            assert.equal(entries, 0);
            assert.equal((await run(agent, handle)).success, false);
            if (['stop', 'replacement', 'resume cancellation'].includes(kind)) assert.equal(cancelled, 1);
        });
    }
});

test('external stop during an actual interrupt wait cannot enter', async () => {
    const agent = makeAgent();
    agent.actions.executing = true;
    let entries = 0;
    let cancelled = 0;
    const handle = register(agent, () => { cancelled++; });
    const pending = run(agent, handle, () => { entries++; });
    assert.equal(agent.bot.interrupt_code, true);
    const stop = agent.actions.stop();
    agent.actions.executing = false;
    await stop;
    assert.equal((await pending).success, false);
    assert.equal(cancelled, 1);
    assert.equal(entries, 0);
});

test('guard is synchronous, strict, and checked immediately before entry', async t => {
    for (const kind of ['world', 'dimension', 'expiry', 'async guard', 'throw', 'reentrant stop', 'reentrant interrupt']) {
        await t.test(kind, async () => {
            const agent = makeAgent();
            let entries = 0;
            let cancelled = 0;
            const scope = { world: {}, dimension: 'overworld', live: true };
            const originalWorld = scope.world;
            const handle = register(agent, () => { cancelled++; });
            const guard = () => {
                if (kind === 'reentrant stop') agent.actions.stop();
                if (kind === 'reentrant interrupt') agent.requestInterrupt();
                if (kind === 'throw') throw new Error('bad guard');
                if (kind === 'async guard') return Promise.resolve(true);
                return scope.world === originalWorld && scope.dimension === 'overworld' && scope.live;
            };
            const pending = run(agent, handle, () => { entries++; }, guard);
            if (kind === 'world') scope.world = {};
            if (kind === 'dimension') scope.dimension = 'nether';
            if (kind === 'expiry') scope.live = false;
            assert.equal((await pending).success, false);
            assert.equal(entries, 0);
            if (!['reentrant interrupt'].includes(kind)) assert.equal(cancelled, 1);
            assert.equal((await run(agent, handle)).success, false);
        });
    }
});

test('reentrant managed cancellation and old transition cannot delete a newer scope', async () => {
    const agent = makeAgent();
    let newHandle;
    let newCancelled = 0;
    agent.actions.registerResume('old', () => {}, { cancelOnReplacement: true, onCancel: () => {
        newHandle = register(agent, () => { newCancelled++; });
    } });
    const oldHandle = register(agent);
    const old = run(agent, oldHandle, () => assert.fail('old action entered'));
    assert.equal((await old).success, false);
    assert.equal(newCancelled, 0);
    assert.equal((await run(agent, newHandle)).success, true);
});

test('a later startup supersedes old waiters without concurrent entry or scope deletion', async () => {
    const agent = makeAgent();
    let release;
    let oldStarted;
    const running = agent.actions.runAction('action:running', () => new Promise(resolve => {
        release = resolve;
        oldStarted = true;
    }), { timeout: 0 });
    await tick();
    assert.equal(oldStarted, true);
    let staleEntered = false;
    const stale = agent.actions.runAction('action:stale', () => { staleEntered = true; }, { timeout: 0 });
    const handle = register(agent);
    let approvedEntered = false;
    const approved = run(agent, handle, () => { approvedEntered = true; });
    release();
    await running;
    assert.equal((await stale).success, false);
    assert.equal((await approved).success, true);
    assert.equal(staleEntered, false);
    assert.equal(approvedEntered, true);
});

test('a new registration invalidates an old claim without old cleanup cancelling it', async () => {
    const agent = makeAgent();
    const old = register(agent);
    const pending = run(agent, old, () => assert.fail('stale scope entered'));
    let cancelled = 0;
    const next = register(agent, () => { cancelled++; });
    assert.equal((await pending).success, false);
    assert.equal(cancelled, 0);
    assert.equal((await run(agent, next)).success, true);
});

test('explicit invalidation callback may register a new scope reentrantly', async () => {
    const agent = makeAgent();
    let next;
    const old = register(agent, () => { next = register(agent); });
    const pending = run(agent, old, () => assert.fail('invalidated scope entered'));
    invalidatePendingSchematicConsent(agent);
    assert.equal((await pending).success, false);
    assert.equal((await run(agent, next)).success, true);
});

test('reentrant replacement during guard does not start the old action', async () => {
    const agent = makeAgent();
    const handle = register(agent);
    let replacement;
    let replacementEntries = 0;
    const pending = run(agent, handle, () => assert.fail('old action entered'), () => {
        replacement = agent.actions.runAction('action:replacement', () => { replacementEntries++; }, { timeout: 0 });
        return true;
    });
    assert.equal((await pending).success, false);
    assert.equal((await replacement).success, true);
    assert.equal(replacementEntries, 1);
});

test('stale resume startup does not clear a newer active action or cancel its scope', async () => {
    const agent = makeAgent();
    let release;
    agent.actions.registerResume('resume:old', () => {}, { cancelOnSuccess: true });
    const pendingResume = agent.actions.resumeAction();
    const handle = register(agent);
    const next = run(agent, handle, () => new Promise(resolve => { release = resolve; }));
    assert.equal((await pendingResume).success, false);
    await tick();
    assert.equal(agent.actions.currentActionLabel, 'action:approved');
    release();
    assert.equal((await next).success, true);
});

test('an interrupted action rejection does not cancel a waiting replacement or its scope', async () => {
    const agent = makeAgent();
    let rejectActive;
    const active = agent.actions.runAction('action:active', () => new Promise((_, reject) => {
        rejectActive = reject;
    }), { timeout: 0 });
    await tick();
    agent.onInterrupt = () => rejectActive(new Error('interrupted'));
    let replaced = 0;
    const handle = register(agent);
    const replacement = run(agent, handle, () => { replaced++; });
    assert.equal((await active).success, false);
    assert.equal((await replacement).success, true);
    assert.equal(replaced, 1);
});

test('post-entry invalidation notifies once but cannot force a non-cooperative promise to settle', async () => {
    const agent = makeAgent();
    let release, cancelled = 0, settled = false;
    const handle = register(agent, () => { cancelled++; });
    const pending = run(agent, handle, () => new Promise(resolve => { release = resolve; }));
    pending.then(() => { settled = true; });
    await tick();
    assert.equal(agent.actions.executing, true);
    invalidatePendingSchematicConsent(agent);
    invalidatePendingSchematicConsent(agent);
    await tick();
    assert.equal(cancelled, 1);
    assert.equal(settled, false);
    assert.equal(agent.actions.executing, true);
    release();
    const result = await pending;
    assert.equal(result.success, false);
    assert.equal(result.interrupted, true);
    assert.equal(agent.actions.executing, false);
});

test('post-entry cooperative cancellation reaches the owner for stop, replacement and interrupts', async t => {
    for (const kind of ['stop', 'replacement', 'resume cancellation', 'interrupt', 'new registration']) {
        await t.test(kind, async () => {
            const agent = makeAgent();
            let release, cancelled = 0, replacement;
            const handle = register(agent, () => { cancelled++; release(); });
            const pending = run(agent, handle, () => new Promise(resolve => { release = resolve; }));
            await tick();
            assert.equal(agent.actions.executing, true);
            if (kind === 'stop') replacement = agent.actions.stop();
            if (kind === 'replacement') replacement = agent.actions.runAction('action:other', () => {}, { timeout: 0 });
            if (kind === 'resume cancellation') agent.actions.cancelResume();
            if (kind === 'interrupt') agent.requestInterrupt();
            if (kind === 'new registration') register(agent);
            const result = await pending;
            if (replacement) await replacement;
            assert.equal(cancelled, 1);
            assert.equal(result.success, false);
            assert.equal(result.interrupted, true);
        });
    }
});

test('completion disarms only its own registration and never notifies a completed owner', async () => {
    const agent = makeAgent();
    let cancelled = 0;
    const handle = register(agent, () => { cancelled++; });
    assert.equal((await run(agent, handle)).success, true);
    invalidatePendingSchematicConsent(agent);
    assert.equal(cancelled, 0);

    let release, next, nextCancelled = 0;
    const old = register(agent, () => { next = register(agent, () => { nextCancelled++; }); });
    const pending = run(agent, old, () => new Promise(resolve => { release = resolve; }));
    await tick();
    invalidatePendingSchematicConsent(agent);
    release();
    assert.equal((await pending).success, false);
    assert.equal(nextCancelled, 0);
    assert.equal((await run(agent, next)).success, true);
    assert.equal(nextCancelled, 0);
});

test('a stop interrupt cannot erase a scope registered reentrantly by the cancelled owner', async () => {
    const agent = makeAgent();
    let release, next, nextCancelled = 0;
    const handle = register(agent, () => { next = register(agent, () => { nextCancelled++; }); release(); });
    const pending = run(agent, handle, () => new Promise(resolve => { release = resolve; }));
    await tick();
    const stop = agent.actions.stop();
    assert.equal((await pending).success, false);
    await stop;
    assert.equal(nextCancelled, 0);
    assert.equal((await run(agent, next)).success, true);
});

test('rejected old in-flight work cannot cancel a reentrantly registered scope', async () => {
    const agent = makeAgent();
    let reject, next, nextCancelled = 0;
    const old = register(agent, () => {
        next = register(agent, () => { nextCancelled++; });
        reject(new Error('cooperatively cancelled'));
    });
    const pending = run(agent, old, () => new Promise((_, fail) => { reject = fail; }));
    await tick();
    invalidatePendingSchematicConsent(agent);
    assert.equal((await pending).success, false);
    assert.equal(nextCancelled, 0);
    assert.equal((await run(agent, next)).success, true);
});

test('replacement registration preserves a scope installed reentrantly by the old owner', async () => {
    const agent = makeAgent();
    let next, cancelled = 0;
    register(agent, () => { next = register(agent, () => { cancelled++; }); });
    const stale = register(agent);
    assert.equal(stale, null);
    assert.equal(cancelled, 0);
    assert.equal((await run(agent, next)).success, true);
});

test('idle reentrancy after settlement does not cancel the completed owner', async () => {
    const agent = makeAgent();
    let cancelled = 0, replacement;
    agent.bot.emit = event => {
        if (event === 'idle' && !replacement) {
            replacement = agent.actions.runAction('action:next', () => {}, { timeout: 0 });
        }
    };
    const handle = register(agent, () => { cancelled++; });
    assert.equal((await run(agent, handle)).success, true);
    assert.equal((await replacement).success, true);
    assert.equal(cancelled, 0);
});

test('rejected action disarms its owner before idle reentrancy', async () => {
    const agent = makeAgent();
    let cancelled = 0, replacement;
    agent.bot.emit = event => {
        if (event === 'idle' && !replacement) {
            replacement = agent.actions.runAction('action:next', () => {}, { timeout: 0 });
        }
    };
    const handle = register(agent, () => { cancelled++; });
    assert.equal((await run(agent, handle, () => { throw new Error('action failed'); })).success, false);
    assert.equal((await replacement).success, true);
    assert.equal(cancelled, 0);
});
