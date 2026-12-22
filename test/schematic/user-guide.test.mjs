import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getCommandSpec, buildCommand } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';
import settingsConfig from '../../settings.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readRootFile = (name) => fs.readFile(path.join(projectRoot, name), 'utf8');

test('player guide documents every currently registered command and local links resolve', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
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
        await fs.access(path.resolve(projectRoot, 'schematics', target));
    }

    const developerGuide = await readRootFile('schematics/README.md');
    const developerLinks = [...developerGuide.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]);
    assert.ok(developerLinks.length > 0);
    for (const href of developerLinks) {
        if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('#')) continue;
        const target = decodeURIComponent(href.split(/[?#]/, 1)[0]);
        assert.ok(target, `empty local link target in ${href}`);
        await fs.access(path.resolve(projectRoot, 'schematics', target));
    }

    const readme = await readRootFile('README.md');
    assert.match(readme, /\[developer guide\]\(schematics\/README\.md\)/i);
    assert.match(readme, /\[player guide\]\(schematics\/USER_GUIDE\.md\)/i);
    assert.doesNotMatch(readme, /\[player guide\]\(USER_GUIDE\.md\)/i);
    assert.doesNotMatch(readme, /Three-Repository Build|mindcraft-blueprints|mindcraft-schems|PACKS_DIR=|TARGET_VERSIONS=/i);
    assert.doesNotMatch(`${guide}\n${readme}`, /docs\/SCHEMATICS\.md/);
    await assert.rejects(fs.access(path.join(projectRoot, 'docs/SCHEMATICS.md')), { code: 'ENOENT' });
    await assert.rejects(fs.access(path.join(projectRoot, 'USER_GUIDE.md')), { code: 'ENOENT' });
});

test('public schematic documentation excludes internal process-history artifacts', async () => {
    const documents = await Promise.all([
        readRootFile('README.md'),
        readRootFile('schematics/README.md'),
        readRootFile('schematics/USER_GUIDE.md'),
    ]);
    const internalHistory = /\bMilestone\s+\d|historical (?:offline|acceptance|test) (?:evidence|results)|(?:offline|test|verification) (?:acceptance )?(?:evidence|results?).{0,100}20\d{2}-\d{2}-\d{2}|\bexit\s+124\b|localhost:8141|Socket\.IO diagnosis|OpenSpec|pause-for-confirmation|\btests? (?:passed|passing)\s+\d+\/\d+/is;
    for (const [index, document] of documents.entries()) {
        assert.doesNotMatch(document, internalHistory, `public document ${index} contains internal process history`);
    }
});

