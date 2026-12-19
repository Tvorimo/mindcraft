import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { transformSchematic } from '../../src/agent/library/schematic/transforms.js';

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
    addBlock('directional', ['north', 'east', 'south', 'west', 'up', 'down'].map((facing) => ({ facing })));
    const doorStates = [];
    for (const facing of ['north', 'east', 'south', 'west']) {
        for (const half of ['top', 'bottom']) {
            for (const hinge of ['left', 'right']) {
                for (const open of [false, true]) doorStates.push({ facing, half, hinge, open });
            }
        }
    }
    addBlock('door', doorStates, { invariant: ['half', 'open'], coupled: { hinge: 'door' } });
    const gateStates = [];
    for (const facing of ['north', 'east', 'south', 'west']) {
        for (const open of [false, true]) {
            for (const powered of [false, true]) gateStates.push({ facing, open, powered });
        }
    }
    addBlock('gate', gateStates, { invariant: ['open', 'powered'] });
    const connectionStates = [];
    for (let mask = 0; mask < 16; mask++) {
        connectionStates.push(Object.fromEntries(['north', 'east', 'south', 'west']
            .map((key, bit) => [key, Boolean(mask & (1 << bit))])));
    }
    addBlock('connections', connectionStates);
    addBlock('unknown', [{ unfamiliar: 'value' }]);

    const canonical = { blocksByName, blocksByStateId };
    return {
        adapter: createActiveRegistryAdapter({ version: '1.21.6', registry: canonical }),
        definitions: blocksByName,
    };
}

function inverseOperations(operations) {
    const inverse = { rotate90: 'rotate270', rotate180: 'rotate180', rotate270: 'rotate90', reflectX: 'reflectX', reflectZ: 'reflectZ' };
    return [...operations].reverse().map((operation) => inverse[operation]);
}

function state(registry, name, properties = {}) {
    const definition = registry.definitions[name];
    const match = definition.schematicStates.find((candidate) =>
        JSON.stringify(Object.entries(candidate.properties).sort()) === JSON.stringify(Object.entries(properties).sort()));
    assert.ok(match, `fixture state missing: ${name} ${JSON.stringify(properties)}`);
    return { name, stateId: match.stateId, properties: { ...properties } };
}

function fixtureSchematic(registry) {
    return {
        version: '1.21.6',
        size: { x: 3, y: 2, z: 2 },
        origin: { x: -4, y: 60, z: 8 },
        cells: [
            state(registry, 'air'),
            state(registry, 'stone'),
            state(registry, 'directional', { facing: 'east' }),
            state(registry, 'door', { facing: 'north', half: 'bottom', hinge: 'left', open: false }),
            state(registry, 'gate', { facing: 'west', open: true, powered: false }),
            state(registry, 'connections', { north: true, east: false, south: false, west: true }),
            state(registry, 'stone'),
            state(registry, 'air'),
            state(registry, 'door', { facing: 'south', half: 'top', hinge: 'right', open: true }),
            state(registry, 'gate', { facing: 'east', open: false, powered: true }),
            state(registry, 'connections', { north: false, east: true, south: true, west: false }),
            state(registry, 'air'),
        ],
    };
}

function semanticCells(schematic) {
    return schematic.cells.map(({ name, stateId, properties }) => ({ name, stateId, properties }));
}

