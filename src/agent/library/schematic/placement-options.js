import settings from '../../settings.js';

export const DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS = Object.freeze({
    mode: 'delicate',
    continuationPolicy: 'ask',
    radius: 4,
    threshold: 9,
    strategy: 'stepped',
    step: 2,
    selection: 'first_valid',
    bisectDepth: 2,
    gradingMaxCut: 2,
    gradingMaxFill: 2,
    gradingMaxReads: 4096,
    gradingMaxEdits: 128,
});

export const SCHEMATIC_PLACEMENT_MODES = Object.freeze([
    'delicate', 'raise', 'balanced', 'grading', 'destructive',
]);

const OPTION_DEFINITIONS = Object.freeze([
    { argument: 'mode', setting: 'schematic_placement_mode', fallback: 'mode' },
    { argument: 'continuationPolicy', setting: 'schematic_continuation_policy', fallback: 'continuationPolicy' },
    { argument: 'radius', setting: 'schematic_balanced_radius', fallback: 'radius' },
    { argument: 'threshold', setting: 'schematic_balanced_threshold', fallback: 'threshold' },
    { argument: 'strategy', setting: 'schematic_balanced_strategy', fallback: 'strategy' },
    { argument: 'step', setting: 'schematic_balanced_step', fallback: 'step' },
    { argument: 'selection', setting: 'schematic_balanced_policy', fallback: 'selection' },
    { argument: 'bisectDepth', setting: 'schematic_balanced_bisect_depth', fallback: 'bisectDepth' },
    { argument: 'gradingMaxCut', setting: 'schematic_grading_max_cut', fallback: 'gradingMaxCut' },
    { argument: 'gradingMaxFill', setting: 'schematic_grading_max_fill', fallback: 'gradingMaxFill' },
    { argument: 'gradingMaxReads', setting: 'schematic_grading_max_reads', fallback: 'gradingMaxReads' },
    { argument: 'gradingMaxEdits', setting: 'schematic_grading_max_edits', fallback: 'gradingMaxEdits' },
]);

export class SchematicPlacementOptionsError extends TypeError {
    constructor(code, field, message) {
        super(message);
        this.name = 'SchematicPlacementOptionsError';
        this.code = code;
        this.field = field;
    }
}

function fail(code, field, message) {
    throw new SchematicPlacementOptionsError(code, field, message);
}

function validateValue(argument, value, source) {
    const label = source === 'settings' ? `setting ${OPTION_DEFINITIONS.find(({ argument: key }) => key === argument).setting}` : `option ${argument}`;
    if (argument === 'mode') {
        if (!SCHEMATIC_PLACEMENT_MODES.includes(value)) {
            fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
                `${label} must be delicate, raise, balanced, grading, or destructive`);
        }
        return;
    }

    const valid = {
        continuationPolicy: () => ['ask', 'allow', 'deny', 'off'].includes(value),
        radius: () => Number.isSafeInteger(value) && value >= 0 && value <= 16,
        threshold: () => Number.isSafeInteger(value) && value >= 1 && value <= 4097,
        strategy: () => ['all', 'stepped', 'bisect'].includes(value),
        step: () => Number.isSafeInteger(value) && value >= 1 && value <= 16,
        selection: () => ['first_valid', 'exhaustive'].includes(value),
        bisectDepth: () => Number.isSafeInteger(value) && value >= 0 && value <= 3,
        gradingMaxCut: () => Number.isSafeInteger(value) && value >= 0,
        gradingMaxFill: () => Number.isSafeInteger(value) && value >= 0,
        gradingMaxReads: () => Number.isSafeInteger(value) && value > 0,
        gradingMaxEdits: () => Number.isSafeInteger(value) && value > 0,
    }[argument]();
    if (!valid) {
        const ranges = {
            continuationPolicy: 'ask, allow, deny, or off',
            radius: 'an integer from 0 to 16',
            threshold: 'an integer from 1 to 4097',
            strategy: 'all, stepped, or bisect',
            step: 'an integer from 1 to 16',
            selection: 'first_valid or exhaustive',
            bisectDepth: 'an integer from 0 to 3',
            gradingMaxCut: 'a nonnegative safe integer (zero disables cutting)',
            gradingMaxFill: 'a nonnegative safe integer (zero disables filling)',
            gradingMaxReads: 'a positive safe integer',
            gradingMaxEdits: 'a positive safe integer',
        };
        fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
            `${label} must be ${ranges[argument]}`);
    }
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }
}

/** Resolve command options over local settings over built-ins, validating every configured value first. */
export function resolveSchematicPlacementOptions(namedArgs = {}, config = settings) {
    requireObject(namedArgs, 'named schematic options');
    requireObject(config, 'schematic settings');

    // A bad local value is a configuration error even when a command supplies an override.
    for (const { argument, setting } of OPTION_DEFINITIONS) {
        const configuredValue = config[setting];
        if (configuredValue !== undefined && configuredValue !== null) {
            validateValue(argument, configuredValue, 'settings');
        }
    }

    const resolved = {};
    const sources = {};
    for (const { argument, setting, fallback } of OPTION_DEFINITIONS) {
        const explicitValue = namedArgs[argument];
        const configuredValue = config[setting];
        if (explicitValue !== undefined && explicitValue !== null) {
            validateValue(argument, explicitValue, 'argument');
            resolved[argument] = explicitValue;
            sources[argument] = 'argument';
        } else if (configuredValue !== undefined && configuredValue !== null) {
            resolved[argument] = configuredValue;
            sources[argument] = 'settings';
        } else {
            resolved[argument] = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[fallback];
            sources[argument] = 'default';
        }
    }

    return Object.freeze({
        ...resolved,
        modeSource: sources.mode,
        sources: Object.freeze(sources),
        allowsReviewedVegetationClearing: resolved.mode === 'balanced',
        allowsDestructiveClassification: resolved.mode === 'destructive',
        allowsGradingClassification: resolved.mode === 'grading',
    });
}