test('punctuation-free guide examples parse into registered named commands', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '## Punctuation-free schematic chat examples';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the chat example section');
    const examples = [...section.matchAll(/^-\s+[^:]+:\s+`([^`]+)`\s*$/gm)].map((match) => match[1]);
    assert.ok(examples.length > 0, 'the direct schematic example section should expose parser-covered requests');
    assert.equal(new Set(examples).size, examples.length, 'direct parser examples should not duplicate requests');

    const specs = new Set(getCommandSpec().map(({ name, action }) => `${action ? '!' : ''}${name}`));
    const parsedExamples = [];
    for (const example of examples) {
        const parsed = parseSchematicRequest(example, { botName: 'Andy', knownBotNames: [] });
        assert.equal(parsed.kind, 'request', example);
        assert.ok(specs.has(parsed.commandName), `example resolves to unregistered ${parsed.commandName}`);
        const command = buildCommand(parsed.commandName, parsed.params);
        assert.equal(command.error, undefined, `example fails command validation: ${example}`);
        parsedExamples.push({ example, ...parsed });
    }

    const commands = new Set(parsedExamples.map(({ commandName }) => commandName));
    assert.deepEqual(commands, new Set(['!buildSchematic', '!continueSchematic']),
        'direct examples should cover builds and explicit continuation, without action-only syntax');
    const builds = parsedExamples.filter(({ commandName }) => commandName === '!buildSchematic');
    for (const mode of ['clearing', 'grading', 'destructive', 'delicate', 'raise']) {
        assert.ok(builds.some(({ params }) => params.mode === mode), `direct examples omit ${mode} build semantics`);
    }
    assert.ok(builds.every(({ params }) => !Object.hasOwn(params, 'clearSite')),
        'direct build examples must not expose the action-only clearSite authorization');
    assert.ok(builds.some(({ params }) => params.orientation === 'east'), 'direct examples should retain east orientation coverage');
    const positionedBuild = builds.find(({ params }) => params.x !== undefined);
    assert.ok(positionedBuild, 'direct examples should include an explicit-coordinate build');
    assert.deepEqual(
        [positionedBuild.params.x, positionedBuild.params.y, positionedBuild.params.z],
        [10, 64, -4],
        'the addressed build should parse its complete finite target coordinates',
    );
    assert.equal(positionedBuild.params.orientation, 'north', 'the new direct build should parse its authored orientation');

    const spatialTargets = new Map([
        ['north', [10, 64, -4]],
        ['south', [-10.5, 64.75, -4.25]],
        ['east', [10, -64.5, -4]],
        ['west', [-10, 64, 4.5]],
    ]);
    const positionedByOrientation = new Map(builds
        .filter(({ params }) => params.x !== undefined)
        .map(({ params }) => [params.orientation, params]));
    assert.deepEqual(new Set(positionedByOrientation.keys()), new Set(spatialTargets.keys()),
        'direct positioned examples should parse complete targets for all four cardinal orientations');
    for (const [orientation, coordinates] of spatialTargets) {
        const params = positionedByOrientation.get(orientation);
        assert.deepEqual([params.x, params.y, params.z], coordinates,
            `${orientation} example should expose its authored finite x/y/z target`);
        assert.ok([params.x, params.y, params.z].every(Number.isFinite), `${orientation} target must be finite`);
    }
    for (const invalidTarget of [
        'Andy, build example-pack/example-schematic delicate facing north x=1 y=2',
        'Andy, build example-pack/example-schematic delicate facing north x=Infinity y=2 z=3',
    ]) {
        assert.equal(parseSchematicRequest(invalidTarget, { botName: 'Andy' }).kind, 'error',
            `incomplete or non-finite target should be rejected: ${invalidTarget}`);
    }

    const advanced = examples.find((example) => example.includes('radius='));
    const parsedAdvanced = parseSchematicRequest(advanced, { botName: 'Andy' });
    const { pack, name, ...advancedOptions } = parsedAdvanced.params;
    assert.ok(pack && name, 'the grammar fixture must include a selection without requiring a live pack');
    assert.deepEqual(advancedOptions, {
        mode: 'clearing', radius: 3, threshold: 8,
        strategy: 'all', step: 2, selection: 'exhaustive', bisectDepth: 1,
    });
});

test('coordinate and anchor cookbook explains scoped authored and unanchored targets', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '### Coordinate targets and authored anchors';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the coordinate and anchor cookbook');

    for (const semantic of [
        'all three finite values as `x`, `y`, and `z`',
        'a partial triple or any non-finite coordinate is rejected',
        'are floored once',
        'North is the authored identity and default orientation',
        'not a request to align the schematic with the bot\'s current facing',
        'transformed anchor pivot targets the requested point',
        'transformed grid minimum targets that point',
        'The grid dimensions do not change',
        'does not create or set anchor metadata',
    ]) assert.ok(section.includes(semantic), `coordinate/anchor cookbook omits ${semantic}`);
    assert.doesNotMatch(section, /!setAnchor|setAnchor\s*\(/,
        'coordinate examples must not invent a runtime anchor-setting command');
});

test('recovery cookbook parses explicit continuation and scopes action policy and stop semantics', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '## Remembering, continuing, and cancelling';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the remembered-operation recovery cookbook');

    const recoveryHeading = '### Recover an interrupted build explicitly';
    const recoveryStart = section.indexOf(`${recoveryHeading}\n`);
    const cancelHeading = '### Cancel current work instead of recovering it';
    const cancelStart = section.indexOf(`${cancelHeading}\n`);
    const recovery = recoveryStart >= 0
        ? section.slice(recoveryStart + recoveryHeading.length, cancelStart < 0 ? section.length : cancelStart)
        : undefined;
    const cancel = cancelStart >= 0 ? section.slice(cancelStart + cancelHeading.length) : undefined;
    assert.ok(recovery, 'guide is missing explicit interrupted-build recovery examples');
    assert.ok(cancel, 'guide is missing the separate cancellation explanation');

    const directExamples = [...recovery.matchAll(/^(?:- Addressed recovery:|- Argument-free bang action:) `([^`]+)`$/gm)]
        .map(([, example]) => example);
    assert.deepEqual(directExamples, ['Andy, continue the last schematic', '!continueSchematic']);
    for (const example of directExamples) {
        const parsed = parseSchematicRequest(example, { botName: 'Andy', knownBotNames: [] });
        assert.equal(parsed.kind, 'request', `${example} must parse as an explicit continuation`);
        assert.equal(parsed.commandName, '!continueSchematic');
        assert.deepEqual(parsed.params, {});
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined);
    }
    for (const unsupported of [
        '!continueSchematic allow',
        'Andy, continue the last schematic allow',
    ]) assert.equal(parseSchematicRequest(unsupported, { botName: 'Andy' }).kind, 'error',
        `direct continuation must not accept a policy argument: ${unsupported}`);

    for (const semantic of [
        'reuse the saved schematic selection and selected site',
        'The default `ask` policy',
        '`allow` skips the confirmation only; it still requires an explicit continuation request',
        '`deny` refuses remembered continuation, while `off` disables it',
        'registered `continueSchematic` action accepts `ask`, `allow`, `deny`, or `off`',
        'not either direct chat form',
        'Illustrative LLM dialogue only (not a parser-covered phrase',
        'Andy, continue building.',
    ]) assert.ok(recovery.includes(semantic), `recovery cookbook omits ${semantic}`);

    const actionJson = [...recovery.matchAll(/```command\s*\n([\s\S]*?)\n```/g)]
        .map(([, json]) => JSON.parse(json))
        .find(({ name }) => name === 'continueSchematic');
    assert.deepEqual(actionJson, {
        name: 'continueSchematic', params: { continuationPolicy: 'allow' },
    }, 'the policy override must be shown through the registered continuation action');
    const action = getCommandSpec().find(({ name }) => name === 'continueSchematic');
    assert.equal(action?.action, true, 'continuation policy must be exposed on a registered action');
    assert.ok(action?.params?.find(({ name }) => name === 'continuationPolicy')?.optional,
        'the registered continuation action must expose the optional policy parameter');
    assert.equal(buildCommand(actionJson.name, actionJson.params).error, undefined,
        'the documented policy override must pass registered action validation');

    assert.ok(cancel.includes('`!stop` separately'));
    assert.ok(cancel.includes('stops currently executing commands/actions'));
    assert.ok(cancel.includes('invalidates pending schematic recovery'));
    assert.ok(cancel.includes('do not expect a later continuation request to restore work canceled by `!stop`'));
    assert.ok(getCommandSpec().some(({ name, action }) => name === 'stop' && action),
        '`!stop` must remain a registered action');
});

