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
