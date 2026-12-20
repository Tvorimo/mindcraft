import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getCommandSpec, buildCommand } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readRootFile = (name) => fs.readFile(path.join(projectRoot, name), 'utf8');

test('player guide documents every currently registered command and links resolve', async () => {
    const guide = await readRootFile('USER_GUIDE.md');
    const commands = getCommandSpec();
    const documentedNames = new Set([...guide.matchAll(/`!?([A-Za-z][A-Za-z0-9]*)`/g)].map((match) => match[1]));

    assert.ok(commands.length > 0);
    for (const { name } of commands) assert.ok(documentedNames.has(name), `guide omits registered command ${name}`);

    const links = [...guide.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]);
    assert.ok(links.length > 0);
    for (const href of links) {
        if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('#')) continue;
        const target = decodeURIComponent(href.split(/[?#]/, 1)[0]);
        assert.ok(target, `empty local link target in ${href}`);
        await fs.access(path.resolve(projectRoot, target));
    }

    const readme = await readRootFile('README.md');
    assert.match(readme, /\[player guide\]\(USER_GUIDE\.md\)/i);
    assert.doesNotMatch(`${guide}\n${readme}`, /docs\/SCHEMATICS\.md/);
    await assert.rejects(fs.access(path.join(projectRoot, 'docs/SCHEMATICS.md')), { code: 'ENOENT' });
});

test('punctuation-free guide examples parse into registered named commands', async () => {
    const guide = await readRootFile('USER_GUIDE.md');
    const heading = '## Punctuation-free schematic chat examples';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the chat example section');
    const examples = [...section.matchAll(/^-\s+[^:]+:\s+`([^`]+)`\s*$/gm)].map((match) => match[1]);
    assert.equal(examples.length, 7, 'all documented schematic player examples should be parser-covered');

    const specs = new Set(getCommandSpec().map(({ name, action }) => `${action ? '!' : ''}${name}`));
    for (const example of examples) {
        const parsed = parseSchematicRequest(example, { botName: 'Andy', knownBotNames: [] });
        assert.equal(parsed.kind, 'request', example);
        assert.ok(specs.has(parsed.commandName), `example resolves to unregistered ${parsed.commandName}`);
        const command = buildCommand(parsed.commandName, parsed.params);
        assert.equal(command.error, undefined, `example fails command validation: ${example}`);
    }

    const advanced = examples.find((example) => example.includes('radius='));
    const parsedAdvanced = parseSchematicRequest(advanced, { botName: 'Andy' });
    const { pack, name, ...advancedOptions } = parsedAdvanced.params;
    assert.ok(pack && name, 'the grammar fixture must include a selection without requiring a live pack');
    assert.deepEqual(advancedOptions, {
        mode: 'balanced', radius: 3, threshold: 8,
        strategy: 'all', step: 2, selection: 'exhaustive', bisectDepth: 1,
    });
});

test('guide configuration covers the twelve supported keys, defaults, and bounds', async () => {
    const guide = await readRootFile('USER_GUIDE.md');
    const keys = [
        'schematic_placement_mode', 'schematic_continuation_policy', 'schematic_balanced_radius',
        'schematic_balanced_threshold', 'schematic_balanced_strategy', 'schematic_balanced_step',
        'schematic_balanced_policy', 'schematic_balanced_bisect_depth',
        'schematic_grading_max_cut', 'schematic_grading_max_fill',
        'schematic_grading_max_reads', 'schematic_grading_max_edits',
    ];
    for (const key of keys) assert.ok(guide.includes(`| \`${key}\` |`), `guide omits configuration row ${key}`);
    for (const documentedValue of [
        '`delicate`', '`raise`', '`balanced`', '`grading`', '`destructive`', '`ask`', '`allow`', '`deny`', '`off`',
        '`0`–`16`', '`1`–`4097`', '`stepped`', '`all`', '`bisect`', '`1`–`16`', '`first_valid`', '`exhaustive`', '`0`–`3`',
        '`2`', '`4096`', '`128`', '`gradingMaxCut`', '`gradingMaxFill`', '`gradingMaxReads`', '`gradingMaxEdits`',
        'explicit named command option → local setting → built-in default',
    ]) assert.ok(guide.includes(documentedValue), `guide omits ${documentedValue}`);
});

test('guide explains bounded-mode safety, explicit demolition, recovery, and offline verification limits', async () => {
    const guide = await readRootFile('USER_GUIDE.md');
    for (const phrase of [
        'explicit destructive intent', 'balanced vegetation consent never authorize demolition',
        'rejects ambiguous/player-built terrain', 'budget overflow before the first edit',
        'fresh preflight', 'uncertain work', 'do not certify live Minecraft physics',
    ]) assert.ok(guide.toLowerCase().includes(phrase.toLowerCase()), `guide omits ${phrase}`);
    assert.doesNotMatch(guide, /not yet enabled|destructive placement is not implemented|grading is also deferred/i);
});

test('guide distinguishes bisection level ordering from global candidate ordering', async () => {
    const guide = await readRootFile('USER_GUIDE.md');
    assert.match(guide, /`all` and `stepped` candidates sort by squared distance, then X, then Z; `bisect` uses that order within each breadth-first level, not across levels\./);
});
