import test from 'node:test';
import assert from 'node:assert/strict';
import { SchematicTaskValidator, expectedCells } from '../../src/agent/tasks/schematic_task.js';

test('stateful orientation is transformed and properties must agree', () => {
    const source = { size: { x: 1, y: 1, z: 1 }, getBlock: () => ({}) };
    const cells = expectedCells(source, { transformState: (_block, orientation) => ({ name: 'oak_log', stateId: 42, properties: { axis: orientation === 'east' ? 'z' : 'x' } }) }, { x: 0, y: 0, z: 0 }, 'east');
    const bot = { blockAt: () => ({ name: 'oak_log', stateId: 42, getProperties: () => ({ axis: 'x' }) }) };
    const validator = new SchematicTaskValidator({}, { bot });
    validator.cells = cells;
    assert.equal(validator.validate().valid, false);
    assert.throws(() => expectedCells(source, {}, { x: 0, y: 0, z: 0 }, 'invalid'));
});
