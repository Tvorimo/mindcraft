import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateSchematicOperationRecord } from '../src/agent/library/schematic/operation-memory.js';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

function runtimeSource(relativePath) {
    return readFileSync(path.join(repositoryRoot, relativePath), 'utf8');
}

const agentSource = runtimeSource('src/agent/agent.js');
const actionsSource = runtimeSource('src/agent/commands/actions.js');
const requestSource = runtimeSource('src/agent/commands/schematic-request.js');
const sessionsSource = runtimeSource('src/mindcraft/sessions.js');
const siteMemorySource = runtimeSource('src/agent/library/schematic/site-memory.js');
const executorSource = runtimeSource('src/agent/library/schematic/executor.js');

test('player schematic requests dispatch through runtime parsing and registered actions', () => {
    assert.match(agentSource, /parseSchematicRequest\(message/,
        'the runtime agent owns player-request parsing');
    assert.match(agentSource,
        /buildCommand\(schematicRequest\.commandName, schematicRequest\.params\)/,
        'normalized requests must use the existing named-parameter command boundary');
    assert.match(agentSource, /runUserCommand\(source,\s*buildCommand\(/,
        'schematic requests must dispatch through the runtime command runner');
    assert.match(requestSource, /export function parseSchematicRequest\(/,
        'the schematic request grammar must remain in the runtime command module');
    for (const commandName of ['!findSchematicSite', '!buildSchematic', '!continueSchematic']) {
        assert.ok(actionsSource.includes(`name: '${commandName}'`),
            `${commandName} must remain registered by the runtime action layer`);
    }
});

test('remembered destructive options cannot acquire execution consent through selection', () => {
    assert.match(actionsSource, /destructiveIntent:\s*!selectionSnapshot\s*&&/,
        'selecting a remembered destructive candidate must not become direct destructive intent');
    assert.match(actionsSource, /requestDestructiveConsent:\s*\(\{\s*identity,\s*footprint,\s*occupied\s*\}\)\s*=>\s*agent\.requestSchematicConsent/,
        'the registered runtime action must route destructive execution through explicit player consent');
    assert.match(executorSource, /if\s*\(!authorized\)\s*\{\s*authorized\s*=\s*await requestDestructiveConsent/,
        'the executor owns the separate approval checkpoint before demolition');
});

test('candidate and live operation state stay separate from durable session and operation records', () => {
    assert.match(actionsSource, /const schematicBuilds = new WeakMap\(\)/,
        'active schematic build state must be scoped to its live agent');
    assert.match(actionsSource, /agent\?\.schematicOperationMemory \?\? defaultOperationMemory/,
        'durable operation memory must be injected or use the runtime-owned default');
    assert.match(actionsSource, /const schematicSiteMemories = new WeakMap\(\)/,
        'candidate memory must be owned by live runtime agents, not persisted globally');
    assert.match(actionsSource, /createSchematicSiteMemory\(\)/,
        'the command action boundary owns the session-local candidate memory');
    assert.match(actionsSource, /findSchematicSites\(/,
        'the registered finder action must connect catalogue resolution to read-only site evaluation');
    assert.match(executorSource, /selectionSnapshot/,
        'selected candidates must enter execution through fresh snapshot comparison');
    assert.match(sessionsSource, /getSessionGeneration/,
        'restored sessions must advance the runtime generation used to invalidate candidates');

    const operation = {
        schemaVersion: 1,
        pack: 'pack1',
        name: 'pagoda',
        release: '1.20.4',
        format: 'sponge',
        origin: { x: 0, y: 64, z: 0 },
        orientation: 'north',
        mode: 'delicate',
    };
    assert.deepEqual(validateSchematicOperationRecord(operation), operation,
        'the durable record remains the compact selected-operation contract');
    for (const transientField of ['candidates', 'sourceIdentity', 'snapshots', 'progress']) {
        assert.throws(() => validateSchematicOperationRecord({ ...operation, [transientField]: [] }),
            (error) => error?.kind === 'corrupt',
            `transient ${transientField} state must not enter the durable operation journal`);
    }

    assert.match(sessionsSource,
        /agents:\s*agents\.map\(agent => \(\{\s*name: agent\.name,\s*settings: agent\.settings,\s*connected: agent\.connected !== false\s*\}\)\)/,
        'saved sessions must serialize only the explicit durable agent fields, not runtime candidate memory');
});

test('schematic runtime module imports cannot escape into sibling repositories', () => {
    const ownedModules = [
        'src/agent/agent.js',
        'src/agent/commands/actions.js',
        'src/agent/commands/schematic-request.js',
        'src/agent/library/schematic/operation-memory.js',
        'src/agent/library/schematic/site-memory.js',
        'src/agent/library/schematic/executor.js',
        'src/mindcraft/sessions.js',
    ];

    for (const relativePath of ownedModules) {
        const source = runtimeSource(relativePath);
        const importSpecifiers = [...source.matchAll(/\b(?:from\s*|import\s*)['"]([^'"]+)['"]/g)]
            .map((match) => match[1])
            .filter((specifier) => specifier.startsWith('.') || specifier.startsWith('/'));

        for (const specifier of importSpecifiers) {
            const resolved = path.resolve(path.dirname(path.join(repositoryRoot, relativePath)), specifier);
            const relativeToRuntime = path.relative(repositoryRoot, resolved);
            assert.ok(relativeToRuntime !== '..' && !relativeToRuntime.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relativeToRuntime),
            `${relativePath} must not import sibling path ${specifier}`);
        }
    }
});
