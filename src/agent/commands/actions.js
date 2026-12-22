import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import process from 'node:process';
import * as skills from '../library/skills.js';
import { makeItem } from '../../utils/mcdata.js';
import settings from '../settings.js';
import { serverProxy } from '../mindserver_proxy.js';
import { resolveTarget, findTarget, CHEST, FURNACE, BED, ATTACKED, VILLAGER, USED_ON, DESTINATION, LOOKED_AT, FOLLOWED } from './target.js';
import { discoverSchematics, selectSchematic, selectSchematicByPrefix } from '../library/schematic/catalog.js';
import { parseBoundedNbt, SCHEMATIC_NBT_LIMIT } from '../library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../library/schematic/readers.js';
import { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList } from '../library/schematic/registry.js';
import { transformSchematic } from '../library/schematic/transforms.js';
import { cancelSchematicExecution, executeSchematic } from '../library/schematic/executor.js';
import { resolveSchematicPlacementOptions } from '../library/schematic/placement-options.js';
import { continueRememberedSchematic, resolveSchematicContinuationPolicy } from '../library/schematic/continuation.js';
import { createSchematicOperationMemory } from '../library/schematic/operation-memory.js';
import { findSchematicSites } from '../library/schematic/site-finder.js';
import { createSchematicSiteMemory } from '../library/schematic/site-memory.js';
import { captureSchematicAttemptIdentity, isSchematicAttemptIdentityCurrent } from '../library/schematic/site-validation.js';
import { getSessionGeneration } from '../../mindcraft/sessions.js';
import { Vec3 } from 'vec3';

const schematicBuilds = new WeakMap();
const schematicMemoryIdentities = new WeakMap();
const schematicStartupSelections = new WeakMap();
const schematicContinuations = new WeakMap();
const schematicSiteMemories = new WeakMap();
const schematicSiteIdentities = new WeakMap();
const defaultOperationMemory = createSchematicOperationMemory({ rootDir: process.cwd() });
const schematicAir = new Set(['air', 'cave_air', 'void_air']);

function operationMemory(agent) {
    return agent?.schematicOperationMemory ?? defaultOperationMemory;
}

function siteMemory(agent) {
    let memory = schematicSiteMemories.get(agent);
    if (!memory) {
        memory = createSchematicSiteMemory();
        schematicSiteMemories.set(agent, memory);
    }
    return memory;
}

export function invalidateSchematicSiteMemory(agent, reason = 'session-lost') {
    const memory = schematicSiteMemories.get(agent);
    if (!memory) return false;
    memory.invalidate(reason);
    schematicSiteIdentities.delete(agent);
    return true;
}

/** Snapshot only the current journal identity; startup never executes remembered work. */
export async function initializeSchematicMemorySelection(agent, config = settings) {
    if ((config.schematic_continuation_policy ?? config.continuationPolicy) === 'off') return;
    const memory = operationMemory(agent);
    const { record, identity } = await memory.read({ warnIfAbsent: false });
    if (record && memory.isCurrent(identity)) schematicStartupSelections.set(agent, { memory, identity });
}

function invalidateSchematicMemory(memory, identity) {
    if (identity && memory.isCurrent(identity)) {
        const invalidation = memory.beginOperation({ invalidate: identity });
        void memory.delete(invalidation);
    }
}

export function cancelSchematicBuild(agent, reason = 'replacement') {
    const pending = schematicBuilds.get(agent);
    const continuation = schematicContinuations.get(agent);
    if (continuation) {
        continuation.cancelled = true;
        continuation.reason = reason;
        schematicContinuations.delete(agent);
    }
    agent?.cancelSchematicClearPrompt?.(reason);
    const candidates = schematicSiteMemories.get(agent);
    if (candidates) {
        if (reason === 'explicit-stop') candidates.invalidateForStop();
        else if (reason === 'world-transition') candidates.invalidateForWorldChange();
        else if (reason === 'source-reloaded') candidates.invalidateForSourceReload();
        else if (reason === 'session-lost') candidates.invalidateForSessionLoss();
        else if (reason === 'cancelled') candidates.invalidateForCancellation();
        else candidates.invalidate(reason);
    }
    schematicSiteIdentities.delete(agent);
    const cancelled = cancelSchematicExecution(agent?.bot, pending?.recovery ?? null, reason);
    const startup = reason === 'explicit-stop' ? schematicStartupSelections.get(agent) : null;
    const memory = pending?.memory ?? continuation?.memory ?? startup?.memory ?? operationMemory(agent);
    const identity = pending?.memoryIdentity ?? continuation?.identity ?? schematicMemoryIdentities.get(agent) ?? startup?.identity;
    invalidateSchematicMemory(memory, identity);
    if (schematicMemoryIdentities.get(agent) === identity) schematicMemoryIdentities.delete(agent);
    if (reason === 'explicit-stop') schematicStartupSelections.delete(agent);
    schematicBuilds.delete(agent);
    return cancelled;
}

function sameStateProperties(left, right) {
    const leftKeys = Object.keys(left ?? {}).sort();
    const rightKeys = Object.keys(right ?? {}).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
        key === rightKeys[index] && String(left[key]) === String(right[key]));
}

function canonicalState(registry, state) {
    const definition = registry.getBlockByName(state.name);
    const variant = definition?.schematicStates?.find((candidate) =>
        candidate && sameStateProperties(candidate.properties, state.properties));
    if (!variant || !Number.isSafeInteger(variant.stateId)) {
        throw new Error(`active canonical state table is unavailable for ${state.name}${JSON.stringify(state.properties)}`);
    }
    return { name: state.name, stateId: variant.stateId, properties: { ...variant.properties } };
}

function validatedToSchematic(validated, registry, origin, operations = []) {
    const [x, y, z] = validated.dims;
    const states = validated.states.map((state) => canonicalState(registry, state));
    const toVector = (value) => value && ({ x: value[0], y: value[1], z: value[2] });
    return transformSchematic({
        version: validated.version,
        size: { x, y, z },
        offset: toVector(validated.offset ?? [0, 0, 0]),
        ...(validated.anchor ? { anchor: toVector(validated.anchor) } : {}),
        cells: validated.indices.map((stateIndex) => states[stateIndex]),
    }, { operations, origin, registry });
}

function preserveSchematicGridOrigin(schematic, gridOrigin) {
    if (!gridOrigin) return schematic;
    if (!['x', 'y', 'z'].every((axis) => Number.isSafeInteger(gridOrigin[axis]))) {
        throw new TypeError('remembered grid origin must contain integer coordinates');
    }
    const delta = { x: gridOrigin.x - schematic.origin.x, y: gridOrigin.y - schematic.origin.y,
        z: gridOrigin.z - schematic.origin.z };
    return Object.freeze({ ...schematic, origin: Object.freeze({ ...gridOrigin }),
        cells: Object.freeze(schematic.cells.map((cell) => Object.freeze({ ...cell,
            position: Object.freeze({ x: cell.position.x + delta.x, y: cell.position.y + delta.y,
                z: cell.position.z + delta.z }) }))) });
}

async function readSchematicFile(filePath) {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const file = await fs.open(filePath, fsConstants.O_RDONLY | noFollow);
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('selected schematic path is not a regular file');
        if (stat.size > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
        const chunks = [];
        let total = 0;
        while (total <= SCHEMATIC_NBT_LIMIT) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, SCHEMATIC_NBT_LIMIT + 1 - total));
            const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    } finally {
        await file.close();
    }
}

async function loadValidatedSchematic(agent, pack, name, format, version, prefix) {
    const catalog = await discoverSchematics();
    const selection = { pack, ...(name ? { name } : { prefix }), version, ...(format ? { format } : {}) };
    const entry = prefix === undefined ? selectSchematic(catalog, selection) : selectSchematicByPrefix(catalog, selection);
    const registry = createActiveRegistryAdapter(agent.bot);
    const source = await readSchematicFile(entry.path);
    const parsed = await parseBoundedNbt(source, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, entry.version, entry.format, { registry });
    const sourceFingerprint = createHash('sha256').update(source).digest('hex');
    return { catalog, entry, registry, validated, sourceFingerprint };
}

