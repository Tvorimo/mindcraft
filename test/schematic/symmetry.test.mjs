import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { analyzeSymmetry } from '../../src/agent/library/schematic/symmetry.js';

function createFixtureRegistry() {
    const blocksByName = Object.create(null);
    const blocksByStateId = [];
    let nextStateId = 0;

    function addBlock(name, states, { invariant = [], coupled = {} } = {}) {
        const definition = {
            name,
            schematicInvariantProperties: invariant,
            schematicCoupledProperties: coupled,
            schematicStates: [],
        };
        blocksByName[name] = definition;
        for (const properties of states) {
            const state = { stateId: nextStateId++, properties: { ...properties } };
            definition.schematicStates.push(state);
            blocksByStateId[state.stateId] = definition;
        }
    }

    addBlock('air', [{}]);
    addBlock('stone', [{}]);
    const doorStates = [];
    for (const facing of ['north', 'east', 'south', 'west']) {
        for (const half of ['top', 'bottom']) {
            for (const hinge of ['left', 'right']) {
                doorStates.push({ facing, half, hinge, open: false });
            }
        }
    }
    addBlock('door', doorStates, { invariant: ['half', 'open'], coupled: { hinge: 'door' } });
    const gateStates = [];
    for (const facing of ['north', 'east', 'south', 'west']) {
        for (const open of [false, true]) gateStates.push({ facing, open });
    }
    addBlock('gate', gateStates, { invariant: ['open'] });
    addBlock('unknown', [{ unfamiliar: 'value' }]);

    const canonical = { blocksByName, blocksByStateId };
    const registry = createActiveRegistryAdapter({ version: '1.21.6', registry: canonical });
    function state(name, properties = {}) {
        const found = blocksByName[name].schematicStates.find((candidate) =>
            JSON.stringify(Object.entries(candidate.properties).sort()) === JSON.stringify(Object.entries(properties).sort()));
        assert.ok(found, `missing synthetic state ${name} ${JSON.stringify(properties)}`);
        return { name, stateId: found.stateId, properties: { ...properties } };
    }
    return { registry, state };
}

function schematic(cells, { origin = { x: 0, y: 20, z: 0 }, size } = {}) {
    return {
        version: '1.21.6',
        size: size ?? { x: cells.length, y: 1, z: 1 },
        origin,
        cells,
    };
}

test('compares state-aware reflections across meaningful local X regions', () => {
    const { registry, state } = createFixtureRegistry();
    const source = schematic([
        state('air'),
        state('stone'),
        state('door', { facing: 'north', half: 'bottom', hinge: 'left', open: false }),
        state('gate', { facing: 'east', open: true }),
        state('gate', { facing: 'west', open: true }),
        state('door', { facing: 'north', half: 'bottom', hinge: 'right', open: false }),
        state('stone'),
        state('gate', { facing: 'east', open: false }),
    ]);
    const before = structuredClone(source);
    const report = analyzeSymmetry(source, {
        axis: 'x',
        plane: 3.5,
        region: { min: { x: 1, y: 20, z: 0 }, max: { x: 6, y: 20, z: 0 } },
        registry,
    });

    assert.equal(report.comparedPairs, 3);
    assert.equal(report.mismatchCount, 0);
    assert.equal(report.diagnosticOnly, true);
    assert.equal(report.intentionalOrNaturalAsymmetryAllowed, true);
    assert.equal(report.vanillaNeighborMechanicsIncluded, false);
    assert.equal(report.repairProposal, null);
    assert.deepEqual(source, before);
});

test('reports intentional or natural asymmetry without rejecting or proposing mutations', () => {
    const { registry, state } = createFixtureRegistry();
    const source = schematic([state('stone'), state('air')], { origin: { x: -2, y: 20, z: 5 } });
    const report = analyzeSymmetry(source, { registry });

    assert.equal(report.comparedPairs, 1);
    assert.equal(report.mismatchCount, 1);
    assert.equal(report.differences[0].sourcePosition.x, -2);
    assert.equal(report.differences[0].mirroredPosition.x, -1);
    assert.equal(report.differences[0].sourceState.name, 'stone');
    assert.equal(report.differences[0].actualMirroredState.name, 'air');
    assert.match(report.geometryScope, /authorship and natural provenance are not inferred/);
    assert.equal(report.repairProposal, null);
});

test('uses Z reflection for directional states and rejects invalid scopes or unknown states', () => {
    const { registry, state } = createFixtureRegistry();
    const source = {
        version: '1.21.6',
        size: { x: 1, y: 1, z: 2 },
        origin: { x: 0, y: 0, z: -4 },
        cells: [state('gate', { facing: 'north', open: false }), state('gate', { facing: 'south', open: false })],
    };
    assert.equal(analyzeSymmetry(source, { axis: 'z', registry }).mismatchCount, 0);
    assert.throws(() => analyzeSymmetry(source, {
        axis: 'z', plane: -3, registry,
    }), /exact center/);
    assert.throws(() => analyzeSymmetry(source, {
        axis: 'z', region: { min: { x: 0, y: 0, z: -5 }, max: { x: 0, y: 0, z: -4 } }, registry,
    }), /outside schematic bounds/);

    const malformed = { ...source, cells: [state('unknown', { unfamiliar: 'value' }), state('unknown', { unfamiliar: 'value' })] };
    assert.throws(() => analyzeSymmetry(malformed, { axis: 'z', registry }), /unclassified property unfamiliar/);
});
