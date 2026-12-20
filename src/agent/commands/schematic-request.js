const BANG_REQUEST = /!(buildSchematic|continueSchematic)(?![\w])/i;
const ADDRESS = /^([^,\r\n]{1,64}),\s*(.*)$/s;
const ACTION_START = /^(?:build|continue)(?:\b|$)/i;
const FORBIDDEN_PUNCTUATION = new Set(['"', "'", '`', '(', ')', '{', '}', '[', ']', ';', '|', '&', '<', '>', '\\']);
const SEGMENT = /^[\p{L}\p{N}_.-]+$/u;
const MODES = new Set(['delicate', 'raise', 'balanced', 'grading', 'destructive']);
const DIRECTIONS = new Set(['north', 'east', 'south', 'west']);
const BALANCED_OPTIONS = new Set(['radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth']);
const GRADING_OPTIONS = new Set(['gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits']);
const INTEGER_OPTIONS = new Set(['radius', 'threshold', 'step', 'bisectDepth', ...GRADING_OPTIONS]);
const ASSIGNMENT_KEYS = new Set([...BALANCED_OPTIONS, ...GRADING_OPTIONS, 'x', 'y', 'z']);

const error = (message) => ({ kind: 'error', message: `Schematic request refused: ${message}` });
const isControlCharacter = (character) => {
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};
const hasForbiddenSyntax = (value) => Array.from(value).some((character) =>
    isControlCharacter(character) || FORBIDDEN_PUNCTUATION.has(character));

function isSegment(value) {
    return typeof value === 'string' && value !== '.' && value !== '..' && SEGMENT.test(value);
}

function splitSelection(token) {
    const slash = token.indexOf('/');
    if (slash <= 0 || slash !== token.lastIndexOf('/') || slash === token.length - 1) return null;
    const pack = token.slice(0, slash);
    const name = token.slice(slash + 1);
    return isSegment(pack) && isSegment(name) ? { pack, name } : null;
}

function parseAssignments(tokens, params) {
    const seen = new Set();
    for (const token of tokens) {
        const equals = token.indexOf('=');
        if (equals <= 0 || equals !== token.lastIndexOf('=')) return error(`unknown option or trailing text '${token}'.`);
        const key = token.slice(0, equals);
        const rawValue = token.slice(equals + 1);
        if (!ASSIGNMENT_KEYS.has(key)) return error(`unknown option '${key}'.`);
        if (seen.has(key)) return error(`option '${key}' was supplied more than once.`);
        seen.add(key);
        if (!rawValue) return error(`option '${key}' requires a value.`);

        if (['x', 'y', 'z'].includes(key)) {
            if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rawValue)) {
                return error(`coordinate '${key}' must be a finite number.`);
            }
            const value = Number(rawValue);
            if (!Number.isFinite(value)) return error(`coordinate '${key}' must be a finite number.`);
            params[key] = value;
        } else if (INTEGER_OPTIONS.has(key)) {
            if (!/^\d+$/.test(rawValue)) return error(`option '${key}' must be a whole number.`);
            const value = Number(rawValue);
            if (!Number.isSafeInteger(value)) return error(`option '${key}' must be a safe whole number.`);
            params[key] = value;
        } else if (key === 'strategy') {
            if (!['all', 'stepped', 'bisect'].includes(rawValue)) return error(`strategy must be all, stepped, or bisect.`);
            params[key] = rawValue;
        } else if (key === 'selection') {
            if (!['first_valid', 'exhaustive'].includes(rawValue)) return error(`selection must be first_valid or exhaustive.`);
            params[key] = rawValue;
        }
    }
    return { kind: 'ok', params, seen };
}

