import assert from 'node:assert/strict';
import test from 'node:test';
import { createSchematicSiteMemory } from '../../src/agent/library/schematic/site-memory.js';

const sourceIdentity = Object.freeze({ catalogueGeneration: 4 });
const attemptIdentity = Object.freeze({ scan: 9 });
const sessionGeneration = Object.freeze({ session: 2 });
const identity = Object.freeze({ pack: 'pack1', name: '04_pagoda', release: 'r1', format: 'schem',
    orientation: 'east', worldKey: 'server:overworld', sourceIdentity, attemptIdentity, sessionGeneration });
const candidate = (index, more = {}) => ({ index, origin: { x: 100 + index, y: 64, z: -20 },
    recommendedMode: 'clearing', summary: `Clear ${index} grass blocks`, stats: { tier: 3, reads: index * 4 }, ...more });

function publish(memory, candidates = [candidate(1), candidate(2)]) {
    const attempt = memory.beginDiscovery(identity);
    return memory.publishDiscovery(attempt, { candidates }, { createdAt: 1000 });
}

test('publishes the exact bounded public shape and keeps evaluation guards private', () => {
    const memory = createSchematicSiteMemory({ now: () => 1000 });
    const snapshots = Object.freeze([Object.freeze({ position: Object.freeze({ x: 101, y: 64, z: -20 }), name: 'air', stateId: 0 })]);
    const record = memory.publishDiscovery(memory.beginDiscovery(identity), {
        candidates: [candidate(1, { evaluation: { site: { attemptIdentity, snapshots } }, warnings: ['private/excluded'] })],
    });

    assert.deepEqual(Object.keys(record), ['pack', 'name', 'release', 'format', 'orientation', 'createdAt', 'worldKey', 'candidates']);
    assert.deepEqual(Object.keys(record.candidates[0]), ['index', 'origin', 'recommendedMode', 'summary', 'stats']);
    assert.deepEqual(record.candidates[0].origin, { x: 101, y: 64, z: -20 });
    assert.equal(record.candidates[0].warnings, undefined);
    assert.deepEqual(memory.lookupOption(1, identity), record.candidates[0]);
    assert.equal(JSON.stringify(record).includes('attemptIdentity'), false);
    assert.equal(JSON.stringify(record).includes('snapshots'), false);
});

test('keeps only five one-based options and rejects missing/out-of-range selections', () => {
    const memory = createSchematicSiteMemory();
    const record = publish(memory, Array.from({ length: 5 }, (_, index) => candidate(index + 1)));
    assert.equal(record.candidates.length, 5);
    assert.deepEqual(record.candidates.map(({ index }) => index), [1, 2, 3, 4, 5]);
    assert.throws(() => memory.lookupOption(0, identity), { code: 'SCHEMATIC_SITE_MEMORY_OUT_OF_RANGE' });
    assert.throws(() => memory.lookupOption(6, identity), { code: 'SCHEMATIC_SITE_MEMORY_OUT_OF_RANGE' });
    assert.throws(() => memory.lookupOption(1, { ...identity, worldKey: 'other-world' }), { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false, 'identity mismatch invalidates all remembered options');

    const empty = createSchematicSiteMemory();
    assert.throws(() => empty.lookupOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });
});

test('replacement discovery invalidates the old list before scanning and publishes atomically', () => {
    const memory = createSchematicSiteMemory();
    const first = publish(memory);
    const replacement = memory.beginDiscovery(identity);
    assert.equal(memory.getRecord(identity), null);
    assert.throws(() => memory.lookupOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });
    assert.throws(() => memory.publishDiscovery(replacement, { candidates: [candidate(1), candidate(3)] }),
        /one-based/, 'invalid candidate lists cannot partially replace state');
    assert.equal(memory.getRecord(identity), null);

    const next = memory.beginDiscovery(identity);
    const complete = memory.publishDiscovery(next, { candidates: [candidate(1)] });
    assert.equal(complete.candidates.length, 1);
    assert.notEqual(complete, first);
});