test('discovery and material preview examples distinguish action and addressed LLM surfaces', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '## Discover schematics and preview survival materials';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the discovery and materials cookbook');

    for (const semantic of [
        '{"name":"listSchematics","params":{}}',
        '{"name":"previewSchematicMaterials","params":{"pack":"example-pack","name":"example-schematic","format":"sponge"}}',
        'Illustrative addressed LLM-mediated equivalents (not parser-recognized schematic chat syntax)',
        'Andy, list the available schematics.',
        'Andy, preview survival materials for example-pack/example-schematic using sponge format.',
        'do not inspect accessible chests',
        'do not treat a requirements preview as proof of sufficiency',
        'not a build orientation',
        'direct chat does not accept `format`',
    ]) assert.ok(section.includes(semantic), `discovery/materials cookbook omits ${semantic}`);
});

test('end-to-end player workflow stays illustrative, ordered, supported, and navigable', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '## End-to-end player workflow';
    const start = guide.indexOf(`${heading}\n`);
    const workflow = start >= 0 ? guide.slice(start + heading.length) : undefined;
    assert.ok(workflow, 'guide is missing the end-to-end player workflow');

    const navigationStart = guide.indexOf('## In this guide\n');
    const navigationEnd = guide.indexOf('\n## ', navigationStart + 1);
    const navigation = navigationStart >= 0
        ? guide.slice(navigationStart, navigationEnd < 0 ? guide.length : navigationEnd)
        : undefined;
    assert.ok(navigation, 'guide is missing the player-facing cookbook navigation');
    for (const anchor of [
        '#punctuation-free-schematic-chat-examples',
        '#discover-schematics-and-preview-survival-materials',
        '#choose-a-placement-mode', '#coordinates-and-orientation',
        '#remembering-continuing-and-cancelling', '#end-to-end-player-workflow',
    ]) assert.ok(navigation.includes(`](${anchor})`), `guide navigation omits ${anchor}`);

    assert.match(guide, /repeated `example-pack\/example-schematic` selection is a reusable placeholder/,
        'reused parser examples must be identified as placeholders, not distinct installed assets');
    const stages = [
        'Andy, list the available schematics',
        'Check your current inventory and accessible chests',
        'The build site is uneven',
        'request bounded grading at x=120, y=64, z=-30, facing east',
    ].map((marker) => workflow.indexOf(marker));
    assert.ok(stages.every((index) => index >= 0), 'workflow must include catalog, observed resources, terrain choice, and a build request');
    assert.deepEqual(stages, [...stages].sort((left, right) => left - right),
        'workflow stages must proceed from discovery through the requested build');
    assert.equal((workflow.match(/^> \*\*Andy \(illustrative, model-mediated\):\*\*/gm) ?? []).length, 4,
        'each of the four agent replies must be visibly illustrative and model-mediated');

    for (const semantic of [
        'not a parser contract', 'only if the catalog, fresh inventory/chest checks, and site inspection actually return',
        'not evidence that I have them', 'after fresh checks succeed', '24 oak planks in inventory and 12 in an accessible chest',
        '36 observed planks against the preview\'s 32-plank estimate', 'If a chest cannot be reached',
        'mild, verified natural slope', 'grading keeps the footprint and elevation fixed',
        'Clearing is an alternative only if a nearby horizontal site', 'does not follow the slope',
        'supported addressed build request is', 'replace the example selection with the exact catalog entry',
        'not destructive intent or blanket clearing permission', 'only your response to that current operation applies',
        'decline, expiry, stale response, or interruption does not authorize it to proceed',
    ]) assert.ok(workflow.includes(semantic), `end-to-end workflow omits ${semantic}`);

    const directHeading = '## Punctuation-free schematic chat examples';
    const directStart = guide.indexOf(`${directHeading}\n`);
    const directEnd = guide.indexOf('\n## ', directStart + directHeading.length);
    const directSection = directStart >= 0
        ? guide.slice(directStart + directHeading.length, directEnd < 0 ? guide.length : directEnd)
        : '';
    assert.ok(!directSection.includes('End-to-end player workflow')
        && !directSection.includes('supported addressed build request'),
    'illustrative conversation must remain outside direct-parser extraction');

    const buildMatch = workflow.match(/supported addressed build request is `([^`]+)`/);
    assert.ok(buildMatch, 'workflow should provide a concrete supported build form');
    const parsed = parseSchematicRequest(buildMatch[1], { botName: 'Andy', knownBotNames: [] });
    assert.equal(parsed.kind, 'request');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.deepEqual(parsed.params, {
        pack: 'example-pack', name: 'example-schematic', mode: 'grading', orientation: 'east',
        x: 120, y: 64, z: -30,
    });
    assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined,
        'the conversational example must resolve to a supported, validated build request');

    for (const forbidden of [/\bMilestone\s+\d/i, /debug log/i, /OpenSpec/i]) {
        assert.doesNotMatch(workflow, forbidden, `player dialogue contains internal terminology ${forbidden}`);
    }
});

test('placement scenarios parse supported requests and distinguish per-build intent from consent callbacks', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const heading = '## Choose a placement mode';
    const headingStart = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', headingStart + heading.length);
    const section = headingStart >= 0
        ? guide.slice(headingStart + heading.length, nextHeading < 0 ? guide.length : nextHeading)
        : undefined;
    assert.ok(section, 'guide is missing the placement-mode cookbook');

    const examples = [...section.matchAll(/^- \*\*(Delicate|Raise|Clearing|Grading|Destructive) —[^\n]*Direct request: `([^`]+)`$/gm)];
    assert.deepEqual(examples.map(([, label]) => label), ['Delicate', 'Raise', 'Clearing', 'Grading', 'Destructive'],
        'placement scenarios should each provide one supported direct request');
    for (const [, label, request] of examples) {
        const parsed = parseSchematicRequest(request, { botName: 'Andy', knownBotNames: [] });
        assert.equal(parsed.kind, 'request', `${label} scenario request must parse`);
        assert.equal(parsed.commandName, '!buildSchematic', `${label} scenario must resolve to the build action`);
        assert.equal(parsed.params.mode, label.toLowerCase(), `${label} scenario must select its named mode`);
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined,
            `${label} scenario request must pass registered command validation`);
    }

    const clearSiteHeading = '### Clear-site action authorization is not a chat argument';
    const clearSiteStart = section.indexOf(`${clearSiteHeading}\n`);
    const clearSiteEnd = section.indexOf('\n## ', clearSiteStart + clearSiteHeading.length);
    const clearSiteSection = clearSiteStart >= 0
        ? section.slice(clearSiteStart + clearSiteHeading.length, clearSiteEnd < 0 ? section.length : clearSiteEnd)
        : undefined;
    assert.ok(clearSiteSection, 'guide is missing the scoped clear-site and consent explanation');

    for (const semantic of [
        'flat, empty plot', 'occupied mismatch is a refusal', 'no more than 32 blocks above',
        'does not follow a slope', 'strict mismatch limit, not permission to dig',
        'mildly uneven, verified natural slope', 'within its configured depth, read, and edit budgets',
        'inside that schematic volume', 'supplies per-build intent',
        'selection itself does not trigger a second yes/no prompt',
    ]) assert.ok(section.includes(semantic), `placement cookbook omits ${semantic}`);

    for (const semantic of [
        'registered build action, not on the direct chat forms',
        '"clearSite":true', 'reviewed ordinary-vegetation allowlist',
        'Clearing mode\'s reviewed vegetation allowance likewise does not produce a separate yes/no prompt',
        'an explicit `clearSite: true` action value is authorization rather than a request to ask again',
        'clearing vegetation handling or `clearSite` never authorizes it',
        'without prior authorization', 'only the player who requested that still-current operation can answer',
        'one-shot and expires after 30 seconds', 'decline, expiry, a stale operation, or interruption cancels that operation',
        'do not mean that clearing vegetation allowance, `clearSite: true`, or an explicitly selected non-default `destructive` mode prompts again',
    ]) assert.ok(clearSiteSection.includes(semantic), `clear-site/consent explanation omits ${semantic}`);
});