function eligibleSchematicInterruption(bot) {
    if (!bot?.interrupt_code) return false;
    if (bot.in_combat) return true;
    const position = bot.entity?.position;
    if (!position || typeof bot.blockAt !== 'function') return false;
    let feet;
    let head;
    try {
        feet = bot.blockAt(position)?.name;
        head = bot.blockAt(position.offset(0, 1, 0))?.name;
    } catch {
        return false;
    }
    const hazard = [feet, head];
    if (hazard.some((name) => name === 'lava' || name === 'fire')) return true;
    if (bot.oxygenLevel !== undefined && bot.oxygenLevel < 8 && hazard.some((name) => name === 'water')) return true;
    return Date.now() - (bot.lastDamageTime ?? 0) < 3000 &&
        (bot.health < 5 || (bot.lastDamageTaken ?? 0) >= bot.health);
}

async function placeSchematicCell({ bot, cell, position, Vec3Class }) {
    if (bot.interrupt_code) throw new Error('schematic placement interrupted before cell edit');
    const targetPosition = new Vec3Class(position.x, position.y, position.z);
    const target = bot.blockAt(targetPosition);
    if (!target || !schematicAir.has(target.name)) {
        throw new Error(`refusing to replace changed or non-air target at ${position.x},${position.y},${position.z}`);
    }

    if (bot.modes?.isOn?.('cheat')) {
        const properties = Object.entries(cell.properties).map(([key, value]) => `${key}=${value}`).join(',');
        const state = `minecraft:${cell.name}${properties ? `[${properties}]` : ''}`;
        bot.chat(`/setblock ${position.x} ${position.y} ${position.z} ${state} keep`);
        return;
    }

    let item = bot.inventory?.findInventoryItem?.(cell.name);
    if (!item && bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function') {
        await bot.creative.setInventorySlot(36, makeItem(cell.name, 1));
        item = bot.inventory?.findInventoryItem?.(cell.name);
    }
    if (!item) throw new Error(`required inventory item unavailable: ${cell.name}`);
    if (typeof bot.equip !== 'function' || typeof bot.placeBlock !== 'function') {
        throw new Error('connected bot does not expose safe single-cell placement APIs');
    }
    const supports = [
        { offset: [-1, 0, 0], face: [1, 0, 0] }, { offset: [1, 0, 0], face: [-1, 0, 0] },
        { offset: [0, -1, 0], face: [0, 1, 0] }, { offset: [0, 1, 0], face: [0, -1, 0] },
        { offset: [0, 0, -1], face: [0, 0, 1] }, { offset: [0, 0, 1], face: [0, 0, -1] },
    ];
    const support = supports.map(({ offset, face }) => ({
        block: bot.blockAt(targetPosition.offset(...offset)),
        face: new Vec3Class(...face),
    })).find(({ block }) => block?.boundingBox === 'block' && !schematicAir.has(block.name));
    if (!support) throw new Error(`no solid adjacent support for safe placement at ${position.x},${position.y},${position.z}`);
    await bot.equip(item, 'hand');
    await bot.lookAt?.(targetPosition.offset(0.5, 0.5, 0.5), true);
    // Use the underlying one-block Mineflayer primitive: unlike the general skill
    // helper it never digs or replaces a target that changed after validation.
    await bot.placeBlock(support.block, support.face);
}

async function settleSchematicCell({ bot }) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (bot.interrupt_code) return;
}

function validateContinuationSupport({ bot, cell, candidate, snapshots, phase }) {
    const directions = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
    const isSolid = (block) => block?.boundingBox === 'block' && !schematicAir.has(block.name);
    for (const [dx, dy, dz] of directions) {
        const position = { x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz };
        if (isSolid(bot.blockAt(new Vec3(position.x, position.y, position.z)))) return true;
        if (phase === 'before-place') {
            continue;
        }
        const observed = snapshots.find((snapshot) => snapshot?.position?.x === position.x &&
            snapshot.position.y === position.y && snapshot.position.z === position.z);
        if (isSolid(observed)) return true;
        const planned = candidate.site.plan.cells.find((neighbor) => neighbor.position.x === position.x &&
            neighbor.position.y === position.y && neighbor.position.z === position.z);
        if (planned && planned.index < cell.index && !schematicAir.has(planned.name)) {
            const definition = bot.registry?.blocksByStateId?.[planned.stateId];
            if (definition?.boundingBox === 'block') return true;
        }
    }
    return false;
}

function normalizeOrientation(value) {
    const normalized = value === undefined || value === null ? 'north' : String(value).trim().toLowerCase();
    const aliases = { n: 'north', e: 'east', s: 'south', w: 'west' };
    const orientation = aliases[normalized] ?? normalized;
    if (!['north', 'east', 'south', 'west'].includes(orientation)) {
        throw new TypeError('orientation must be north, east, south, or west');
    }
    return orientation;
}

function resolveTargetOrigin(bot, coordinates) {
    const provided = coordinates.map((coordinate) => coordinate !== undefined && coordinate !== null);
    if (provided.some(Boolean) && !provided.every(Boolean)) {
        throw new TypeError('coordinates x, y, and z must be supplied together');
    }
    const target = provided.every(Boolean) ? coordinates : [bot.entity?.position?.x, bot.entity?.position?.y, bot.entity?.position?.z];
    if (!target.every(Number.isFinite)) throw new TypeError('target coordinates must all be finite');
    return Object.freeze({ x: Math.floor(target[0]), y: Math.floor(target[1]), z: Math.floor(target[2]) });
}

async function prepareSchematicBuild(agent, pack, name, format, clearSite = false, {
    placementOptions = {}, orientation: requestedOrientation, coordinates = [undefined, undefined, undefined], remember = false,
    gridOrigin = null,
    prefix,
} = {}) {
    const bot = agent.bot;
    const version = bot.version;
    const requestSource = agent._schematicCommandSource ?? null;
    const origin = resolveTargetOrigin(bot, coordinates);
    const orientation = normalizeOrientation(requestedOrientation);
    const operations = orientation === 'east' ? ['rotate90'] : orientation === 'south' ? ['rotate180'] :
        orientation === 'west' ? ['rotate270'] : [];
    const resolvedPlacement = resolveSchematicPlacementOptions(placementOptions);
    siteMemory(agent).invalidateForBuild();
    schematicSiteIdentities.delete(agent);
    const pending = schematicBuilds.get(agent);
    if (pending && pending.requestSource === requestSource && pending.pack === pack && pending.name === name && pending.version === version &&
        (format === undefined || format === pending.format) && pending.signature === JSON.stringify({ placementOptions, orientation, origin, clearSite })) {
        return pending;
    }
    if (pending) cancelSchematicBuild(agent, 'replacement');

    const memory = operationMemory(agent);
    const memoryIdentity = remember ? memory.beginOperation() : null;
    if (memoryIdentity) {
        schematicMemoryIdentities.set(agent, memoryIdentity);
        await memory.delete(memoryIdentity);
    }

    const { catalog, entry, registry, validated, sourceFingerprint } = await loadValidatedSchematic(agent, pack, name, format, version, prefix);
    pack = entry.pack;
    name = entry.name;
    const schematic = preserveSchematicGridOrigin(validatedToSchematic(validated, registry, origin, operations), gridOrigin);
    const options = Object.freeze({ pack, name, version, release: entry.version, format: entry.format,
        origin, orientation, mode: resolvedPlacement.mode });
    const build = {
        pack, name, version, format: entry.format, entry, registry, schematic, options,
        sourceIdentity: Object.freeze({ path: entry.path, format: entry.format, version: entry.version }),
        sourceFingerprint,
        requestSource, clearSite: clearSite === true, placementOptions, resolvedPlacement,
        orientation, memory, memoryIdentity, signature: JSON.stringify({ placementOptions, orientation, origin, clearSite }),
        catalogWarnings: catalog.warnings, readerWarnings: validated.warnings, recovery: null,
    };
    schematicBuilds.set(agent, build);
    return build;
}