test('bounded truncation may publish completed options but cancellation and invalidation cannot', () => {
    const memory = createSchematicSiteMemory();
    const partialAttempt = memory.beginDiscovery(identity);
    const partial = memory.publishDiscovery(partialAttempt, {
        complete: false, truncation: { reason: 'read_budget' }, candidates: [candidate(1)],
    });
    assert.equal(partial.candidates.length, 1);

    const cancelledAttempt = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(cancelledAttempt, { cancelled: true, candidates: [candidate(1)] }), false);
    assert.equal(memory.getRecord(identity), null);
    const invalidatedAttempt = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(invalidatedAttempt, { invalidated: true, candidates: [candidate(1)] }), false);
    assert.equal(memory.hasRecord(), false);
});

test('rejects contradictory selector, orientation, coordinate, and policy overrides without consuming', () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1)]);
    const conflicts = [
        { selector: 'another-pack/04_pagoda' },
        { orientation: 'north' },
        { coordinates: { x: 0, y: 64, z: 0 } },
        { policy: 'destructive' },
        { recommendedMode: 'destructive' },
    ];
    for (const overrides of conflicts) {
        assert.throws(() => memory.lookupOption(1, identity, { overrides }), { code: 'SCHEMATIC_SITE_MEMORY_CONFLICT' });
        assert.equal(memory.hasRecord(), true, 'a contradictory request must not consume a valid option');
    }
});

test('stale snapshots and changed source, attempt, session, world, or orientation fail closed', () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1, { snapshot: { attemptIdentity, snapshots: [{ name: 'air' }] } })]);
    assert.throws(() => memory.lookupOption(1, identity, { validateSnapshot: () => false }),
        { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false);

    publish(memory, [candidate(1, { snapshot: { plan: { origin: { x: 101, y: 64, z: -20 } }, snapshots: [{ name: 'air' }] } })]);
    assert.throws(() => memory.consumeOption(1, identity, { validateSnapshot: () => false }),
        { code: 'SCHEMATIC_SITE_MEMORY_STALE' }, 'a stale option is refused at consumption as well as lookup');
    assert.equal(memory.hasRecord(), false, 'failed stale revalidation consumes and invalidates the selectable list');

    const changes = [
        { sourceIdentity: {} }, { attemptIdentity: {} }, { sessionGeneration: {} },
        { worldKey: 'server:nether' }, { orientation: 'south' },
    ];
    for (const change of changes) {
        publish(memory, [candidate(1)]);
        assert.equal(memory.invalidateIfIdentityChanged({ ...identity, ...change }), true);
        assert.equal(memory.hasRecord(), false);
    }
});

test('snapshot evidence is independently cloned and deeply frozen through validation and consumption', () => {
    for (const fromEvaluation of [false, true]) {
        const memory = createSchematicSiteMemory();
        const evidence = { plan: { cells: [{ properties: { facing: 'north' } }] },
            snapshots: [{ position: { x: 101, y: 64, z: -20 }, tags: ['natural'] }],
            footing: { name: 'stone' }, footingPosition: { x: 101, y: 63, z: -20 } };
        const original = structuredClone(evidence);
        const input = fromEvaluation ? { evaluation: { site: { ...evidence, attemptIdentity } } } : { snapshot: evidence };
        publish(memory, [candidate(1, input)]);

        evidence.plan.cells[0].properties.facing = 'south';
        evidence.snapshots[0].position.x = 999;
        evidence.snapshots[0].tags.push('changed');
        evidence.footing.name = 'air';
        evidence.footingPosition.y = 0;
        const validateSnapshot = (_candidate, snapshot) => {
            assert.deepEqual(snapshot, original);
            assert.notEqual(snapshot, evidence);
            assert.equal(Object.isFrozen(snapshot), true);
            assert.equal(Object.isFrozen(snapshot.plan.cells[0].properties), true);
            assert.equal(Object.isFrozen(snapshot.snapshots[0].tags), true);
            assert.throws(() => { snapshot.snapshots[0].position.x = 0; }, TypeError);
            return true;
        };
        memory.lookupOption(1, identity, { validateSnapshot });
        const selected = memory.consumeOption(1, identity, { validateSnapshot });
        assert.deepEqual(selected.guard.snapshots, original);
        assert.equal(selected.guard.attemptIdentity, attemptIdentity);
        assert.throws(() => { selected.guard.snapshots.plan.cells[0].properties.facing = 'west'; }, TypeError);
        evidence.plan.cells[0].properties.facing = 'east';
        assert.deepEqual(selected.guard.snapshots, original);
    }
});