test('all rotations and reflections are bounded bijections and invert every cell/state', () => {
    const registry = createFixtureRegistry();
    const source = fixtureSchematic(registry);
    const operations = [
        ['rotate90'], ['rotate180'], ['rotate270'], ['reflectX'], ['reflectZ'],
        ['rotate90', 'reflectX'], ['rotate270', 'reflectZ'], ['reflectX', 'rotate180', 'reflectZ'],
    ];

    for (const sequence of operations) {
        const transformed = transformSchematic(source, { registry: registry.adapter, operations: sequence });
        assert.equal(transformed.cells.length, source.cells.length);
        assert.equal(transformed.cells.filter((cell) => cell.name === 'air').length, 3);
        assert.equal(transformed.cells.filter((cell) => cell.name === 'stone').length, 2);
        assert.deepEqual(new Set(transformed.cells.map((cell) => cell.index)).size, source.cells.length);
        assert.equal(new Set(transformed.cells.map((cell) => `${cell.position.x},${cell.position.y},${cell.position.z}`)).size, source.cells.length);
        for (const cell of transformed.cells) {
            assert.ok(cell.position.x >= transformed.origin.x && cell.position.x < transformed.origin.x + transformed.size.x);
            assert.ok(cell.position.y >= transformed.origin.y && cell.position.y < transformed.origin.y + transformed.size.y);
            assert.ok(cell.position.z >= transformed.origin.z && cell.position.z < transformed.origin.z + transformed.size.z);
        }

        const restored = transformSchematic(transformed, {
            registry: registry.adapter,
            operations: inverseOperations(sequence),
            origin: source.origin,
        });
        assert.deepEqual(restored.size, source.size);
        assert.deepEqual(semanticCells(restored), semanticCells(source));
    }
});

test('reflection updates coupled door hinge and directional properties without identifier guessing', () => {
    const registry = createFixtureRegistry();
    const source = fixtureSchematic(registry);
    const mirrored = transformSchematic(source, { registry: registry.adapter, operations: ['reflectX'] });
    const door = mirrored.cells.find((cell) => cell.name === 'door');
    assert.deepEqual(door.properties, { facing: 'north', half: 'bottom', hinge: 'right', open: false });
    const gate = mirrored.cells.find((cell) => cell.name === 'gate');
    assert.equal(gate.properties.facing, 'east');
    const connections = mirrored.cells.find((cell) => cell.name === 'connections');
    assert.deepEqual(connections.properties, { north: true, east: true, south: false, west: false });
});

test('unknown properties, malformed states, missing canonical identity, and release mismatch reject', () => {
    const registry = createFixtureRegistry();
    const source = fixtureSchematic(registry);
    const unknown = { ...source, cells: [...source.cells] };
    unknown.cells[1] = state(registry, 'unknown', { unfamiliar: 'value' });
    assert.throws(() => transformSchematic(unknown, { registry: registry.adapter, operations: ['rotate90'] }), /unclassified property unfamiliar/);

    const mismatched = { ...source, cells: [...source.cells] };
    mismatched.cells[2] = { ...mismatched.cells[2], properties: { facing: 'north' } };
    assert.throws(() => transformSchematic(mismatched, { registry: registry.adapter, operations: ['reflectZ'] }), /state ID\/properties mismatch/);
    assert.throws(() => transformSchematic(source, { registry: Object.freeze({ ...registry.adapter }), operations: [] }), /canonical active registry adapter required/);
    assert.throws(() => transformSchematic({ ...source, version: 'latest' }, { registry: registry.adapter }), /exact Java release required/);
});

test('malformed bounds, sparse cells, and unsupported operations reject before producing partial output', () => {
    const registry = createFixtureRegistry();
    const source = fixtureSchematic(registry);
    assert.throws(() => transformSchematic({ ...source, size: { x: 1001, y: 1000, z: 1 }, cells: [] }, { registry: registry.adapter }), /volume/);
    const sparse = { ...source, cells: [...source.cells] };
    delete sparse.cells[3];
    assert.throws(() => transformSchematic(sparse, { registry: registry.adapter }), /every cell|missing schematic cell/);
    assert.throws(() => transformSchematic(source, { registry: registry.adapter, operations: ['flipAnything'] }), /unknown schematic transform/);
    assert.throws(() => transformSchematic(source, {
        registry: createActiveRegistryAdapter({ version: '1.21.5', registry: registry.adapter.registry }),
    }), /release mismatch/);
});