function describeFinderResult(result, record) {
    const lines = result.candidates.map((candidate) =>
        `#${candidate.index} (${candidate.origin.x}, ${candidate.origin.y}, ${candidate.origin.z}) ` +
        `[${candidate.recommendedMode}]: ${candidate.summary}${candidate.requiresDemolitionConfirmation ? ' (requires separate demolition confirmation)' : ''}`);
    let heading = result.status === 'no_safe_sites' ? 'No safe schematic sites were found.' :
        result.status === 'fewer_than_requested' ? `Found ${result.candidates.length} of ${result.requested} requested site options.` :
            `Found ${result.candidates.length} schematic site option${result.candidates.length === 1 ? '' : 's'}.`;
    if (result.truncation) heading += ` Search stopped at its ${result.truncation.reason.replace('_', ' ')} limit.`;
    if (record.candidates.some(({ recommendedMode }) => recommendedMode === 'destructive')) {
        lines.push('Destructive options require a separate explicit demolition confirmation when selected.');
    }
    return [heading, ...lines, 'Discovery is read-only; no blocks were changed.'].join('\n');
}

async function findSchematicSite(agent, {
    pack, name, prefix, format, orientation: requestedOrientation, x, y, z,
    options, maxTier, search, radius, strategy, step, bisectDepth, minSpacing,
    gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits,
}) {
    const memory = siteMemory(agent);
    memory.invalidate('replacement-discovery');
    schematicSiteIdentities.delete(agent);
    try {
        if (!pack || Boolean(name) === Boolean(prefix)) {
            throw new Error('Site discovery requires an exact pack and exactly one of name or numeric prefix.');
        }
        const version = agent.bot.version;
        const orientation = normalizeOrientation(requestedOrientation);
        const origin = resolveTargetOrigin(agent.bot, [x, y, z]);
        const { catalog, entry, registry, validated, sourceFingerprint } = await loadValidatedSchematic(
            agent, pack, name, format, version, prefix);
        const operations = orientation === 'east' ? ['rotate90'] : orientation === 'south' ? ['rotate180'] :
            orientation === 'west' ? ['rotate270'] : [];
        const schematic = validatedToSchematic(validated, registry, origin, operations);
        const attemptIdentity = captureSchematicAttemptIdentity(agent.bot);
        const identity = Object.freeze({
            pack: entry.pack, name: entry.name, release: entry.version, format: entry.format, orientation,
            worldKey: `${attemptIdentity.dimension}:${attemptIdentity.version}`,
            sourceIdentity: sourceFingerprint, attemptIdentity, sessionGeneration: getSessionGeneration(),
        });
        const attempt = memory.beginDiscovery(identity);
        const result = await findSchematicSites(agent.bot, schematic, {
            options, maxTier, radius, strategy, step, bisectDepth, minSpacing,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits,
            search: search === true, Vec3Class: Vec3,
            attemptIdentity, isInterrupted: () => agent.bot?.interrupt_code === true,
        });
        if (agent.bot?.interrupt_code || !isSchematicAttemptIdentityCurrent(agent.bot, attemptIdentity) ||
            getSessionGeneration() !== identity.sessionGeneration) {
            memory.invalidate('discovery-invalidated');
            throw new Error('site discovery was interrupted or its world/session identity changed; find sites again');
        }
        const currentSource = await readSchematicFile(entry.path);
        if (createHash('sha256').update(currentSource).digest('hex') !== sourceFingerprint) {
            memory.invalidateForSourceReload();
            throw new Error('schematic source changed during site discovery; find sites again');
        }
        const record = memory.publishDiscovery(attempt, result);
        if (!record) throw new Error('site discovery could not be published; find sites again');
        schematicSiteIdentities.set(agent, identity);
        const message = describeFinderResult(result, record);
        skills.log(agent.bot, message);
        return message;
    } catch (error) {
        memory.invalidate('discovery-failed');
        const message = `Schematic site discovery failed: ${error.message}`;
        skills.log(agent.bot, message);
        return message;
    }
}

async function consumeSchematicSiteOption(agent, option, overrides) {
    const memory = siteMemory(agent);
    const identity = schematicSiteIdentities.get(agent);
    if (!identity || !isSchematicAttemptIdentityCurrent(agent.bot, identity.attemptIdentity) ||
        getSessionGeneration() !== identity.sessionGeneration || agent.bot?.interrupt_code) {
        memory.invalidate('identity-changed');
        schematicSiteIdentities.delete(agent);
        throw new Error('Remembered site options are stale; find sites again.');
    }
    const loaded = await loadValidatedSchematic(agent, identity.pack, identity.name, identity.format, identity.release);
    if (loaded.sourceFingerprint !== identity.sourceIdentity) {
        memory.invalidateForSourceReload();
        schematicSiteIdentities.delete(agent);
        throw new Error('Remembered schematic source changed; find sites again.');
    }
    const coordinates = [overrides.x, overrides.y, overrides.z];
    const hasCoordinates = coordinates.some((value) => value !== undefined && value !== null);
    const requestedOrigin = hasCoordinates ? resolveTargetOrigin(agent.bot, coordinates) : null;
    const selectionOverrides = {
        ...(overrides.pack ? { pack: overrides.pack } : {}),
        ...(overrides.name ? { name: overrides.name } : {}),
        ...(overrides.format ? { format: overrides.format } : {}),
        ...(overrides.orientation ? { orientation: normalizeOrientation(overrides.orientation) } : {}),
        ...(overrides.mode ? { policy: overrides.mode } : {}),
        ...(requestedOrigin ? { coordinates: requestedOrigin } : {}),
        ...(overrides.prefix !== undefined ? { selector: { pack: identity.pack, name: identity.name } } : {}),
    };
    if (overrides.prefix !== undefined &&
        (!/^\d+$/.test(overrides.prefix) || !identity.name.startsWith(`${overrides.prefix}_`) ||
            (overrides.pack !== undefined && overrides.pack !== identity.pack))) {
        throw new Error('Selection prefix conflicts with the remembered source.');
    }
    const selected = memory.consumeOption(option, identity, {
        overrides: selectionOverrides,
        validateSnapshot: (_candidate, snapshot) => Boolean(snapshot?.plan && Array.isArray(snapshot.snapshots)),
    });
    const candidate = selected.candidate;
    schematicSiteIdentities.delete(agent);
    return { loaded, candidate, guard: selected.guard, orientation: identity.orientation };
}

function readInventorySnapshot(agent) {
    const inventoryItems = typeof agent.bot.inventory?.items === 'function' ? agent.bot.inventory.items() : null;
    if (inventoryItems !== null && !Array.isArray(inventoryItems)) throw new Error('connected bot inventory stack API returned an invalid snapshot');
    return inventoryItems;
}

function renderSurvivalMaterialPreview(agent, build, preview, inventoryItems) {
    if (preview === undefined) {
        inventoryItems ??= readInventorySnapshot(agent);
        preview = previewSchematicMaterials(build.schematic, build.registry, inventoryItems);
    }
    const lines = [`Survival material preview for ${build.pack}/${build.name}@${build.version} (non-destructive; not a guarantee of obtainability or placement):`];
    if (preview.items.length === 0) lines.push('- No fully verified gatherable item requirements.');
    for (const item of preview.items) {
        const inventory = item.available === null ? 'available/shortfall unknown (inventory snapshot unavailable)' :
            `available ${item.available}, shortfall ${item.shortfall}`;
        lines.push(`- ${item.itemName} (registry item ${item.itemId}): required ${item.required}, ${inventory}`);
    }
    if (preview.unresolved.length > 0) {
        lines.push('Unresolved states (no quantity claimed):');
        for (const entry of preview.unresolved) lines.push(`- ${entry.state}: ${entry.reason}`);
    }
    return lines.join('\n');
}

