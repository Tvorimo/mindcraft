import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import settings from '../../settings.js';
import {
    DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
    resolveSchematicPlacementOptions,
} from '../../src/agent/library/schematic/placement-options.js';

const SETTING_KEYS = [
    'schematic_placement_mode',
    'schematic_continuation_policy',
    'schematic_search_radius',
    'schematic_search_threshold',
    'schematic_search_strategy',
    'schematic_search_step',
    'schematic_search_policy',
    'schematic_search_bisect_depth',
    'schematic_search_options',
    'schematic_search_max_tier',
    'schematic_search_min_spacing',
    'schematic_grading_max_cut',
    'schematic_grading_max_fill',
    'schematic_grading_max_reads',
    'schematic_grading_max_edits',
];

test('schematic settings are absent and the resolver uses built-in defaults', () => {
    assert.ok(SETTING_KEYS.every((key) => !Object.hasOwn(settings, key)),
        'schematic defaults should not be active properties in the distributed settings');
    assert.deepEqual(resolveSchematicPlacementOptions(), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        modeSource: 'default',
        sources: {
            mode: 'default', continuationPolicy: 'default', radius: 'default', threshold: 'default',
            strategy: 'default', step: 'default', selection: 'default', bisectDepth: 'default',
            options: 'default', maxTier: 'default', minSpacing: 'default',
            gradingMaxCut: 'default', gradingMaxFill: 'default', gradingMaxReads: 'default', gradingMaxEdits: 'default',
        },
        allowsReviewedVegetationClearing: false,
        allowsDestructiveClassification: false,
        allowsGradingClassification: false,
    });
});

test('commented settings reference defaults agree with the placement resolver', async () => {
    const source = await readFile(new URL('../../settings.js', import.meta.url), 'utf8');
    const settingOptions = {
        schematic_placement_mode: 'mode',
        schematic_continuation_policy: 'continuationPolicy',
        schematic_search_radius: 'radius',
        schematic_search_threshold: 'threshold',
        schematic_search_strategy: 'strategy',
        schematic_search_step: 'step',
        schematic_search_policy: 'selection',
        schematic_search_bisect_depth: 'bisectDepth',
        schematic_search_options: 'options',
        schematic_search_max_tier: 'maxTier',
        schematic_search_min_spacing: 'minSpacing',
        schematic_grading_max_cut: 'gradingMaxCut',
        schematic_grading_max_fill: 'gradingMaxFill',
        schematic_grading_max_reads: 'gradingMaxReads',
        schematic_grading_max_edits: 'gradingMaxEdits',
    };

    for (const [setting, option] of Object.entries(settingOptions)) {
        const line = source.match(new RegExp(`^\\s*// "${setting}": ([^,]+), //`, 'm'));
        assert.ok(line, `settings.js is missing the inert ${setting} reference`);
        assert.equal(JSON.parse(line[1]), DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[option],
            `${setting} reference should agree with the resolver's ${option} default`);
    }
});

test('player and developer guides separate preparation policies from opt-in horizontal search', async () => {
    const [playerGuide, developerGuide] = await Promise.all([
        readFile(new URL('../../schematics/USER_GUIDE.md', import.meta.url), 'utf8'),
        readFile(new URL('../../schematics/README.md', import.meta.url), 'utf8'),
    ]);
    const searchModifier = /Horizontal search is an opt-in modifier for direct builds and composes with all five preparation policies\./;

    for (const [guideName, guide] of [['player guide', playerGuide], ['developer guide', developerGuide]]) {
        assert.match(guide, searchModifier, `${guideName} should define horizontal search as opt-in and composable`);
        for (const policy of ['delicate', 'clearing', 'raise', 'grading', 'destructive']) {
            assert.match(guide, new RegExp(`\\b${policy}\\b`), `${guideName} should document ${policy}`);
        }
        assert.match(guide, /natural `nearby` or registered-action `search=true`/,
            `${guideName} should document both player and action opt-ins`);
    }
    assert.match(playerGuide, /`threshold` 1–4097 is specific to clearing/,
        'clearing-only threshold must not be presented as a global search control');
    assert.match(playerGuide, /without the separate horizontal-search modifier it evaluates only the requested origin/,
        'grading should not be documented as inherently fixed-origin when search is opted in');
    assert.doesNotMatch(playerGuide, /Clearing search assignments require `clearing` mode/,
        'horizontal-search assignments must not be restricted to the clearing policy');
    assert.doesNotMatch(playerGuide, /Clearing — a level site with nearby horizontal alternatives/,
        'nearby clearing alternatives must not appear automatic for direct builds');
    assert.match(developerGuide, /same modifier can accompany delicate, clearing, raise, or destructive/,
        'developer guidance should explicitly show search composition beyond grading');
});