test('guide configuration covers the supported keys, defaults, and bounds', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    const keys = [
        'schematic_placement_mode', 'schematic_continuation_policy', 'schematic_search_radius',
        'schematic_search_threshold', 'schematic_search_strategy', 'schematic_search_step',
        'schematic_search_policy', 'schematic_search_bisect_depth', 'schematic_search_options',
        'schematic_search_max_tier', 'schematic_search_min_spacing',
        'schematic_grading_max_cut', 'schematic_grading_max_fill',
        'schematic_grading_max_reads', 'schematic_grading_max_edits',
    ];
    for (const key of keys) assert.ok(guide.includes(`| \`${key}\` |`), `guide omits configuration row ${key}`);
    for (const documentedValue of [
        '`delicate`', '`raise`', '`clearing`', '`grading`', '`destructive`', '`ask`', '`allow`', '`deny`', '`off`',
        '`0`–`16`', '`1`–`4097`', '`stepped`', '`all`', '`bisect`', '`1`–`16`', '`first_valid`', '`exhaustive`', '`0`–`3`',
        '`2`', '`4096`', '`128`', '`gradingMaxCut`', '`gradingMaxFill`', '`gradingMaxReads`', '`gradingMaxEdits`',
        'explicit named command option → local setting → built-in default',
    ]) assert.ok(guide.includes(documentedValue), `guide omits ${documentedValue}`);
});