test('evaluation retains an opaque live-world attempt identity separately from copied evidence', () => {
    const memory = createSchematicSiteMemory();
    const world = {};
    world.self = world;
    const token = Object.freeze({ world });
    const identityWithoutAttempt = { ...identity };
    delete identityWithoutAttempt.attemptIdentity;
    const snapshots = [{ position: { x: 101, y: 64, z: -20 }, name: 'air', boundingBox: undefined }];
    const attempt = memory.beginDiscovery(identityWithoutAttempt);
    memory.publishDiscovery(attempt, { candidates: [candidate(1, { evaluation: { site: { attemptIdentity: token, snapshots } } })] });
    snapshots[0].name = 'stone';
    const selected = memory.consumeOption(1, identityWithoutAttempt);
    assert.equal(selected.guard.attemptIdentity, token);
    assert.equal(selected.guard.snapshots.snapshots[0].name, 'air');
    assert.equal(Object.isFrozen(selected.guard.snapshots.snapshots[0]), true);
    assert.equal(Object.isFrozen(world), false);
});

test('identity change invalidates an in-flight discovery and prevents late publication', () => {
    const memory = createSchematicSiteMemory();
    assert.equal(memory.invalidateIfIdentityChanged(identity), false);
    for (const change of [{ sourceIdentity: {} }, { attemptIdentity: {} }, { sessionGeneration: {} },
        { worldKey: 'server:nether' }, { orientation: 'south' }]) {
        const attempt = memory.beginDiscovery(identity);
        assert.equal(memory.invalidateIfIdentityChanged(identity), false);
        assert.equal(memory.invalidateIfIdentityChanged({ ...identity, ...change }), true);
        assert.equal(memory.publishDiscovery(attempt, { candidates: [candidate(1)] }), false);
        assert.equal(memory.hasRecord(), false);
        const replacement = memory.beginDiscovery(identity);
        assert.equal(memory.publishDiscovery(attempt, { candidates: [candidate(1)] }), false);
        assert.equal(memory.publishDiscovery(replacement, { candidates: [candidate(1)] }).candidates.length, 1);
    }
});

test('identity change during candidate normalization also prevents publication', () => {
    const memory = createSchematicSiteMemory();
    const attempt = memory.beginDiscovery(identity);
    const item = candidate(1);
    Object.defineProperty(item, 'summary', { enumerable: true, get() {
        assert.equal(memory.invalidateIfIdentityChanged({ ...identity, worldKey: 'server:nether' }), true);
        return 'A site';
    } });
    assert.equal(memory.publishDiscovery(attempt, { candidates: [item] }), false);
    assert.equal(memory.hasRecord(), false);
});

test('consumption captures private guards and clears reusable selection; lifecycle APIs invalidate', () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1, { snapshot: { cells: [{ name: 'air' }] } })]);
    const selected = memory.consumeOption(1, identity, { validateSnapshot: () => true });
    assert.deepEqual(selected.candidate, candidate(1));
    assert.equal(selected.guard.sourceIdentity, sourceIdentity);
    assert.equal(selected.guard.attemptIdentity, attemptIdentity);
    assert.deepEqual(selected.guard.snapshots, { cells: [{ name: 'air' }] });
    assert.equal(memory.hasRecord(), false);
    assert.throws(() => memory.consumeOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });

    for (const invalidate of ['invalidateForBuild', 'invalidateForStop', 'invalidateForCancellation',
        'invalidateForSourceReload', 'invalidateForWorldChange', 'invalidateForOrientationChange', 'invalidateForSessionLoss']) {
        publish(memory);
        memory[invalidate]();
        assert.equal(memory.hasRecord(), false, `${invalidate} clears session candidates`);
    }
});

test('candidate memory is independent of durable operation journal files and rejects oversized lists', () => {
    const memory = createSchematicSiteMemory();
    const attempt = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(attempt, {
        candidates: Array.from({ length: 6 }, (_, index) => candidate(index + 1)),
    }), false);
    assert.equal(memory.hasRecord(), false);
    assert.equal(Object.keys(memory).some((key) => /journal|filesystem|path/i.test(key)), false);
});