test('each setting resolves to its corresponding effective option and records its source', () => {
    const configured = {
        schematic_placement_mode: 'clearing',
        schematic_continuation_policy: 'allow',
        schematic_search_radius: 6,
        schematic_search_threshold: 21,
        schematic_search_strategy: 'bisect',
        schematic_search_step: 5,
        schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 3,
        schematic_search_options: 4,
        schematic_search_max_tier: 'clearing',
        schematic_search_min_spacing: 12,
        schematic_grading_max_cut: 5,
        schematic_grading_max_fill: 6,
        schematic_grading_max_reads: 8192,
        schematic_grading_max_edits: 256,
    };
    const result = resolveSchematicPlacementOptions({}, configured);
    assert.deepEqual(Object.fromEntries(Object.entries(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map(([key]) => [key, result[key]])), {
        mode: 'clearing', continuationPolicy: 'allow', radius: 6, threshold: 21,
        strategy: 'bisect', step: 5, selection: 'exhaustive', bisectDepth: 3,
        options: 4, maxTier: 'clearing', minSpacing: 12,
        gradingMaxCut: 5, gradingMaxFill: 6, gradingMaxReads: 8192, gradingMaxEdits: 256,
    });
    assert.equal(result.modeSource, 'settings');
    assert.ok(Object.values(result.sources).every((source) => source === 'settings'));
    assert.equal(result.allowsReviewedVegetationClearing, true);
});

test('named arguments override settings, which override defaults, independently for all eight fields', () => {
    const configured = {
        schematic_placement_mode: 'clearing', schematic_continuation_policy: 'deny',
        schematic_search_radius: 6, schematic_search_threshold: 19,
        schematic_search_strategy: 'all', schematic_search_step: 4,
        schematic_search_policy: 'exhaustive', schematic_search_bisect_depth: 1,
        schematic_search_options: 5, schematic_search_max_tier: 'grading', schematic_search_min_spacing: 32,
        schematic_grading_max_cut: 6, schematic_grading_max_fill: 7,
        schematic_grading_max_reads: 8192, schematic_grading_max_edits: 256,
    };
    const arguments_ = {
        mode: 'raise', continuationPolicy: 'off', radius: 0, threshold: 2,
        strategy: 'stepped', step: 1, selection: 'first_valid', bisectDepth: 0,
        options: 2, maxTier: 'raise', minSpacing: 6,
        gradingMaxCut: 1, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
    };
    const result = resolveSchematicPlacementOptions(arguments_, configured);
    assert.deepEqual(Object.fromEntries(Object.entries(arguments_).map(([key]) => [key, result[key]])), arguments_);
    assert.equal(result.modeSource, 'argument');
    assert.ok(Object.values(result.sources).every((source) => source === 'argument'));
    assert.equal(result.allowsReviewedVegetationClearing, false);

    const mixed = resolveSchematicPlacementOptions({ radius: 0 }, { schematic_search_radius: 6 });
    assert.equal(mixed.radius, 0);
    assert.equal(mixed.sources.radius, 'argument');
    assert.equal(mixed.threshold, 9);
    assert.equal(mixed.sources.threshold, 'default');
});

test('omitted and null named fields inherit settings or defaults without discarding radius zero', () => {
    const fromSettings = resolveSchematicPlacementOptions({ mode: null, radius: null }, {
        schematic_placement_mode: 'clearing', schematic_search_radius: 7,
    });
    assert.equal(fromSettings.mode, 'clearing');
    assert.equal(fromSettings.modeSource, 'settings');
    assert.equal(fromSettings.radius, 7);

    const zero = resolveSchematicPlacementOptions({ radius: 0 }, { schematic_search_radius: 8 });
    assert.equal(zero.radius, 0);
    assert.equal(zero.sources.radius, 'argument');
});

test('every setting is fully validated even when a valid named argument overrides it', () => {
    const invalidSettings = [
        ['schematic_placement_mode', 'unknown', { mode: 'delicate' }],
        ['schematic_continuation_policy', 'sometimes', { continuationPolicy: 'ask' }],
        ['schematic_search_radius', -1, { radius: 0 }],
        ['schematic_search_threshold', 4098, { threshold: 1 }],
        ['schematic_search_strategy', 'random', { strategy: 'all' }],
        ['schematic_search_step', 1.5, { step: 1 }],
        ['schematic_search_policy', 'best', { selection: 'first_valid' }],
        ['schematic_search_bisect_depth', 4, { bisectDepth: 0 }],
        ['schematic_search_options', 6, { options: 1 }],
        ['schematic_search_max_tier', 'unknown', { maxTier: 'grading' }],
        ['schematic_search_min_spacing', 1, { minSpacing: 6 }],
    ];
    for (const [setting, value, override] of invalidSettings) {
        assert.throws(() => resolveSchematicPlacementOptions(override, { [setting]: value }), (error) => {
            assert.equal(error.code, 'SCHEMATIC_INVALID_CONFIG', setting);
            assert.equal(error.field, Object.keys(override)[0]);
            return true;
        });
    }
});

test('all numeric inclusive bounds and canonical enum values are accepted', () => {
    const low = resolveSchematicPlacementOptions({}, {
        schematic_search_radius: 0,
        schematic_search_threshold: 1,
        schematic_search_step: 1,
        schematic_search_bisect_depth: 0,
        schematic_search_options: 1,
        schematic_search_min_spacing: 2,
        schematic_search_max_tier: 'delicate',
    });
    assert.equal(low.radius, 0);
    assert.equal(low.threshold, 1);
    assert.equal(low.step, 1);
    assert.equal(low.bisectDepth, 0);
    const high = resolveSchematicPlacementOptions({}, {
        schematic_search_radius: 16,
        schematic_search_threshold: 4097,
        schematic_search_step: 16,
        schematic_search_bisect_depth: 3,
        schematic_search_options: 5,
        schematic_search_min_spacing: 32,
        schematic_search_max_tier: 'destructive',
        schematic_continuation_policy: 'off',
    });
    assert.equal(high.radius, 16);
    assert.equal(high.threshold, 4097);
    assert.equal(high.step, 16);
    assert.equal(high.bisectDepth, 3);
    assert.equal(high.options, 5);
    assert.equal(high.minSpacing, 32);
    assert.equal(high.maxTier, 'destructive');
    assert.equal(high.continuationPolicy, 'off');
});

test('invalid numeric bounds, enum values, and non-integer numeric arguments are rejected', () => {
    const invalidArguments = [
        ['radius', -1], ['radius', 17], ['threshold', 0], ['threshold', 4098],
        ['step', 0], ['step', 17], ['bisectDepth', -1], ['bisectDepth', 4], ['radius', 1.2],
        ['options', 0], ['options', 6], ['options', 1.5], ['minSpacing', 1], ['minSpacing', 33],
        ['minSpacing', 2.5],
        ['mode', 'unknown'], ['mode', 'BALANCED'], ['mode', 'balanced'], ['continuationPolicy', 'later'],
        ['strategy', 'random'], ['selection', 'best'],
    ];
    for (const [key, value] of invalidArguments) {
        assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}));
    }
});

