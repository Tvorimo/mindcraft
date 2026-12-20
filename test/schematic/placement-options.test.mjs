import test from 'node:test';
import assert from 'node:assert/strict';
import settings from '../../settings.js';
import {
    DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
    resolveSchematicPlacementOptions,
} from '../../src/agent/library/schematic/placement-options.js';

const SETTING_KEYS = [
    'schematic_placement_mode',
    'schematic_continuation_policy',
    'schematic_balanced_radius',
    'schematic_balanced_threshold',
    'schematic_balanced_strategy',
    'schematic_balanced_step',
    'schematic_balanced_policy',
    'schematic_balanced_bisect_depth',
];

test('all eight local settings exist and absent configuration resolves to the built-in defaults', () => {
    assert.deepEqual(SETTING_KEYS.map((key) => settings[key]), [
        'delicate', 'ask', 4, 9, 'stepped', 2, 'first_valid', 2,
    ]);
    assert.deepEqual(resolveSchematicPlacementOptions({}, {}), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        modeSource: 'default',
        sources: {
            mode: 'default', continuationPolicy: 'default', radius: 'default', threshold: 'default',
            strategy: 'default', step: 'default', selection: 'default', bisectDepth: 'default',
        },
        allowsReviewedVegetationClearing: false,
    });
});

test('each setting resolves to its corresponding effective option and records its source', () => {
    const configured = {
        schematic_placement_mode: 'balanced',
        schematic_continuation_policy: 'allow',
        schematic_balanced_radius: 6,
        schematic_balanced_threshold: 21,
        schematic_balanced_strategy: 'bisect',
        schematic_balanced_step: 5,
        schematic_balanced_policy: 'exhaustive',
        schematic_balanced_bisect_depth: 3,
    };
    const result = resolveSchematicPlacementOptions({}, configured);
    assert.deepEqual(Object.fromEntries(Object.entries(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map(([key]) => [key, result[key]])), {
        mode: 'balanced', continuationPolicy: 'allow', radius: 6, threshold: 21,
        strategy: 'bisect', step: 5, selection: 'exhaustive', bisectDepth: 3,
    });
    assert.equal(result.modeSource, 'settings');
    assert.ok(Object.values(result.sources).every((source) => source === 'settings'));
    assert.equal(result.allowsReviewedVegetationClearing, true);
});

test('named arguments override settings, which override defaults, independently for all eight fields', () => {
    const configured = {
        schematic_placement_mode: 'balanced', schematic_continuation_policy: 'deny',
        schematic_balanced_radius: 6, schematic_balanced_threshold: 19,
        schematic_balanced_strategy: 'all', schematic_balanced_step: 4,
        schematic_balanced_policy: 'exhaustive', schematic_balanced_bisect_depth: 1,
    };
    const arguments_ = {
        mode: 'raise', continuationPolicy: 'off', radius: 0, threshold: 2,
        strategy: 'stepped', step: 1, selection: 'first_valid', bisectDepth: 0,
    };
    const result = resolveSchematicPlacementOptions(arguments_, configured);
    assert.deepEqual(Object.fromEntries(Object.entries(arguments_).map(([key]) => [key, result[key]])), arguments_);
    assert.equal(result.modeSource, 'argument');
    assert.ok(Object.values(result.sources).every((source) => source === 'argument'));
    assert.equal(result.allowsReviewedVegetationClearing, false);

    const mixed = resolveSchematicPlacementOptions({ radius: 0 }, { schematic_balanced_radius: 6 });
    assert.equal(mixed.radius, 0);
    assert.equal(mixed.sources.radius, 'argument');
    assert.equal(mixed.threshold, 9);
    assert.equal(mixed.sources.threshold, 'default');
});

test('omitted and null named fields inherit settings or defaults without discarding radius zero', () => {
    const fromSettings = resolveSchematicPlacementOptions({ mode: null, radius: null }, {
        schematic_placement_mode: 'balanced', schematic_balanced_radius: 7,
    });
    assert.equal(fromSettings.mode, 'balanced');
    assert.equal(fromSettings.modeSource, 'settings');
    assert.equal(fromSettings.radius, 7);

    const zero = resolveSchematicPlacementOptions({ radius: 0 }, { schematic_balanced_radius: 8 });
    assert.equal(zero.radius, 0);
    assert.equal(zero.sources.radius, 'argument');
});

test('every setting is fully validated even when a valid named argument overrides it', () => {
    const invalidSettings = [
        ['schematic_placement_mode', 'unknown', { mode: 'delicate' }],
        ['schematic_continuation_policy', 'sometimes', { continuationPolicy: 'ask' }],
        ['schematic_balanced_radius', -1, { radius: 0 }],
        ['schematic_balanced_threshold', 4098, { threshold: 1 }],
        ['schematic_balanced_strategy', 'random', { strategy: 'all' }],
        ['schematic_balanced_step', 1.5, { step: 1 }],
        ['schematic_balanced_policy', 'best', { selection: 'first_valid' }],
        ['schematic_balanced_bisect_depth', 4, { bisectDepth: 0 }],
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
        schematic_balanced_radius: 0,
        schematic_balanced_threshold: 1,
        schematic_balanced_step: 1,
        schematic_balanced_bisect_depth: 0,
    });
    assert.equal(low.radius, 0);
    assert.equal(low.threshold, 1);
    assert.equal(low.step, 1);
    assert.equal(low.bisectDepth, 0);
    const high = resolveSchematicPlacementOptions({}, {
        schematic_balanced_radius: 16,
        schematic_balanced_threshold: 4097,
        schematic_balanced_step: 16,
        schematic_balanced_bisect_depth: 3,
        schematic_continuation_policy: 'off',
    });
    assert.equal(high.radius, 16);
    assert.equal(high.threshold, 4097);
    assert.equal(high.step, 16);
    assert.equal(high.bisectDepth, 3);
    assert.equal(high.continuationPolicy, 'off');
});

