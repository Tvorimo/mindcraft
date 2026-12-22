const BANG_REQUEST = /!(findSchematicSite|buildSchematic|continueSchematic)(?![\w])/i;
const ADDRESS = /^([^,\r\n]{1,64}),\s*(.*)$/s;
const ACTION_START = /^(?:(?:could you please\s+)?(?:where can you build|find|check|build|use|go with|continue|resume|finish)\b)/i;
const FORBIDDEN_PUNCTUATION = new Set(['"', '`', '(', ')', '{', '}', '[', ']', ';', '|', '&', '<', '>', '\\']);
const SEGMENT = /^[\p{L}\p{N}_.-]+$/u;
const DIRECTIONS = new Set(['north', 'east', 'south', 'west']);
const SEARCH_OPTIONS = new Set(['radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth']);
const GRADING_OPTIONS = new Set(['gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits']);
const INTEGER_OPTIONS = new Set(['radius', 'threshold', 'step', 'bisectDepth', 'options', ...GRADING_OPTIONS]);
const ASSIGNMENT_KEYS = new Set([...SEARCH_OPTIONS, ...GRADING_OPTIONS, 'x', 'y', 'z', 'option', 'options', 'maxTier', 'orientation', 'mode', 'search']);
const POLICIES = new Set(['delicate', 'clearing', 'raise', 'grading', 'destructive']);

const phraseTable = (entries) => entries.map(([phrase, value]) => ({
    words: phrase.toLowerCase().split(/\s+/), value,
})).sort((left, right) => right.words.length - left.words.length ||
    right.words.join(' ').length - left.words.join(' ').length);

const ACTION_PHRASES = phraseTable([
    ['where can you build', 'find'], ['find a flat spot', 'find-search'], ['find a spot', 'find'],
    ['check', 'find'], ['find', 'find'], ['build option', 'select'], ['use spot', 'select'],
    ['go with', 'select'], ['continue the last schematic', 'continue'], ['continue building', 'continue'],
    ['resume the build', 'continue'], ['resume building', 'continue'], ['finish the schematic', 'continue'],
    ['finish schematic', 'continue'], ['continue', 'continue'], ['resume', 'continue'], ['finish', 'continue'],
    ['build', 'build'],
]);
const POLICY_PHRASES = phraseTable([
    ["don't dig", 'delicate'], ['without clearing', 'delicate'], ['exact', 'delicate'], ['delicate', 'delicate'],
    ['clear vegetation', 'clearing'], ['clear plants', 'clearing'], ['clear grass', 'clearing'], ['clearing', 'clearing'],
    ['with a foundation', 'raise'], ['above ground', 'raise'], ['raise', 'raise'], ['lift', 'raise'],
    ['level the ground', 'grading'], ['flatten terrain', 'grading'], ['grade the slope', 'grading'], ['grading', 'grading'],
    ['demolish and rebuild', 'destructive'], ['tear down and build', 'destructive'],
    ['replace existing', 'destructive'], ['destructive', 'destructive'],
]);
const SEARCH_PHRASES = phraseTable([
    ['find a flat spot', 'search'], ['search', 'search'], ['nearby', 'search'],
]);
const FILLER_PHRASES = phraseTable([
    ['could you please', 'filler'], ['a cozy cottage', 'filler'], ['cozy cottage', 'filler'],
    ['around here', 'filler'], ['please', 'filler'], ['nearby', 'filler'], ['for', 'filler'],
]);
const POLITE_PREFIX_PHRASES = phraseTable([['could you please', 'filler']]);
const DEMOLITION_PHRASES = phraseTable([['including demolition', 'destructive']]);
const ORIENTATION_PHRASES = phraseTable([
    ['facing north', 'north'], ['facing east', 'east'], ['facing south', 'south'], ['facing west', 'west'],
    ['rotated north', 'north'], ['rotated east', 'east'], ['rotated south', 'south'], ['rotated west', 'west'],
    ['to the north', 'north'], ['to the east', 'east'], ['to the south', 'south'], ['to the west', 'west'],
]);
const CONTINUATION_PHRASES = phraseTable([
    ['continue the last schematic', 'continue'], ['continue building', 'continue'],
    ['resume the build', 'continue'], ['resume building', 'continue'],
    ['finish the schematic', 'continue'], ['finish schematic', 'continue'],
]);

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