function parseBuild(tokens, { bang, natural }) {
    let selection;
    let optionStart;
    if (bang) {
        if (tokens.length < 2) return error('build requires an exact pack and schematic name.');
        if (!isSegment(tokens[0]) || !isSegment(tokens[1])) return error('pack and schematic name must be exact single tokens.');
        selection = { pack: tokens[0], name: tokens[1] };
        optionStart = 2;
    } else {
        if (!tokens.length) return error('build requires an exact pack/name selection.');
        selection = splitSelection(tokens[0]);
        if (!selection) return error('build requires one exact pack/name token.');
        optionStart = 1;
    }

    const params = { ...selection };
    let modeSeen = false;
    let orientationSeen = false;
    const assignments = [];
    for (let index = optionStart; index < tokens.length; index++) {
        const token = tokens[index];
        const lowered = token.toLowerCase();
        if (MODES.has(lowered)) {
            if (modeSeen) return error('placement mode was supplied more than once.');
            modeSeen = true;
            params.mode = lowered;
            continue;
        }
        if (lowered === 'facing') {
            if (!natural) return error("'facing' is only used in addressed natural requests.");
            if (orientationSeen) return error('orientation was supplied more than once.');
            const direction = tokens[++index]?.toLowerCase();
            if (!DIRECTIONS.has(direction)) return error("'facing' must be followed by north, east, south, or west.");
            orientationSeen = true;
            params.orientation = direction;
            continue;
        }
        if (DIRECTIONS.has(lowered)) {
            if (orientationSeen) return error('orientation was supplied more than once.');
            orientationSeen = true;
            params.orientation = lowered;
            continue;
        }
        assignments.push(token);
    }

    const parsedAssignments = parseAssignments(assignments, params);
    if (parsedAssignments.kind === 'error') return parsedAssignments;
    if ([...parsedAssignments.seen].some((key) => BALANCED_OPTIONS.has(key)) && params.mode !== 'balanced') {
        return error('balanced search assignments require the balanced mode option.');
    }
    if ([...parsedAssignments.seen].some((key) => GRADING_OPTIONS.has(key)) && params.mode !== 'grading') {
        return error('grading budget assignments require the grading mode option.');
    }
    const coordinateCount = ['x', 'y', 'z'].filter((key) => parsedAssignments.seen.has(key)).length;
    if (coordinateCount !== 0 && coordinateCount !== 3) return error('coordinates x, y, and z must be supplied together.');
    return { kind: 'request', commandName: '!buildSchematic', params };
}

function parseContinue(tokens) {
    if (tokens.length !== 4 || tokens[0].toLowerCase() !== 'continue' || tokens[1].toLowerCase() !== 'the' ||
        tokens[2].toLowerCase() !== 'last' || tokens[3].toLowerCase() !== 'schematic') {
        return error('continue must be exactly “continue the last schematic” with no guessed coordinates or trailing options.');
    }
    return { kind: 'request', commandName: '!continueSchematic', params: {} };
}

function parseRequestBody(body, { bang }) {
    if (hasForbiddenSyntax(body)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
    const tokens = body.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return error('request is incomplete.');
    const action = tokens[0].toLowerCase();
    if (bang) {
        if (action === 'buildschematic') return parseBuild(tokens.slice(1), { bang: true, natural: false });
        if (action === 'continueschematic') return tokens.length === 1
            ? { kind: 'request', commandName: '!continueSchematic', params: {} }
            : error('!continueSchematic takes no arguments.');
    } else {
        if (action === 'build') return parseBuild(tokens.slice(1), { bang: false, natural: true });
        if (action === 'continue') return parseContinue(tokens);
    }
    return error('request must begin with build or continue.');
}

/**
 * Parse only the deliberately small player-facing schematic grammar.
 * @returns {{kind: 'no-match'} | {kind: 'other-bot'} | {kind: 'error', message: string} | {kind: 'request', commandName: string, params: Object}}
 */
export function parseSchematicRequest(message, { botName = '', knownBotNames = [] } = {}) {
    if (typeof message !== 'string' || message.length === 0) return { kind: 'no-match' };
    const trimmed = message.trim();
    const leading = message.indexOf(trimmed);
    const bang = BANG_REQUEST.exec(message);
    if (bang) {
        if (bang.index !== leading) return error('a schematic bang request must be the entire message.');
        if (hasForbiddenSyntax(message)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
        return parseRequestBody(`${bang[1]} ${message.slice(bang.index + bang[0].length)}`, { bang: true });
    }

    const address = ADDRESS.exec(message);
    // Ignore control prefixes only when identifying the action; reject the original message below.
    let actionBody = address?.[2].trimStart() ?? '';
    while (actionBody && isControlCharacter(actionBody[0])) {
        actionBody = actionBody.slice(1).trimStart();
    }
    if (!address || !ACTION_START.test(actionBody)) return { kind: 'no-match' };
    const addressedName = address[1].trim();
    const knownNames = new Set([botName, ...knownBotNames].filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));
    if (!knownNames.has(addressedName.toLowerCase())) return { kind: 'no-match' };
    if (addressedName.toLowerCase() !== String(botName).toLowerCase()) return { kind: 'other-bot' };
    if (hasForbiddenSyntax(message)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
    return parseRequestBody(address[2], { bang: false, natural: true });
}
