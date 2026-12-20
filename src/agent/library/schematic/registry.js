const EXACT_JAVA_RELEASE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?(?![\s\S])/;
const ACTIVE_REGISTRY_ADAPTERS = new WeakSet();

/** Accept canonical numeric Java release numbers, not aliases, snapshots, or protocol versions. */
export function requireExactJavaRelease(version) {
    if (typeof version !== 'string' || !EXACT_JAVA_RELEASE.test(version)) {
        throw new TypeError(`exact Java release required; received ${String(version)}`);
    }
    return version;
}

/** Adapt the connected bot's own release and registry without loading or substituting another registry. */
export function createActiveRegistryAdapter(bot) {
    if (!bot || typeof bot !== 'object') throw new TypeError('active bot required');
    const release = requireExactJavaRelease(bot.version);
    const registry = bot.registry;
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        throw new TypeError('active bot registry required');
    }

    const adapter = Object.freeze({
        release,
        registry,
        getBlockByName(name) {
            if (typeof name !== 'string' || !name) return undefined;
            const blocksByName = registry.blocksByName;
            return blocksByName && Object.hasOwn(blocksByName, name) ? blocksByName[name] : undefined;
        },
        getBlockByStateId(stateId) {
            if (!Number.isSafeInteger(stateId) || stateId < 0) return undefined;
            const blocksByStateId = registry.blocksByStateId;
            return blocksByStateId && Object.hasOwn(blocksByStateId, stateId)
                ? blocksByStateId[stateId]
                : undefined;
        },
    });
    ACTIVE_REGISTRY_ADAPTERS.add(adapter);
    return adapter;
}

/** True only for adapters created from an active bot's exact registry object. */
export function isActiveRegistryAdapter(adapter) {
    return ACTIVE_REGISTRY_ADAPTERS.has(adapter);
}

const SCHEMATIC_AIR = new Set(['air', 'cave_air', 'void_air']);

function sameProperties(left, right) {
    const leftKeys = Object.keys(left ?? {}).sort();
    const rightKeys = Object.keys(right ?? {}).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
        key === rightKeys[index] && String(left[key]) === String(right[key]));
}

function describeState(cell) {
    const properties = Object.entries(cell.properties ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return `${cell.name}${properties.length ? `[${properties.map(([key, value]) => `${key}=${value}`).join(',')}]` : ''}`;
}

/**
 * Preview simple, registry-proven survival item requirements without modifying
 * the schematic, inventory, or world. Variant and multipart consumption is
 * unresolved unless the active registry proves the one-state/one-drop case.
 */
export function previewSchematicMaterials(schematic, adapter, inventoryItems) {
    if (!isActiveRegistryAdapter(adapter)) throw new TypeError('active registry adapter required');
    if (!schematic || !Array.isArray(schematic.cells)) throw new TypeError('schematic cells required');
    if (inventoryItems !== null && !Array.isArray(inventoryItems)) throw new TypeError('inventory item snapshot must be an array or unavailable');

    const registry = adapter.registry;
    const availableById = new Map();
    for (const stack of inventoryItems ?? []) {
        const id = stack?.type;
        const item = Number.isSafeInteger(id) && id >= 0 ? registry.items?.[id] : undefined;
        if (!item || item.id !== id || typeof item.name !== 'string' || registry.itemsByName?.[item.name] !== item ||
            !Number.isSafeInteger(stack.count) || stack.count < 0) continue;
        availableById.set(id, (availableById.get(id) ?? 0) + stack.count);
    }

    const requiredById = new Map();
    const unresolvedByState = new Map();
    const unresolved = (cell, reason) => {
        const state = describeState(cell);
        unresolvedByState.set(state, { state, reason });
    };

    for (const cell of schematic.cells) {
        if (!cell || typeof cell.name !== 'string' || SCHEMATIC_AIR.has(cell.name)) continue;
        const definition = adapter.getBlockByName(cell.name);
        const states = definition?.schematicStates;
        const canonical = Array.isArray(states) ? states.find((candidate) => candidate?.stateId === cell.stateId &&
            sameProperties(candidate.properties, cell.properties)) : undefined;
        if (!definition || definition.name !== cell.name || !canonical || adapter.getBlockByStateId(cell.stateId) !== definition) {
            unresolved(cell, 'active canonical block state is unavailable');
            continue;
        }
        if (states.length !== 1 || Object.keys(canonical.properties ?? {}).length !== 0) {
            unresolved(cell, 'variant or multipart consumption is not proven by the active registry');
            continue;
        }
        if (!Array.isArray(definition.drops) || definition.drops.length !== 1) {
            unresolved(cell, 'a single gatherable item drop is not proven by the active registry');
            continue;
        }
        const itemId = definition.drops[0];
        const item = Number.isSafeInteger(itemId) ? registry.items?.[itemId] : undefined;
        if (!item || item.id !== itemId || typeof item.name !== 'string' || registry.itemsByName?.[item.name] !== item ||
            item.name !== cell.name) {
            unresolved(cell, 'drop identity does not prove the exact placement inventory item');
            continue;
        }
        requiredById.set(itemId, (requiredById.get(itemId) ?? 0) + 1);
    }

    const items = [...requiredById.entries()].sort(([left], [right]) => left - right).map(([itemId, required]) => {
        const available = inventoryItems === null ? null : (availableById.get(itemId) ?? 0);
        return { itemId, itemName: registry.items[itemId].name, required, available,
            shortfall: available === null ? null : Math.max(0, required - available) };
    });
    return { items, unresolved: [...unresolvedByState.values()].sort((left, right) => left.state.localeCompare(right.state)) };
}