test('invalid numeric bounds, enum values, and non-integer numeric arguments are rejected', () => {
    const invalidArguments = [
        ['radius', -1], ['radius', 17], ['threshold', 0], ['threshold', 4098],
        ['step', 0], ['step', 17], ['bisectDepth', -1], ['bisectDepth', 4], ['radius', 1.2],
        ['mode', 'destructive'], ['mode', 'BALANCED'], ['continuationPolicy', 'later'],
        ['strategy', 'random'], ['selection', 'best'],
    ];
    for (const [key, value] of invalidArguments) {
        assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}));
    }
});

test('destructive mode in settings or named arguments refuses before falling back or enabling clearing', () => {
    for (const resolve of [
        () => resolveSchematicPlacementOptions({}, { schematic_placement_mode: 'destructive' }),
        () => resolveSchematicPlacementOptions({ mode: 'destructive' }, {}),
        () => resolveSchematicPlacementOptions({ mode: 'delicate' }, { schematic_placement_mode: 'destructive' }),
    ]) {
        assert.throws(resolve, (error) => {
            assert.equal(error.code, 'SCHEMATIC_DESTRUCTIVE_NOT_ENABLED');
            assert.match(error.message, /not yet enabled/i);
            return true;
        });
    }
});

test('effective balanced configuration conveys vegetation-clearing intent; delicate and raise never do', () => {
    assert.equal(resolveSchematicPlacementOptions({}, { schematic_placement_mode: 'balanced' })
        .allowsReviewedVegetationClearing, true);
    for (const mode of ['delicate', 'raise']) {
        assert.equal(resolveSchematicPlacementOptions({ mode }, { schematic_placement_mode: 'balanced' })
            .allowsReviewedVegetationClearing, false);
    }
    assert.equal(resolveSchematicPlacementOptions({}, {}).allowsReviewedVegetationClearing, false);
});
