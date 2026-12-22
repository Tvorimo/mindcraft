import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const packageJson = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
const schematicTestDirectory = path.join(repositoryRoot, 'test', 'schematic');
const schematicTestFiles = readdirSync(schematicTestDirectory)
    .filter((file) => file.endsWith('.test.mjs'));
const schematicTestGlob = /test\/schematic\/\*\.test\.mjs/;
const compilerIntegrationTest = 'test/schematic/compiler-shopping-list.test.mjs';

const ownershipRules = [
    ['compiler tooling', /(?:^|\/)(?:compilers?|schematic[-_]?compiler|compile[-_]?(?:schematic|blueprint))(?=$|[\/._-])/i],
    ['block or palette history tooling', /(?:^|\/)(?:(?:generate|build)[-_])?(?:block|palette)(?:[-_][a-z0-9]+)*[-_]history(?:[-_][a-z0-9]+)*(?=$|[\/._-])/i],
    ['blueprint or source-pack content', /(?:^|\/)(?:blueprints?|source[-_]?packs?)(?=$|[\/._-])/i],
    ['blueprint manifests or overrides', /(?:^|\/)(?:pack\.manifest|palette_overrides)\.json$/i],
    ['compiled schematic or binary payload', /\.(?:schem|schematic|litematic|nbt|mca|bin)$/i],
];

function ownershipMatches(file) {
    return ownershipRules
        .filter(([owner, pattern]) => pattern.test(file) &&
            !(owner === 'compiler tooling' && file === compilerIntegrationTest))
        .map(([owner]) => owner);
}

function trackedRepositoryPaths() {
    const output = execFileSync('git', ['ls-files', '-z'], { cwd: repositoryRoot });
    return output.toString('utf8').split('\0').filter(Boolean).map((file) => file.replaceAll('\\', '/'));
}

test('aggregate npm runners include the complete schematic test glob', () => {
    assert.ok(schematicTestFiles.includes('ownership.test.mjs'), 'ownership regression must be discoverable in the schematic suite');

    for (const scriptName of ['test', 'test:schematic', 'test:agent', 'test:all']) {
        const script = packageJson.scripts[scriptName];
        assert.equal(typeof script, 'string', `package.json must retain the ${scriptName} runner`);
        assert.match(script, schematicTestGlob, `${scriptName} must include every nested schematic test, not a fixed file list`);
    }

    assert.match(packageJson.scripts['test:all'], /^node --test\b/,
        'test:all must run offline unit and schematic tests before the live-agent runner');
    assert.match(packageJson.scripts['test:all'], /&&\s*node tests\/agent\/run\.js$/,
        'test:all must retain the existing live-agent acceptance step');
});

test('compiler integration exception does not exempt compiler tooling or other ownership rules', () => {
    assert.deepEqual(ownershipMatches(compilerIntegrationTest), []);
    for (const file of [
        'compiler.py',
        'scripts/compiler-shopping-list.mjs',
        'test/schematic/compiler-shopping-list.py',
        'test/schematic/compiler-shopping-list-extra.test.mjs',
        'test/schematic/compiler/tool.test.mjs',
        'test/schematic/Compiler-shopping-list.test.mjs',
        'scripts/schematic-compiler.mjs',
        'scripts/compile-blueprint.mjs',
    ]) {
        assert.ok(ownershipMatches(file).includes('compiler tooling'), `${file} must remain compiler-owned`);
    }
    assert.deepEqual(ownershipMatches('test/schematic/compiler-shopping-list.schem'),
        ['compiler tooling', 'compiled schematic or binary payload']);
    assert.deepEqual(ownershipMatches('test/schematic/blueprints/example.test.mjs'),
        ['blueprint or source-pack content']);
});

test('tracked repository paths exclude compiler, history, blueprint, and binary ownership', () => {
    const violations = trackedRepositoryPaths().flatMap((file) => {
        const matches = ownershipMatches(file);
        return matches.length === 0 ? [] : [{ file, owners: matches }];
    });

    assert.deepEqual(violations, [], [
        'runtime tracks content owned by the compiler, history tooling, blueprint packs, or binary outputs:',
        ...violations.map(({ file, owners }) => `- ${file} (${owners.join(', ')})`),
    ].join('\n'));
});