function matchPhrase(tokens, start, table) {
    for (const entry of table) {
        if (entry.words.every((word, offset) => tokens[start + offset]?.toLowerCase() === word)) {
            return { entry, length: entry.words.length };
        }
    }
    return null;
}

function parseNumber(rawValue, label) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rawValue)) {
        return { error: `${label} must be a finite number.` };
    }
    const value = Number(rawValue);
    return Number.isFinite(value) ? { value } : { error: `${label} must be a finite number.` };
}

function parseAssignment(token, params, seen) {
    const equals = token.indexOf('=');
    if (equals <= 0 || equals !== token.lastIndexOf('=')) return error(`unknown option or trailing text '${token}'.`);
    const key = token.slice(0, equals);
    const rawValue = token.slice(equals + 1);
    if (!ASSIGNMENT_KEYS.has(key)) return error(`unknown option '${key}'.`);
    if (seen.has(key)) return error(`option '${key}' was supplied more than once.`);
    seen.add(key);
    if (!rawValue) return error(`option '${key}' requires a value.`);

    if (['x', 'y', 'z'].includes(key)) {
        const parsed = parseNumber(rawValue, `coordinate '${key}'`);
        if (parsed.error) return error(parsed.error);
        params[key] = parsed.value;
    } else if (INTEGER_OPTIONS.has(key)) {
        if (!/^\d+$/.test(rawValue)) return error(`option '${key}' must be a whole number.`);
        const value = Number(rawValue);
        if (!Number.isSafeInteger(value)) return error(`option '${key}' must be a safe whole number.`);
        if (key === 'options' && (value < 1 || value > 5)) return error('options must be between 1 and 5.');
        params[key] = value;
    } else if (key === 'strategy') {
        if (!['all', 'stepped', 'bisect'].includes(rawValue)) return error('strategy must be all, stepped, or bisect.');
        params[key] = rawValue;
    } else if (key === 'selection') {
        if (!['first_valid', 'exhaustive'].includes(rawValue)) return error('selection must be first_valid or exhaustive.');
        params[key] = rawValue;
    } else if (key === 'maxTier') {
        if (!POLICIES.has(rawValue)) return error('maxTier must be delicate, clearing, raise, grading, or destructive.');
        params[key] = rawValue;
    } else if (key === 'mode') {
        if (!POLICIES.has(rawValue)) return error('mode must be delicate, clearing, raise, grading, or destructive.');
        params[key] = rawValue;
    } else if (key === 'orientation') {
        if (!DIRECTIONS.has(rawValue)) return error('orientation must be north, east, south, or west.');
        params[key] = rawValue;
    } else if (key === 'search') {
        if (!['true', 'false'].includes(rawValue)) return error('search must be true or false.');
        params[key] = rawValue === 'true';
    } else if (key === 'option') {
        if (!/^\d+$/.test(rawValue) || !Number.isSafeInteger(Number(rawValue)) || Number(rawValue) < 1) {
            return error('option must be a positive whole number.');
        }
        params[key] = Number(rawValue);
    }
    return null;
}

function selectorAt(tokens, index) {
    const exact = splitSelection(tokens[index] ?? '');
    if (exact) return { selection: exact, start: index, end: index + 1 };
    const current = tokens[index] ?? '';
    const prefix = current.startsWith('#') ? current.slice(1) : current;
    if (!/^\d+$/.test(prefix) || !['of', 'from'].includes(tokens[index + 1]?.toLowerCase()) || !isSegment(tokens[index + 2])) return null;
    const start = tokens[index - 1]?.toLowerCase() === 'schematic' ? index - 1 : index;
    return { selection: { pack: tokens[index + 2], prefix }, start, end: index + 3 };
}