function runAsAction (actionFn, resume = false, timeout = -1, { returnOnInterrupt = false } = {}) {
    let actionLabel = null;  // Will be set on first use
    
    const wrappedAction = async function (agent, ...args) {
        // Set actionLabel only once, when the action is first created
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // Remove the ! prefix
        }

        let actionResult;
        const actionFnWithAgent = async () => {
            actionResult = await actionFn(agent, ...args);
        };
        const code_return = await agent.actions.runAction(`action:${actionLabel}`, actionFnWithAgent, { timeout, resume });
        if (code_return.interrupted && !code_return.timedout)
            return returnOnInterrupt ? actionResult : undefined;
        return code_return.message;
    };

    return wrappedAction;
}

/** Runs fn for each item of an items-and-counts param, one after another, until interrupted. */
async function forEachItem(agent, items, fn) {
    for (const [item_name, num] of Object.entries(items)) {
        if (agent.bot.interrupt_code) break;
        await fn(item_name, num);
    }
}

export const actionsList = [
    {
        name: '!newAction',
        description: 'Perform new and unknown custom behaviors that are not available as a command.', 
        params: {
            'prompt': { type: 'string', description: 'A short, simple description for the desired action. ' }
        },
        perform: async function(agent, prompt) {
            // just ignore prompt - it is now in context in chat history
            if (!settings.allow_insecure_coding) { 
                agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
                return "newAction not allowed! Code writing is disabled in settings. Notify the user.";
            }
            let result = "";
            const actionFn = async () => {
                try {
                    result = await agent.coder.generateCode(agent.history);
                } catch (e) {
                    result = 'Error generating code: ' + e.toString();
                }
            };
            await agent.actions.runAction('action:newAction', actionFn, {timeout: settings.code_timeout_mins});
            return result;
        }
    },
    {
        name: '!stop',
        description: 'Force stop all actions and commands that are currently executing.',
        perform: async function (agent) {
            cancelSchematicBuild(agent, 'explicit-stop');
            await agent.actions.stop();
            agent.clearBotLogs();
            agent.actions.cancelResume();
            agent.bot.emit('idle');
            let msg = 'Agent stopped.';
            if (agent.self_prompter.isActive())
                msg += ' Self-prompting still active.';
            return msg;
        }
    },
    {
        name: '!stfu',
        operatorOnly: true,
        description: 'Stop all chatting and self prompting, but continue current action.',
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent) {
            agent.openChat('Shutting up.');
            agent.shutUp();
            return;
        }
    },
    {
        name: '!restart',
        operatorOnly: true,
        description: 'Restart the agent process.',
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent) {
            agent.cleanKill();
        }
    },
    {
        name: '!clearChat',
        operatorOnly: true,
        description: 'Clear the chat history.',
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent) {
            agent.history.clear();
            return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
        }
    },
    {
        name: '!goTo',
        description: 'Go to a target: a player, the nearest entity or block of a type, one entity by its id, or the block at a position.',
        params: {
            'target': DESTINATION,
            'closeness': {type: 'float', description: 'How close to get to it.', domain: [0, Infinity], optional: true, default: 3},
            'search_range': { type: 'float', description: 'How far to look for the nearest entity or block of a type.', domain: [10, 512, '[]'], optional: true, default: 64 }
        },
        perform: runAsAction(async (agent, target, closeness, range) => {
            const bot = agent.bot;
            if (target.player) return await skills.goToPlayer(bot, target.player, closeness);
            if (target.block_type) return await skills.goToNearestBlock(bot, target.block_type, closeness, range);
            if (target.entity_type) return await skills.goToNearestEntity(bot, target.entity_type, closeness, range);
            // a position is gone to as it is: the block there may be too far away to see yet
            if (target.block_loc) {
                const [x, y, z] = target.block_loc;
                return await skills.goToPosition(bot, x + 0.5, y, z + 0.5, closeness); // the middle of the block
            }
            const found = findTarget(agent, target, DESTINATION);
            if (!found) return;
            const { x, y, z } = found.entity.position;
            skills.log(bot, `Going to ${found.entity.name} (entity ${found.entity.id}) at (${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)}).`);
            await skills.goToPosition(bot, x, y, z, closeness);
        })
    },
    {
        name: '!follow',
        description: 'Follow a player or an entity for a number of seconds. Being interrupted ends it, when you defend yourself for one: give the command again to go on following.',
        params: {
            'target': FOLLOWED,
            'seconds': { type: 'int', description: 'The number of seconds to follow for. -1 for until interrupted.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'follow_dist': {type: 'float', description: 'The distance to follow from.', domain: [0, Infinity], optional: true, default: 4}
        },
        perform: runAsAction(async (agent, target, seconds, follow_dist) => {
            const bot = agent.bot;
            if (target.player) return await skills.followPlayer(bot, target.player, follow_dist, seconds);
            const first = findTarget(agent, target, FOLLOWED);
            if (!first) return;
            // one entity by its id is followed until it is gone. The nearest of a type: when that one is lost, the nearest again
            let entity = first.entity;
            const find = () => {
                if (bot.entities[entity.id] === entity) return entity;
                if (!target.entity_type) return null;
                const again = resolveTarget(bot, target, FOLLOWED);
                if (again.error) return null;
                entity = again.entity;
                return entity;
            };
            await skills.followEntity(bot, find, follow_dist, seconds);
        })
    },
    {
        name: '!moveAway',
        description: 'Move away from the current location in any direction by a given distance.',
        params: {'distance': { type: 'float', description: 'The distance to move away.', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!givePlayer',
        description: 'Give items to the given player.',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to give the items to.' },
            'items': { type: 'ItemCounts', description: 'The items to give and how many of each, like {"stone": 10, "stick": 2}.' }
        },
        perform: runAsAction(async (agent, player_name, items) => {
            await forEachItem(agent, items, (item_name, num) => skills.giveToPlayer(agent.bot, item_name, player_name, num));
        })
    },
    {
        name: '!consume',
        description: 'Eat/drink the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to consume.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: 'Equip the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to equip.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: 'Put items in a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to put in the chest and how many of each, like {"cobblestone": 64, "coal": 12}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.putInChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!takeFromChest',
        description: 'Take items from a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to take and how many of each, like {"iron_ingot": 3, "bread": 5}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.takeFromChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!viewChest',
        description: 'View the items/counts of a chest: the nearest, or the one given.',
        params: { 'chest': CHEST },
        perform: runAsAction(async (agent, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await skills.viewChest(agent.bot, found.block);
        })
    },
    {
        name: '!discard',
        description: 'Discard items from the inventory.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to discard and how many of each, like {"dirt": 64, "rotten_flesh": 3}.' }
        },
        perform: runAsAction(async (agent, items) => {
            const start_loc = agent.bot.entity.position;
            await skills.moveAway(agent.bot, 5);
            await forEachItem(agent, items, (item_name, num) => skills.discard(agent.bot, item_name, num));
            await skills.goToPosition(agent.bot, start_loc.x, start_loc.y, start_loc.z, 0);
        })
    },
    {
        name: '!collectBlocks',
        description: 'Collect the nearest blocks of a given type.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to collect.' },
            'num': { type: 'int', description: 'The number of blocks to collect.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, type, num) => {
            await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 minute timeout
    },
    {
        name: '!craftRecipe',
        description: 'Craft the given recipe a given number of times.',
        params: {
            'recipe_name': { type: 'ItemName', description: 'The name of the output item to craft.' },
            'num': { type: 'int', description: 'The number of times to craft the recipe. This is NOT the number of output items, as it may craft many more items depending on the recipe.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: 'Smelt the given item the given number of times, in the nearest furnace or the one given. Places a furnace you carry if there is none near.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the input item to smelt.' },
            'num': { type: 'int', description: 'The number of times to smelt the item.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
            'furnace': FURNACE
        },
        perform: runAsAction(async (agent, item_name, num, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.smeltItem(agent.bot, item_name, num, found.block);
        })
    },
    {
        name: '!clearFurnace',
        description: 'Take all items out of a furnace: the nearest, or the one given.',
        params: { 'furnace': FURNACE },
        perform: runAsAction(async (agent, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.clearNearestFurnace(agent.bot, found.block);
        })
    },
        {
        name: '!placeHere',
        description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
        params: {'type': { type: 'BlockOrItemName', description: 'The block type to place.' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!fillBlocks',
        description: 'Fill a box between two corners with one block type, or clear it with "air". Much faster than newAction for simple shapes like floors, walls and pillars.',
        params: {
            'type': { type: 'string', description: 'The block type to fill with.' },
            'x1': { type: 'int', description: 'x coordinate of the first corner' },
            'y1': { type: 'int', description: 'y coordinate of the first corner' },
            'z1': { type: 'int', description: 'z coordinate of the first corner' },
            'x2': { type: 'int', description: 'x coordinate of the opposite corner' },
            'y2': { type: 'int', description: 'y coordinate of the opposite corner' },
            'z2': { type: 'int', description: 'z coordinate of the opposite corner' }
        },
        perform: runAsAction(async (agent, type, x1, y1, z1, x2, y2, z2) => {
            await skills.fillBlocks(agent.bot, type, x1, y1, z1, x2, y2, z2);
        })
    },
    {
        name: '!attack',
        description: 'Attack and kill an entity or a player: the nearest entity of a given type, one by its id, or a player by name, until they die or get away. Remember this is just a game and does not cause real life harm.',
        params: {
            'target': ATTACKED,
            // (y2b) a hunt in one call: without it a herd takes a call, and a turn of the model, for each animal
            'num': { type: 'int', description: 'With an entity_type: how many of that type to kill, one after another, picking up what each drops.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, target, num) => {
            if (target.entity_type) {
                let killed = 0;
                for (let i = 0; i < (num ?? 1) && !agent.bot.interrupt_code; i++) {
                    if (!await skills.attackNearest(agent.bot, target.entity_type, true)) break;
                    killed++;
                }
                if ((num ?? 1) > 1) skills.log(agent.bot, `Killed ${killed} of the ${num} ${target.entity_type} asked for.`);
                return;
            }
            const found = findTarget(agent, target, ATTACKED);
            if (!found) return;
            if (found.entity.type === 'player') await skills.attackEntity(agent.bot, found.entity, true);
            else await skills.attackNearest(agent.bot, found.entity.name, true, found.entity);
        })
    },
    {
        name: '!goToBed',
        description: 'Go to a bed and sleep: the nearest, or the one given.',
        params: { 'bed': BED },
        perform: runAsAction(async (agent, bed) => {
            const found = bed ? findTarget(agent, bed, BED) : {};
            if (!found) return;
            await skills.goToBed(agent.bot, found.block);
        })
    },
    {
        name: '!stay',
        description: 'Stay in the current location. You still defend yourself and avoid danger, which ends the stay, and you pick up items dropped near you. It is not a way to rest or heal.',
        params: {
            'seconds': { type: 'int', description: 'The number of seconds to stay. -1 for forever.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'strict': { type: 'boolean', description: 'Stay no matter what: pauses all modes, so you will not defend yourself, avoid danger or pick anything up. Only somewhere safe.', optional: true, default: false },
        },
        perform: runAsAction(async (agent, seconds, strict) => {
            await skills.stay(agent.bot, seconds, strict);
        })
    },
    {
        name: '!setMode',
        description: 'Set a mode to on or off. A mode is an automatic behavior that constantly checks and responds to the environment.',
        params: {
            'mode_name': { type: 'string', description: 'The name of the mode to enable.' },
            'on': { type: 'boolean', description: 'Whether to enable or disable the mode.' }
        },
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent, mode_name, on) {
            const modes = agent.bot.modes;
            if (!modes.exists(mode_name))
            return `Mode ${mode_name} does not exist.` + modes.getDocs();
            if (modes.isOn(mode_name) === on)
            return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
            modes.setOn(mode_name, on);
            serverProxy.reportModes(modes.getList()); // kept by the MindServer: a restart starts from it
            return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
        }
    },
    {
        name: '!goal',
        description: 'Set a goal prompt to endlessly work towards with continuous self-prompting.',
        params: {
            'prompt': { type: 'string', description: 'The goal prompt.' },
        },
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent, prompt) {
            agent.self_prompter.start(prompt);
        }
    },
    {
        name: '!endGoal',
        description: 'Call when you have accomplished your goal. It will stop self-prompting and the current action. ',
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent) {
            agent.self_prompter.stop();
            return 'Self-prompting stopped.';
        }
    },
    {
        name: '!showVillagerTrades',
        description: 'Show trades of a specified villager.',
        params: {'villager': VILLAGER},
        perform: runAsAction(async (agent, villager) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.showVillagerTrades(agent.bot, found.entity.id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: 'Trade with a specified villager.',
        params: {
            'villager': VILLAGER,
            'index': { type: 'int', description: 'The index of the trade you want executed (1-indexed).', domain: [1, Number.MAX_SAFE_INTEGER] },
            'num': { type: 'int', description: 'How many times that trade should be executed.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
        },
        perform: runAsAction(async (agent, villager, index, count) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.tradeWithVillager(agent.bot, found.entity.id, index, count);
        })
    },
    {
        name: '!messageBot',
        description: 'Send a message to another bot, or to all bots. This is the only way to talk to a bot: they do not hear what you say in chat. The message is shown to them with their next prompt, and no reply is owed.',
        params: {
            'recipient': { type: 'string', description: 'The name of the bot, or * for all bots.' },
            'message': { type: 'string', description: 'The message to send.' },
            'interrupt': { type: 'boolean', description: 'Wake the bot to read the message now, whatever it is doing. Use sparingly, when the message cannot wait.', optional: true, default: false },
        },
        perform: async function (agent, target, message, interrupt) {
            target = target.trim();
            if (target !== '*' && !serverProxy.isOtherAgent(target)) {
                const bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
                return `${target} is not a bot. ` + (bots.length ? `Bots in the game: ${bots.join(', ')}.` : 'There are no other bots in the game.');
            }
            const res = await serverProxy.sendBotMessage(target, message, interrupt);
            if (res.error) return `Message not sent: ${res.error}`;
            if (res.recipients.length === 0) return 'Message not sent: there are no other bots in the game.';
            if (res.recipients.length > 1) {
                // to several bots: one short line for each state they are in, not a sentence for each bot
                const groups = new Map();
                for (const { name, status, action, refused } of res.recipients) {
                    let state;
                    if (status === 'offline' || status === 'no answer') state = 'Not in the game, did not get it';
                    else if (interrupt && !refused) state = 'Reading it now';
                    else if (refused === 'quiet') state = 'Not interrupted (told to be quiet)';
                    else if (refused === 'turn') state = 'Not interrupted (no turn taken since your last interrupt)';
                    else if (refused === 'cooldown') state = 'Not interrupted (you interrupted them a moment ago)';
                    else if (status === 'acting' && action !== 'its goal') state = 'Busy, will see it when done';
                    else if (status === 'idle') state = "Idle, won't see it until woken";
                    else state = 'Will see it with their next prompt';
                    groups.set(state, [...(groups.get(state) ?? []), name]);
                }
                const names = (list) => list.length > 6 ? `${list.slice(0, 6).join(', ')} and ${list.length - 6} more` : list.join(', ');
                return `Message sent to ${res.recipients.length} bots${interrupt ? ' with interrupt' : ''}. `
                    + [...groups].map(([state, list]) => `${state}: ${names(list)}.`).join(' ');
            }
            const told = res.recipients.map(({ name, status, action, refused, wait }) => {
                if (status === 'offline' || status === 'no answer') return `${name} is not in the game and did not get it`;
                const doing = status === 'acting' ? `busy (${action})` : status;
                if (interrupt && !refused) return `${name} was ${doing} and is reading it now`;
                // an interrupt the bot refused is delivered like a message without one, and the sender is told why
                let not_woken = '';
                if (refused === 'quiet') not_woken = `${name} was not interrupted: they have been told to be quiet and take no interrupts. `;
                else if (refused === 'turn') not_woken = `${name} was not interrupted, since they have not taken a turn since your last interrupt. `;
                else if (refused === 'cooldown') not_woken = `${name} was not interrupted, since you interrupted them a moment ago (${wait} s until you can again). `;
                if (status === 'acting' && action === 'its goal') return `${not_woken}${name} is working on a goal, they will see your message with their next prompt`;
                if (status === 'acting') return `${not_woken}${name} is ${doing}, they will see your message when done`;
                if (status === 'thinking') return `${not_woken}${name} is mid-turn, they will see your message with their next prompt, if they take one`;
                return `${not_woken}${name} is idle, they won't see your message until woken`;
            });
            return `Message sent${interrupt ? ' with interrupt' : ''}. ${told.join('. ')}.`;
        }
    },
    {
        name: '!setTimer',
        description: 'Start a timer. When it runs out you are prompted with your message, whatever you are doing then. Use it to come back to something later: to check on a furnace or a crop, to wait for another bot, to do something at a set time. Up to 3 timers can run at once.',
        params: {
            'seconds': { type: 'int', description: 'How many seconds until the timer runs out.', domain: [1, 86400, '[]'] },
            'message': { type: 'string', description: 'What to be reminded of when it runs out.' },
        },
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        perform: async function (agent, seconds, message) {
            const res = agent.setTimer(seconds, message);
            const list = res.running.map(t => `"${t.message}" in ${t.left} s`).join(', ');
            if (res.error) return `Timer not set. ${res.error} Running: ${list}.`;
            return `Timer set for ${seconds} seconds. Running (${res.running.length} of 3): ${list}.`;
        }
    },
    {
        name: '!lookAt',
        description: 'Look at a target and get a description of what you see.',
        params: { 'target': LOOKED_AT },
        perform: async function(agent, target) {
            let result = "";
            const actionFn = async () => {
                const found = resolveTarget(agent.bot, target, LOOKED_AT);
                result = found.error ?? await agent.vision_interpreter.lookAt(found);
            };
            await agent.actions.runAction('action:lookAt', actionFn);
            return result;
        }
    },
    {
        name: '!digDown',
        description: 'Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.',
        params: {'distance': { type: 'int', description: 'Distance to dig down', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.digDown(agent.bot, distance);
        })
    },
    {
        name: '!goToSurface',
        description: 'Moves the bot to the highest block above it (usually the surface).',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.goToSurface(agent.bot);
        })
    },
    {
        name: '!previewSchematicMaterials',
        description: 'Show a non-destructive, active-registry-verified survival material preview for one exact compiled schematic. Unproven variants and multipart states remain unresolved.',
        params: {
            'pack': { type: 'string', description: 'Exact pack directory name shown by listSchematics.' },
            'name': { type: 'string', description: 'Exact schematic directory name shown by listSchematics.' },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit) when the catalogue has an ambiguous variant.', optional: true },
        },
        perform: runAsAction(async (agent, pack, name, format) => {
            try {
                const bot = agent.bot;
                const version = bot.version;
                const origin = resolveTargetOrigin(bot, [undefined, undefined, undefined]);
                const orientation = normalizeOrientation(undefined);
                const { catalog, entry, registry, validated } = await loadValidatedSchematic(agent, pack, name, format, version);
                let schematic;
                let inventoryItems;
                let preview;
                if (validated.shoppingList) {
                    inventoryItems = readInventorySnapshot(agent);
                    preview = previewSchematicShoppingList(validated.shoppingList, registry, inventoryItems);
                }
                if (preview === undefined || preview === null) {
                    const operations = orientation === 'east' ? ['rotate90'] : orientation === 'south' ? ['rotate180'] :
                        orientation === 'west' ? ['rotate270'] : [];
                    schematic = validatedToSchematic(validated, registry, origin, operations);
                    inventoryItems ??= readInventorySnapshot(agent);
                    preview = previewSchematicMaterials(schematic, registry, inventoryItems);
                }
                const build = { pack, name, version, registry, schematic,
                    catalogWarnings: catalog.warnings, readerWarnings: validated.warnings };
                skills.log(agent.bot, renderSurvivalMaterialPreview(agent, build, preview, inventoryItems));
            } catch (error) {
                const message = `Schematic material preview failed: ${error.message}`;
                skills.log(agent.bot, message);
                return message;
            }
        })
    },
    {
        name: '!findSchematicSite',
        description: 'Read-only schematic site discovery. Returns up to five session-local, one-based site options; selecting a destructive option still requires separate explicit demolition confirmation.',
        params: {
            'pack': { type: 'string', description: 'Exact pack directory name shown by listSchematics.' },
            'name': { type: 'string', description: 'Exact schematic name; supply name or numeric prefix.', optional: true },
            'prefix': { type: 'string', description: 'Numeric filename prefix within the exact pack, preserving leading zeroes.', optional: true },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit).', optional: true },
            'orientation': { type: 'string', description: 'Optional cardinal orientation: north, east, south, or west.', optional: true },
            'x': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target X; supply x, y, and z together.', optional: true },
            'y': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Y; supply x, y, and z together.', optional: true },
            'z': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Z; supply x, y, and z together.', optional: true },
            'options': { type: 'int', domain: [1, 5, '[]'], description: 'Number of distinct alternatives to find, 1–5.', optional: true },
            'maxTier': { type: 'string', description: 'Maximum discovery tier: delicate, clearing, raise, grading, or destructive.', optional: true },
            'search': { type: 'boolean', description: 'Enable horizontal candidate search for grading/destructive tiers.', optional: true, default: false },
            'radius': { type: 'int', description: 'Horizontal search radius, 0–16.', optional: true },
            'strategy': { type: 'string', description: 'Candidate sampling: all, stepped, or bisect.', optional: true },
            'step': { type: 'int', description: 'Stepped sampling interval, 1–16.', optional: true },
            'bisectDepth': { type: 'int', description: 'Bisection sampling depth, 0–3.', optional: true },
            'minSpacing': { type: 'int', description: 'Minimum horizontal distance between options, 2–32.', optional: true },
            'gradingMaxCut': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum cut depth.', optional: true },
            'gradingMaxFill': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum fill depth.', optional: true },
            'gradingMaxReads': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum unique preflight reads.', optional: true },
            'gradingMaxEdits': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum cut/fill edits.', optional: true },
        },
        perform: runAsAction((agent, pack, name, prefix, format, orientation, x, y, z, options, maxTier,
            search = false, radius, strategy, step, bisectDepth, minSpacing,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits) =>
            findSchematicSite(agent, { pack, name, prefix, format, orientation, x, y, z, options, maxTier,
                search, radius, strategy, step, bisectDepth, minSpacing,
                gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits }), false, -1, { returnOnInterrupt: true }),
    },
    {
        name: '!buildSchematic',
        description: 'Build one exact compiled schematic from SCHEMATICS_DIR at the bot position or an explicit finite coordinate triple. Select delicate, raise, clearing, grading, or explicitly authorized destructive mode and north/east/south/west orientation; grading budgets and other placement settings inherit from local configuration unless named here.',
        params: {
            'pack': { type: 'string', description: 'Exact pack directory name shown by listSchematics.', optional: true },
            'name': { type: 'string', description: 'Exact schematic directory name shown by listSchematics.', optional: true },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit) when the catalogue has an ambiguous variant.', optional: true },
            'clearSite': { type: 'boolean', description: 'Authorize clearing the reviewed plant allowlist for this build only; does not prove natural provenance.', optional: true, default: false },
            'mode': { type: 'string', description: 'Optional placement mode: delicate, raise, clearing, grading, or destructive. Destructive explicitly authorizes this build only; clearing remains limited to reviewed vegetation.', optional: true },
            'orientation': { type: 'string', description: 'Optional cardinal orientation: north, east, south, or west.', optional: true },
            'x': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target X; supply x, y, and z together.', optional: true },
            'y': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Y; supply x, y, and z together.', optional: true },
            'z': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Z; supply x, y, and z together.', optional: true },
            'continuationPolicy': { type: 'string', description: 'Optional continuation policy setting for subsequent explicit continuation.', optional: true },
            'radius': { type: 'int', description: 'Clearing search radius, 0–16.', optional: true },
            'threshold': { type: 'int', description: 'Strict clearing mismatch threshold, 1–4097.', optional: true },
            'strategy': { type: 'string', description: 'Clearing search strategy: all, stepped, or bisect.', optional: true },
            'step': { type: 'int', description: 'Clearing sampling step, 1–16.', optional: true },
            'selection': { type: 'string', description: 'Clearing candidate selection policy: first_valid or exhaustive.', optional: true },
            'bisectDepth': { type: 'int', description: 'Clearing bisection depth, 0–3.', optional: true },
            'gradingMaxCut': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum cut depth in blocks; zero disables cutting.', optional: true },
            'gradingMaxFill': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum fill depth in blocks; zero disables filling.', optional: true },
            'gradingMaxReads': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum unique preflight cells to read.', optional: true },
            'gradingMaxEdits': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Grading maximum cut/fill edits.', optional: true },
            'prefix': { type: 'string', description: 'Numeric filename prefix inside the exact pack; used only for a direct build or to confirm the remembered selector.', optional: true },
            'option': { type: 'int', domain: [1, 5, '[]'], description: 'Build one currently remembered site option, without relocation or escalation.', optional: true },
            'search': { type: 'boolean', description: 'Search horizontal candidate origins using the selected preparation policy.', optional: true, default: false },
        },
        perform: runAsAction(async (agent, pack, name, format, clearSite = false, mode, orientation, x, y, z,
            continuationPolicy, radius, threshold, strategy, step, selection, bisectDepth,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, prefix, option, search = false) => {
            let build;
            let selectionSnapshot = null;
            try {
                if (option !== undefined) {
                    if (search) throw new Error('A remembered site selection cannot enable another search; find sites again.');
                    const resolvedSelection = await consumeSchematicSiteOption(agent, option, {
                        pack, name, prefix, format, mode, orientation, x, y, z,
                    });
                    const { candidate, guard, loaded, orientation: rememberedOrientation } = resolvedSelection;
                    if (loaded.sourceFingerprint !== guard.sourceIdentity) {
                        throw new Error('Remembered schematic source changed; find sites again.');
                    }
                    selectionSnapshot = { ...guard.snapshots, sourceIdentity: guard.sourceIdentity,
                        gridOrigin: candidate.origin };
                    pack = loaded.entry.pack;
                    name = loaded.entry.name;
                    format = loaded.entry.format;
                    mode = candidate.recommendedMode;
                    orientation = rememberedOrientation;
                    x = candidate.origin.x;
                    y = candidate.origin.y;
                    z = candidate.origin.z;
                    radius = 0;
                    threshold = undefined;
                    strategy = undefined;
                    step = undefined;
                    selection = undefined;
                    bisectDepth = undefined;
                    prefix = undefined;
                } else if (!pack || (!name && !prefix) || (name && prefix)) {
                    throw new Error('A schematic build requires an exact pack and exactly one of name or numeric prefix.');
                }
                const placementOptions = {
                    mode, continuationPolicy, radius, threshold, strategy, step, selection, bisectDepth,
                    gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits,
                };
                const coordinates = [x, y, z];
                resolveSchematicPlacementOptions(placementOptions);
                build = await prepareSchematicBuild(agent, pack, name, format, clearSite, {
                    placementOptions, orientation, coordinates, remember: true, prefix,
                    gridOrigin: selectionSnapshot?.gridOrigin,
                });
                if (selectionSnapshot && build.sourceFingerprint !== selectionSnapshot.sourceIdentity) {
                    throw new Error('Remembered schematic source changed; find sites again.');
                }
                for (const warning of [...build.catalogWarnings, ...build.readerWarnings]) {
                    skills.log(agent.bot, `Warning [${warning.code}]: ${warning.message}`);
                }
                if (agent.bot.game?.gameMode !== 'creative' && !agent.bot.modes?.isOn?.('cheat')) {
                    skills.log(agent.bot, renderSurvivalMaterialPreview(agent, build));
                }
                const outcome = await executeSchematic(agent.bot, build.schematic, {
                    sourceIdentity: build.sourceIdentity,
                    options: build.options,
                    placementOptions: build.resolvedPlacement,
                    ...(selectionSnapshot ? { selectionSnapshot } : {}),
                    selectedGridOrigin: selectionSnapshot?.gridOrigin,
                    planOptions: { search: search === true, horizontalSearch: search === true,
                        radius: build.resolvedPlacement.radius,
                        strategy: build.resolvedPlacement.strategy, step: build.resolvedPlacement.step,
                        selection: build.resolvedPlacement.selection, bisectDepth: build.resolvedPlacement.bisectDepth },
                    destructiveIntent: !selectionSnapshot && build.resolvedPlacement.mode === 'destructive' &&
                        build.resolvedPlacement.modeSource !== 'default',
                    recovery: build.recovery,
                    clearSite: build.clearSite,
                    onSiteSelected: async ({ origin, mode: selectedMode }) => {
                        if (!build.memoryIdentity) return;
                        if (schematicBuilds.get(agent) !== build) {
                            throw new Error('schematic operation was replaced before its selected site could be remembered');
                        }
                        if (!build.memory.isCurrent(build.memoryIdentity)) return;
                        const saved = await build.memory.update(build.memoryIdentity, {
                            schemaVersion: 1, pack: build.pack, name: build.name, release: build.entry.version,
                            format: build.entry.format, origin, orientation: build.orientation, mode: selectedMode,
                            ...(['destructive', 'grading'].includes(selectedMode) ? { gradingOptions: {
                                gradingMaxCut: build.resolvedPlacement.gradingMaxCut,
                                gradingMaxFill: build.resolvedPlacement.gradingMaxFill,
                                gradingMaxReads: build.resolvedPlacement.gradingMaxReads,
                                gradingMaxEdits: build.resolvedPlacement.gradingMaxEdits,
                            } } : {}),
                        });
                        if (!saved) skills.log(agent.bot, 'Warning [SCHEMATIC_MEMORY_WRITE_FAILED]: selected site could not be remembered; the build may continue, but continuation is unavailable.');
                    },
                    requestClearConsent: ({ identity }) => agent.requestSchematicClearConsent({
                        source: build.requestSource,
                        isCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true &&
                            agent.bot?.world === identity.world && agent.bot?.game?.dimension === identity.dimension &&
                            agent.bot?._client === identity.client && agent.bot?.entity === identity.entity &&
                            agent.bot?.version === identity.version && agent.bot?.registry === identity.registry,
                    }),
                    isClearSiteCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true,
                    requestDestructiveConsent: ({ identity, footprint, occupied }) => agent.requestSchematicConsent({
                        source: build.requestSource,
                        isCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true &&
                            agent.bot?.world === identity.world && agent.bot?.game?.dimension === identity.dimension &&
                            agent.bot?._client === identity.client && agent.bot?.entity === identity.entity &&
                            agent.bot?.version === identity.version && agent.bot?.registry === identity.registry,
                        message: `Destructive schematic rebuild will clear and reconstruct ${occupied} occupied cells inside ` +
                            `${footprint.size.x}x${footprint.size.y}x${footprint.size.z} at ${footprint.origin.x},${footprint.origin.y},${footprint.origin.z}; ` +
                            `authored air remains empty and nothing outside the footprint is authorized. Approve this build only? Reply yes or no within 30 seconds.`,
                    }),
                    isDestructiveConsentCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true,
                    validateDigTool: async ({ bot, block }) => {
                        if (bot.interrupt_code || !block?.diggable) return false;
                        if (bot.game?.gameMode === 'creative') return true;
                        if (typeof bot.tool?.equipForBlock !== 'function') return false;
                        try {
                            await bot.tool.equipForBlock(block, { requireHarvest: true });
                            return !bot.interrupt_code;
                        } catch { return false; }
                    },
                    digObstruction: async ({ bot, block, destructive = false }) => {
                        if (bot.interrupt_code || !block?.diggable) throw new Error('Reviewed obstruction is no longer diggable');
                        if (destructive && bot.game?.gameMode !== 'creative') {
                            if (typeof bot.tool?.equipForBlock !== 'function') throw new Error('A verified harvesting tool is unavailable');
                            await bot.tool.equipForBlock(block, { requireHarvest: true });
                            if (bot.interrupt_code || (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block))) {
                                throw new Error('The required harvesting tool is no longer usable');
                            }
                        }
                        await bot.dig(block, true);
                    },
                    Vec3Class: Vec3,
                    placeCell: placeSchematicCell,
                    settle: settleSchematicCell,
                    stop: () => {
                        agent.bot.stopDigging?.();
                        if (typeof agent.bot.pathfinder?.setGoal === 'function') agent.bot.pathfinder.setGoal(null);
                        else agent.bot.pathfinder?.stop?.();
                    },
                    // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
                    cleanup: async () => {
                        agent.bot.stopDigging?.();
                        if (typeof agent.bot.pathfinder?.setGoal === 'function') agent.bot.pathfinder.setGoal(null);
                        else agent.bot.pathfinder?.stop?.();
                    },
                    isTemporaryInterruption: ({ bot }) => eligibleSchematicInterruption(bot),
                });
                if (outcome.status === 'interrupted') {
                    build.recovery = outcome.recovery;
                    const destructiveSummary = outcome.editSummary
                        ? ` Destructive journal: ${outcome.editSummary.completed} verified edits, ${outcome.editSummary.uncertain} uncertain edits; a repeated request performs fresh preflight${outcome.editSummary.uncertain ? ' and will not assume the uncertain edit succeeded' : ''}.`
                        : '';
                    return `Schematic build paused after ${outcome.completedWork.length} confirmed cells by an eligible temporary safety interruption.${destructiveSummary} Repeat !buildSchematic with the same pack and name to resume after cleanup and fresh validation.`;
                }
                schematicBuilds.delete(agent);
                if (build.memoryIdentity) schematicMemoryIdentities.set(agent, build.memoryIdentity);
                skills.log(agent.bot, `Schematic ${pack}/${name}@${build.version} completed (${outcome.completedWork.length} confirmed cells) at grid minimum ` +
                    `${outcome.origin.x},${outcome.origin.y},${outcome.origin.z} (${outcome.orientation ?? build.orientation}, ${outcome.mode}).`);
            } catch (error) {
                schematicBuilds.delete(agent);
                const message = `Schematic build failed: ${error.message}`;
                skills.log(agent.bot, message);
                return message;
            }
        }, false, -1, { returnOnInterrupt: true })
    },
    {
        name: '!continueSchematic',
        description: 'Explicitly analyze and, when allowed by the configured policy, continue the latest remembered schematic at its saved selected site. Ask policy uses one transient yes/no confirmation; continuation never searches or clears.',
        params: {
            'continuationPolicy': { type: 'string', description: 'Optional policy override: ask, allow, deny, or off.', optional: true },
        },
        perform: runAsAction(async (agent, continuationPolicy) => {
            const report = (message) => { skills.log(agent.bot, message); return message; };
            let selection;
            try {
                const source = agent._schematicCommandSource;
                if (typeof source !== 'string' || source.length === 0 || source === 'system' || source === agent.name || serverProxy.isOtherAgent(source)) {
                    return report('Schematic continuation requires an explicit player-issued request.');
                }
                const memory = operationMemory(agent);
                const policy = resolveSchematicContinuationPolicy({ explicitPolicy: continuationPolicy, config: settings });
                selection = { memory, identity: null, cancelled: false, reason: null };
                let selected = { record: null };
                if (policy !== 'off' && policy !== 'deny') schematicContinuations.set(agent, selection);
                const result = await continueRememberedSchematic({
                    bot: agent.bot,
                    memory,
                    explicitRequest: true,
                    explicitPolicy: continuationPolicy,
                    config: settings,
                    onSelection: (snapshot) => {
                        selected = snapshot;
                        if (!snapshot.record) return;
                        if (snapshot.record.mode === 'destructive' || snapshot.record.mode === 'grading') {
                            throw new Error(`Remembered ${snapshot.record.mode} work cannot be resumed through delicate continuation; issue a fresh !buildSchematic request for full preflight${snapshot.record.mode === 'destructive' ? ' and fresh demolition authorization' : ''}.`);
                        }
                        selection.identity = snapshot.identity;
                        if (selection.cancelled) {
                            if (selection.reason === 'explicit-stop' || selection.reason === 'replacement') {
                                invalidateSchematicMemory(memory, snapshot.identity);
                            }
                        } else if (memory.isCurrent(snapshot.identity)) {
                            schematicMemoryIdentities.set(agent, snapshot.identity);
                        }
                    },
                    isInterrupted: () => selection.cancelled || Boolean(agent.bot?.interrupt_code),
                    requestConfirmation: ({ record, firstMissingIndex, cellCount }) =>
                        agent.requestSchematicContinuationConsent({
                            source: agent._schematicCommandSource,
                            record, firstMissingIndex, cellCount,
                            isCurrent: () => memory.isCurrent(selected.identity) && !agent.bot?.interrupt_code,
                        }),
                    Vec3Class: Vec3,
                    placeCell: placeSchematicCell,
                    validateContinuationSupport,
                    settle: settleSchematicCell,
                    stop: () => agent.bot.stopDigging?.(),
                    cleanup: () => agent.bot.stopDigging?.(),
                });
                if (result.status === 'refused') return report(`Schematic continuation refused by ${result.policy} policy.`);
                if (result.status === 'unavailable') return report('Schematic continuation is unavailable because no valid latest operation is remembered.');
                if (result.status === 'declined') return report('Schematic continuation was declined; no blocks were placed.');
                if (result.status === 'interrupted') return report('Schematic continuation was interrupted. Issue an explicit continue request again after the interruption is resolved.');
                const record = selected.record;
                const selectionText = record ? `${record.pack}/${record.name}@${record.release} (${record.mode}, ${record.orientation})` : 'remembered operation';
                return report(result.status === 'already-complete'
                    ? `Schematic ${selectionText} is already complete; no blocks were placed.`
                    : `Schematic continuation completed for ${selectionText} from the remembered selected site (first missing cell ${result.firstMissingIndex ?? 'none'}).`);
            } catch (error) {
                const message = `Schematic continuation failed: ${error.message}`;
                skills.log(agent.bot, message);
                return message;
            } finally {
                if (schematicContinuations.get(agent) === selection) schematicContinuations.delete(agent);
            }
        }, false, -1, { returnOnInterrupt: true })
    },
    {
        name: '!useOn',
        description: 'Use (right click) the given tool on a target, or on nothing.',
        params: {
            'tool_name': { type: 'string', description: 'Name of the tool to use, or "hand" for no tool.' },
            'target': USED_ON,
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            // the nearest of a type is found by the skill, which knows to take a liquid from its source
            const type = target?.entity_type ?? target?.block_type;
            if (!target || type) return await skills.useToolOn(agent.bot, tool_name, type ?? 'nothing');
            const found = findTarget(agent, target, USED_ON);
            if (!found) return;
            await skills.useToolOn(agent.bot, tool_name, '', found);
        })
    },
];