test('destructive and grading remain distinct after settings and command mode precedence', () => {
    assert.equal(resolveSchematicPlacementOptions({}, { schematic_placement_mode: 'destructive' }).mode, 'destructive');
    assert.equal(resolveSchematicPlacementOptions({ mode: 'grading' }, {}).mode, 'grading');
    assert.equal(resolveSchematicPlacementOptions({ mode: 'delicate' }, { schematic_placement_mode: 'grading' }).mode, 'delicate');
});

test('effective clearing mode enables reviewed vegetation clearing; delicate and raise never do', () => {
    assert.equal(resolveSchematicPlacementOptions({}, { schematic_placement_mode: 'clearing' })
        .allowsReviewedVegetationClearing, true);
    for (const mode of ['delicate', 'raise']) {
        assert.equal(resolveSchematicPlacementOptions({ mode }, { schematic_placement_mode: 'clearing' })
            .allowsReviewedVegetationClearing, false);
    }
    assert.equal(resolveSchematicPlacementOptions({}, {}).allowsReviewedVegetationClearing, false);
});

test('grading budgets follow command, settings, and built-in precedence independently', () => {
    const configured = {
        schematic_grading_max_cut: 5, schematic_grading_max_fill: 6,
        schematic_grading_max_reads: 8192, schematic_grading_max_edits: 256,
    };
    const options = resolveSchematicPlacementOptions({ gradingMaxCut: 3, gradingMaxReads: 4096 }, configured);
    assert.deepEqual([options.gradingMaxCut, options.gradingMaxFill, options.gradingMaxReads, options.gradingMaxEdits],
        [3, 6, 4096, 256]);
    assert.deepEqual([options.sources.gradingMaxCut, options.sources.gradingMaxFill,
        options.sources.gradingMaxReads, options.sources.gradingMaxEdits],
    ['argument', 'settings', 'argument', 'settings']);
    assert.deepEqual([resolveSchematicPlacementOptions({}, {}).gradingMaxCut,
        resolveSchematicPlacementOptions({}, {}).gradingMaxFill,
        resolveSchematicPlacementOptions({}, {}).gradingMaxReads,
        resolveSchematicPlacementOptions({}, {}).gradingMaxEdits], [2, 2, 4096, 128]);
});