function findSelector(tokens) {
    const matches = [];
    for (let index = 0; index < tokens.length; index++) {
        const candidate = selectorAt(tokens, index);
        if (candidate) matches.push(candidate);
    }
    if (matches.length > 1) return { error: 'multiple schematic selectors were supplied.' };
    return matches[0] ?? null;
}

function setUnique(params, seen, key, value, description) {
    if (seen.has(key)) return error(`${description} was supplied more than once or conflicts with another intent.`);
    seen.add(key);
    params[key] = value;
    return null;
}

function parseModifiers(tokens, params, { natural, finder, anchored }) {
    const consumed = tokens.map(() => false);
    const assignableKeys = new Set(['options', 'maxTier', 'mode', 'orientation', 'x', 'y', 'z', 'option', 'search',
        ...SEARCH_OPTIONS, ...GRADING_OPTIONS]);
    const seen = new Set(Object.keys(params).filter((key) => assignableKeys.has(key)));
    let policyIntent;
    let searchIntent = false;
    const consume = (start, length) => {
        for (let offset = 0; offset < length; offset++) consumed[start + offset] = true;
    };

    for (let index = 0; index < tokens.length; index++) {
        if (consumed[index]) continue;
        if (tokens[index].toLowerCase() === 'at') {
            if (!natural) return error("'at' coordinate phrases are only supported in addressed natural requests.");
            if (consumed[index + 1]) return error('coordinates were supplied more than once.');
            const remaining = tokens.slice(index + 1, index + 4);
            let coordinateTokens;
            if (remaining.length === 3 && remaining.every((token) => /^[xyz]=/i.test(token))) {
                coordinateTokens = remaining;
            } else if (remaining.length === 3 && remaining.every((token) => !token.includes('='))) {
                coordinateTokens = remaining.map((token, offset) => `${['x', 'y', 'z'][offset]}=${token}`);
            } else {
                return error('at requires exactly three finite coordinates: x y z or x=… y=… z=….');
            }
            for (const coordinate of coordinateTokens) {
                const failure = parseAssignment(coordinate, params, seen);
                if (failure) return failure;
            }
            consume(index, 4);
            continue;
        }

        const orientation = natural ? matchPhrase(tokens, index, ORIENTATION_PHRASES) : null;
        if (orientation) {
            const failure = setUnique(params, seen, 'orientation', orientation.entry.value, 'orientation');
            if (failure) return failure;
            consume(index, orientation.length);
            continue;
        }
        const lowered = tokens[index].toLowerCase();
        if (DIRECTIONS.has(lowered)) {
            const failure = setUnique(params, seen, 'orientation', lowered, 'orientation');
            if (failure) return failure;
            consume(index, 1);
            continue;
        }

        const policy = matchPhrase(tokens, index, POLICY_PHRASES);
        if (policy) {
            if (policyIntent) return error(policyIntent === policy.entry.value
                ? 'preparation policy intent was supplied more than once.'
                : `conflicting preparation policy intents '${policyIntent}' and '${policy.entry.value}'.`);
            policyIntent = policy.entry.value;
            consume(index, policy.length);
            continue;
        }
        const demolitionPhrase = matchPhrase(tokens, index, DEMOLITION_PHRASES);
        if (demolitionPhrase) {
            if (!finder) return error("'including demolition' is only supported for site discovery.");
            const failure = setUnique(params, seen, 'maxTier', 'destructive', 'maximum tier');
            if (failure) return failure;
            consume(index, demolitionPhrase.length);
            continue;
        }
        const search = matchPhrase(tokens, index, SEARCH_PHRASES);
        if (search) {
            searchIntent = true;
            consume(index, search.length);
            continue;
        }
        const assignment = tokens[index].includes('=') ? tokens[index] : null;
        if (assignment) {
            const failure = parseAssignment(assignment, params, seen);
            if (failure) return failure;
            consume(index, 1);
        }
    }

    if (policyIntent) {
        const targetKey = finder ? 'maxTier' : 'mode';
        const failure = setUnique(params, seen, targetKey, policyIntent, finder ? 'maximum tier/policy intent' : 'placement mode');
        if (failure) return failure;
    }
    if (searchIntent) {
        if (params.search === false) return error('search was disabled but a search phrase was also supplied.');
        params.search = true;
    }

    if (anchored) {
        for (let index = 0; index < tokens.length; index++) {
            if (consumed[index]) continue;
            const filler = matchPhrase(tokens, index, FILLER_PHRASES);
            if (filler) consume(index, filler.length);
        }
    }
    const unexpected = tokens.findIndex((_, index) => !consumed[index]);
    if (unexpected >= 0) return error(`unsupported or trailing syntax '${tokens[unexpected]}'.`);

    const coordinateCount = ['x', 'y', 'z'].filter((key) => seen.has(key)).length;
    if (coordinateCount !== 0 && coordinateCount !== 3) return error('coordinates x, y, and z must be supplied together.');
    if ([...seen].some((key) => GRADING_OPTIONS.has(key)) && params.mode !== 'grading') {
        return error('grading budget assignments require the grading mode option.');
    }
    return { kind: 'ok', seen };
}