test('guide explains bounded-mode safety, explicit demolition, recovery, and offline verification limits', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    for (const phrase of [
        'explicit destructive intent',
        'rejects ambiguous/player-built terrain', 'budget overflow before the first edit',
        'fresh preflight', 'uncertain work', 'do not certify live Minecraft physics',
    ]) assert.ok(guide.toLowerCase().includes(phrase.toLowerCase()), `guide omits ${phrase}`);
    assert.match(guide, /(?:`clearSite`|clearSite) and clearing vegetation authorization never authorize demolition/i);
    assert.doesNotMatch(guide, /not yet enabled|destructive placement is not implemented|grading is also deferred/i);
});

test('guide distinguishes bisection level ordering from global candidate ordering', async () => {
    const guide = await readRootFile('schematics/USER_GUIDE.md');
    assert.match(guide, /`all` and `stepped` candidates sort by squared distance, then X, then Z; `bisect` uses that order within each breadth-first level, not across levels\./);
});

test('settings has one complete inert schematic defaults reference block', async () => {
    const settings = await readRootFile('settings.js');
    const keysAndEntries = [
        ['schematics_dir', '"schematics/packs"', 'compiled schematics directory; SCHEMATICS_DIR env var takes precedence'],
        ['schematic_placement_mode', '"delicate"', 'delicate, raise, clearing, grading, or destructive'],
        ['schematic_continuation_policy', '"ask"', 'ask, allow, deny, or off'],
        ['schematic_search_radius', '4', 'integer from 0 to 16 blocks'],
        ['schematic_search_threshold', '9', 'strict full-grid mismatch threshold, integer from 1 to 4097'],
        ['schematic_search_strategy', '"stepped"', 'all, stepped, or bisect'],
        ['schematic_search_step', '2', 'integer from 1 to 16 blocks'],
        ['schematic_search_policy', '"first_valid"', 'first_valid or exhaustive'],
        ['schematic_search_bisect_depth', '2', 'integer from 0 to 3'],
        ['schematic_search_options', '1', 'integer from 1 to 5 alternatives'],
        ['schematic_search_max_tier', '"grading"', 'delicate, raise, clearing, grading, or destructive'],
        ['schematic_search_min_spacing', '6', 'integer from 2 to 32 horizontal blocks'],
        ['schematic_grading_max_cut', '2', 'nonnegative cut depth in blocks; zero disables cutting'],
        ['schematic_grading_max_fill', '2', 'nonnegative fill depth in blocks; zero disables filling'],
        ['schematic_grading_max_reads', '4096', 'positive unique preflight-cell read budget'],
        ['schematic_grading_max_edits', '128', 'positive total cut/fill edit budget'],
    ];
    const expectedBlock = keysAndEntries.map(([key, value, explanation]) =>
        `    // "${key}": ${value}, // ${explanation}`).join('\n');

    assert.ok(settings.includes(expectedBlock), 'commented reference block must match all deduplicated defaults and explanations in order');
    const keysPattern = keysAndEntries.map(([key]) => key).join('|');
    assert.doesNotMatch(settings, new RegExp(`^\\s*"(?:${keysPattern})"\\s*:`, 'm'), 'schematic settings must not be active properties');
    for (const [key] of keysAndEntries) {
        assert.equal(settings.split('\n').filter((line) => line.includes(`"${key}"`)).length, 1,
            `${key} must appear exactly once in the commented reference`);
        assert.equal(Object.hasOwn(settingsConfig, key), false, `${key} must not be an active exported setting`);
    }
});

