import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { transformSchematic } from '../../src/agent/library/schematic/transforms.js';

test('anchor transform cancels a large safe Sponge Offset without precision loss', () => {
    const state = { stateId: 0, properties: {} };
    const stone = { name: 'stone', schematicStates: [state] };
    const registry = createActiveRegistryAdapter({
        version: '1.21.6',
        registry: { blocksByName: { stone }, blocksByStateId: [stone] },
    });
    const schematic = {
        version: '1.21.6',
        size: { x: 3, y: 1, z: 1 },
        cells: Array.from({ length: 3 }, () => ({ name: 'stone', stateId: 0, properties: {} })),
        offset: { x: Number.MAX_SAFE_INTEGER, y: 0, z: 0 },
        anchor: { x: 2, y: 0, z: 0 },
    };

    const transformed = transformSchematic(schematic, {
        registry,
        operations: ['rotate90'],
        origin: { x: 10, y: 0, z: 20 },
    });

    assert.deepEqual(transformed.origin, { x: 10, y: 0, z: 18 });
    assert.deepEqual(transformed.cells.map(({ position }) => position), [
        { x: 10, y: 0, z: 18 },
        { x: 10, y: 0, z: 19 },
        { x: 10, y: 0, z: 20 },
    ]);
});