test('removed balanced search keys are rejected instead of silently ignored or aliased', () => {
    for (const key of ['schematic_balanced_radius', 'schematic_balanced_threshold',
        'schematic_balanced_strategy', 'schematic_balanced_step', 'schematic_balanced_policy',
        'schematic_balanced_bisect_depth']) {
        assert.throws(() => resolveSchematicPlacementOptions({ radius: 2 }, { [key]: 12 }),
            { code: 'SCHEMATIC_INVALID_CONFIG', field: key });
        assert.throws(() => resolveSchematicPlacementOptions({ [key]: 12 }, {}),
            { code: 'SCHEMATIC_INVALID_OPTION', field: key });
    }
});

test('grading budgets accept zero vertical depths and exact positive safe-integer boundaries', () => {
    const resolved = resolveSchematicPlacementOptions({ gradingMaxCut: 0, gradingMaxFill: 0,
        gradingMaxReads: Number.MAX_SAFE_INTEGER, gradingMaxEdits: Number.MAX_SAFE_INTEGER }, {});
    assert.deepEqual([resolved.gradingMaxCut, resolved.gradingMaxFill,
        resolved.gradingMaxReads, resolved.gradingMaxEdits], [0, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
    assert.equal(resolved.sources.gradingMaxCut, 'argument');
    assert.equal(resolved.sources.gradingMaxFill, 'argument');
});

test('invalid grading budgets reject both arguments and configuration, including zero read/edit budgets', () => {
    for (const [key, value] of [
        ['gradingMaxCut', -1], ['gradingMaxCut', 1.5], ['gradingMaxCut', Infinity],
        ['gradingMaxFill', -1], ['gradingMaxFill', Number.NaN], ['gradingMaxReads', 0],
        ['gradingMaxReads', 1.1], ['gradingMaxEdits', 0], ['gradingMaxEdits', Number.MAX_SAFE_INTEGER + 1],
    ]) assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}));

    for (const [setting, value] of [
        ['schematic_grading_max_cut', -1], ['schematic_grading_max_fill', 0.5],
        ['schematic_grading_max_reads', 0], ['schematic_grading_max_edits', Infinity],
    ]) assert.throws(() => resolveSchematicPlacementOptions({}, { [setting]: value }),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.message.includes(setting));
});

test('new modes resolve as distinct explicit policies without enabling vegetation clearing', () => {
    for (const mode of ['destructive', 'grading']) {
        const resolved = resolveSchematicPlacementOptions({ mode }, {});
        assert.equal(resolved.mode, mode);
        assert.equal(resolved.modeSource, 'argument');
        assert.equal(resolved.allowsReviewedVegetationClearing, false);
        assert.equal(resolved.allowsDestructiveClassification, mode === 'destructive');
        assert.equal(resolved.allowsGradingClassification, mode === 'grading');
    }
});