function parseNaturalSelector(tokens, { action, requestedCount }) {
    let working = tokens.slice();
    if (action === 'find' && /^\d+$/.test(working[0] ?? '')) {
        const value = Number(working[0]);
        if (!Number.isSafeInteger(value) || value < 1 || value > 5) return { error: 'site count must be between 1 and 5.' };
        requestedCount.value = value;
        working.shift();
        if (['spots', 'places'].includes(working[0]?.toLowerCase())) working.shift();
    }
    const selector = findSelector(working);
    if (selector?.error) return { error: selector.error };
    if (!selector) return { error: 'request requires one exact pack/name or pack-scoped numeric filename prefix.' };
    const remaining = [...working.slice(0, selector.start), ...working.slice(selector.end)];
    return { selection: selector.selection, remaining };
}

function parseNaturalBody(body) {
    const trimmed = body.trim();
    const finderQuestion = /^(?:(?:could you please)\s+)?(?:where can you build|find|check)\b/i.test(trimmed) &&
        trimmed.endsWith('?') && !trimmed.endsWith('??');
    if (finderQuestion) body = trimmed.slice(0, -1);
    if (hasForbiddenSyntax(body)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
    const tokens = body.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return error('request is incomplete.');
    let start = 0;
    const polite = matchPhrase(tokens, 0, POLITE_PREFIX_PHRASES);
    if (polite) start = polite.length;
    const actionMatch = matchPhrase(tokens, start, ACTION_PHRASES);
    if (!actionMatch) return error('request must begin with a supported schematic action.');
    const action = actionMatch.entry.value;
    let remaining = tokens.slice(start + actionMatch.length);
    if (action === 'continue') {
        const continuation = matchPhrase(tokens, start, CONTINUATION_PHRASES);
        if (!continuation || start + continuation.length !== tokens.length) {
            return error('continuation must be an explicit continue, resume, or finish phrase with no trailing options.');
        }
        return { kind: 'request', commandName: '!continueSchematic', params: {} };
    }
    if (action === 'select') {
        const raw = remaining[0]?.replace(/^#/, '');
        if (remaining.length !== 1 || !/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
            return error('option selection requires one positive whole-number index and no overrides.');
        }
        return { kind: 'request', commandName: '!buildSchematic', params: { option: Number(raw) } };
    }
    const finder = action === 'find' || action === 'find-search';
    const requestedCount = { value: undefined };
    let selection;
    if (finder) {
        const parsed = parseNaturalSelector(remaining, { action: 'find', requestedCount });
        if (parsed.error) return error(parsed.error);
        selection = parsed.selection;
        remaining = parsed.remaining;
    } else {
        const found = findSelector(remaining);
        if (found?.error) return error(found.error);
        if (!found) {
            if (remaining[0]?.toLowerCase() === 'option' || remaining[0]?.startsWith('#')) {
                const selected = remaining[0]?.toLowerCase() === 'option' ? remaining.slice(1) : remaining;
                const raw = selected[0]?.replace(/^#/, '');
                if (selected.length !== 1 || !/^\d+$/.test(raw ?? '') || Number(raw) < 1 || Number(raw) > Number.MAX_SAFE_INTEGER) {
                    return error('option selection requires one positive whole-number index and no overrides.');
                }
                return { kind: 'request', commandName: '!buildSchematic', params: { option: Number(raw) } };
            }
            return error('build requires one exact pack/name or pack-scoped numeric filename prefix.');
        }
        selection = found.selection;
        remaining = [...remaining.slice(0, found.start), ...remaining.slice(found.end)];
    }
    const params = { ...selection };
    if (requestedCount.value !== undefined) params.options = requestedCount.value;
    if (action === 'find-search') params.search = true;
    const modifiers = parseModifiers(remaining, params, { natural: true, finder, anchored: true });
    if (modifiers.kind === 'error') return modifiers;
    if (finder && params.option !== undefined) return error('site discovery cannot override a remembered option selection.');
    return { kind: 'request', commandName: finder ? '!findSchematicSite' : '!buildSchematic', params };
}

function parseBangBuild(tokens) {
    const params = {};
    if (tokens.length === 1 && /^option=/.test(tokens[0])) {
        const failure = parseAssignment(tokens[0], params, new Set());
        if (failure) return failure;
        return { kind: 'request', commandName: '!buildSchematic', params };
    }
    if (tokens.length < 2 || !isSegment(tokens[0]) || !isSegment(tokens[1])) {
        return error('!buildSchematic requires an exact pack and schematic name, or option=N.');
    }
    Object.assign(params, { pack: tokens[0], name: tokens[1] });
    const modifiers = parseModifiers(tokens.slice(2), params, { natural: false, finder: false, anchored: false });
    if (modifiers.kind === 'error') return modifiers;
    return { kind: 'request', commandName: '!buildSchematic', params };
}

function parseBangFinder(tokens) {
    if (tokens.length < 2 || !isSegment(tokens[0]) || !isSegment(tokens[1])) {
        return error('!findSchematicSite requires an exact pack and schematic name.');
    }
    const params = { pack: tokens[0], name: tokens[1] };
    const modifiers = parseModifiers(tokens.slice(2), params, { natural: false, finder: true, anchored: false });
    if (modifiers.kind === 'error') return modifiers;
    if (params.options !== undefined && (params.options < 1 || params.options > 5)) return error('options must be between 1 and 5.');
    return { kind: 'request', commandName: '!findSchematicSite', params };
}

function parseRequestBody(body, { bang }) {
    if (hasForbiddenSyntax(body)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
    const tokens = body.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return error('request is incomplete.');
    if (bang) {
        const action = tokens[0].toLowerCase();
        if (action === 'buildschematic') return parseBangBuild(tokens.slice(1));
        if (action === 'findschematicsite') return parseBangFinder(tokens.slice(1));
        if (action === 'continueschematic') return tokens.length === 1
            ? { kind: 'request', commandName: '!continueSchematic', params: {} }
            : error('!continueSchematic takes no arguments.');
        return error('unsupported schematic bang action.');
    }
    return parseNaturalBody(body);
}

/** Parse supported player prose and concise schematic bang commands deterministically. */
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
    let actionBody = address?.[2].trimStart() ?? '';
    while (actionBody && isControlCharacter(actionBody[0])) actionBody = actionBody.slice(1).trimStart();
    if (!address || !ACTION_START.test(actionBody)) return { kind: 'no-match' };
    const addressedName = address[1].trim();
    const knownNames = new Set([botName, ...knownBotNames].filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));
    if (!knownNames.has(addressedName.toLowerCase())) return { kind: 'no-match' };
    if (addressedName.toLowerCase() !== String(botName).toLowerCase()) return { kind: 'other-bot' };
    if (hasForbiddenSyntax(message)) return error('quotes, control characters, programming punctuation, and command fragments are not supported.');
    return parseRequestBody(address[2], { bang: false });
}