test('generated default packs are ignored while the tracked placeholder remains available', () => {
    const generated = spawnSync('git', ['check-ignore', '--no-index', '-q', 'schematics/packs/example-pack/example.schem'], {
        cwd: projectRoot,
    });
    assert.equal(generated.status, 0, 'generated pack content should be ignored');

    const placeholder = spawnSync('git', ['check-ignore', '--no-index', '-q', 'schematics/packs/.gitkeep'], {
        cwd: projectRoot,
    });
    assert.equal(placeholder.status, 1, 'the placeholder must not be ignored');
});

test('developer guide publishes the complete three-repository build and setup workflow', async () => {
    const readme = await readRootFile('schematics/README.md');
    assert.match(readme, /`SCHEMATICS_DIR` environment variable.*`schematics_dir`/s);
    assert.doesNotMatch(readme, /## Three-Repository Build & Setup Workflow/);
    const detailedHeading = '### Compile and try the tracked synthetic example';
    assert.equal(readme.split(detailedHeading).length - 1, 1, 'developer guide must have one detailed example workflow');
    const workflow = readme.slice(readme.indexOf(detailedHeading) + detailedHeading.length);
    for (const required of [
        'mindcraft-blueprints', 'mindcraft-schems',
        'make -C ../mindcraft-blueprints validate', 'make -C ../mindcraft-schems test',
        'PACKS_DIR=examples/workflow', 'TARGET_VERSIONS=fixture_gamma',
        'SOURCE_VERSION=fixture_alpha', 'OUT_DIR=../mindcraft/schematics/packs',
        'workflow-smoke__blueprints%2Fsmoke__fixture_gamma.schem',
        'synthetic DataVersion `1003`', 'npm install',
        'npm run test:schematic && npm run test:ownership',
        '`make test-schematic` is narrower', 'refuses to overwrite',
        'do not treat the synthetic output as real-release content',
    ]) assert.ok(workflow.includes(required), `three-repository workflow omits ${required}`);
});
