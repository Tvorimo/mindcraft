import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { captureSchematicAttemptIdentity, captureSchematicBlockState, isSchematicAttemptIdentityCurrent,
    isClearableSiteObstruction, schematicAirNames, schematicCellMatches, assertSchematicAttemptCurrent,
    planDelicateSchematicSite, revalidateBalancedSchematicSite, revalidateDelicateSchematicSite,
    schematicCellSatisfied, selectedSchematicPosition, validateDelicatePlacementSupport,
    isSafeDestructiveSiteCell, isSchematicBotSupportPosition, isUnsafeSchematicPreparationHazard,
    snapshotSchematicPlan, schematicSiteLimits } from './site-validation.js';
import { verifiedSchematicDimensionBounds } from './site-validation.js';
import { planBalancedSchematicSite } from './planner.js';
import { planRaiseSchematicSite, revalidateRaiseCompletedSite, revalidateRaiseEdit,
    revalidateRaiseSchematicSite } from './raise-planner.js';
import { planTerrainGradingSite } from './terrain-grading.js';
import { resolveSchematicPlacementOptions } from './placement-options.js';
import { addCompletedSchematicWork, consumeSchematicRecovery, createSchematicRecovery,
    describeSchematicRecovery, getSchematicRecoveryRecord, invalidateBotSchematicRecoveries,
    invalidateSchematicRecovery, schematicRecoveryError, setSchematicRecoveryEligible,
    snapshotSchematicRecoveryOptions, recordSchematicEdit, completeSchematicEdit } from './recovery.js';

const activeOperations = new WeakMap();

function executionError(code, message) {
    return Object.assign(new Error(message), { code });
}

function updateCandidateSnapshot(candidate, index, snapshot) {
    const snapshots = [...candidate.site.snapshots];
    snapshots[index] = snapshot;
    const site = Object.freeze({ ...candidate.site, snapshots: Object.freeze(snapshots) });
    return Object.freeze({ ...candidate, site });
}

function selectedOrigin(candidate) {
    return selectedSchematicPosition(candidate.site.plan.origin, candidate);
}

async function planDestructiveSite(bot, schematic, { Vec3Class, isInterrupted, now, yieldControl,
    maxWorldReads, maxDurationMs, attemptIdentity }) {
    const plan = snapshotSchematicPlan(schematic);
    const identity = attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const clock = now ?? (() => performance.now());
    const yieldEvents = yieldControl ?? yieldToEvents;
    const readLimit = maxWorldReads ?? schematicSiteLimits.maxWorldReads;
    const durationLimit = maxDurationMs ?? schematicSiteLimits.maxDurationMs;
    const feet = bot.entity?.position;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
        throw executionError('SCHEMATIC_SITE_UNSAFE', 'Cannot protect live bot footing for destructive execution');
    }
    const footingPosition = Object.freeze({ x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) });
    const topReads = plan.size.x * plan.size.z;
    const requiredReads = plan.cells.length + topReads + 1;
    if (!Number.isSafeInteger(readLimit) || readLimit < requiredReads || readLimit > schematicSiteLimits.maxWorldReads ||
        !Number.isFinite(durationLimit) || durationLimit <= 0 || durationLimit > schematicSiteLimits.maxDurationMs) {
        throw executionError('SCHEMATIC_SITE_BUDGET', 'Destructive complete-volume inspection exceeds its bounded world-read or time budget');
    }
    const started = clock();
    let reads = 0;
    const snapshots = [];
    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const current = clock();
        if (!Number.isFinite(current)) throw new TypeError('monotonic clock must return a finite number');
        if (current - started >= durationLimit) {
            throw executionError('SCHEMATIC_SITE_BUDGET', 'Destructive complete-volume inspection exceeded its time budget');
        }
    };
    for (let index = 0; index < plan.cells.length; index++) {
        check();
        if (reads >= readLimit) throw executionError('SCHEMATIC_SITE_BUDGET', 'Destructive complete-volume inspection exceeded its world-read budget');
        const cell = plan.cells[index];
        reads++;
        let block;
        try { block = bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z)); }
        catch { block = null; }
        check();
        snapshots.push(captureSchematicBlockState(bot, block, cell.position));
        if ((index + 1) % 128 === 0 && index + 1 < plan.cells.length) {
            await yieldEvents();
            check();
        }
    }
    for (let z = 0; z < plan.size.z; z++) for (let x = 0; x < plan.size.x; x++) {
        check();
        if (reads >= readLimit) throw executionError('SCHEMATIC_SITE_BUDGET', 'Destructive boundary inspection exceeded its world-read budget');
        const position = { x: plan.origin.x + x, y: plan.origin.y + plan.size.y, z: plan.origin.z + z };
        reads++;
        let block;
        try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
        catch { block = null; }
        const snapshot = captureSchematicBlockState(bot, block, position);
        if (!schematicAirNames.has(snapshot.name)) {
            throw executionError('SCHEMATIC_SITE_UNSAFE', `Destructive rebuild refuses an occupied outside top boundary at ${position.x},${position.y},${position.z}`);
        }
        if (reads % 128 === 0 && (z + 1 < plan.size.z || x + 1 < plan.size.x)) {
            await yieldEvents();
            check();
        }
    }
    check();
    if (reads >= readLimit) throw executionError('SCHEMATIC_SITE_BUDGET', 'Destructive footing inspection exceeded its world-read budget');
    reads++;
    let footingBlock;
    try { footingBlock = bot.blockAt(new Vec3Class(footingPosition.x, footingPosition.y, footingPosition.z)); }
    catch { footingBlock = null; }
    const footing = captureSchematicBlockState(bot, footingBlock, footingPosition);
    if (footing.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(footing)) {
        throw executionError('SCHEMATIC_SITE_UNSAFE', 'Live bot footing is not a verified safe solid support');
    }
    check();
    const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), footing,
        footingPosition, complete: true });
    const occupied = snapshots.filter((snapshot) => !schematicAirNames.has(snapshot.name)).length;
    return Object.freeze({ dx: 0, dz: 0, obstructions: occupied, complete: true, site,
        search: Object.freeze({ reads, candidatesVisited: 1, candidatesTotal: 1, strategy: 'fixed', selection: 'first_valid' }) });
}

function isInsideDestructiveBounds(position, plan) {
    return position.x >= plan.origin.x && position.x < plan.origin.x + plan.size.x &&
        position.y >= plan.origin.y && position.y < plan.origin.y + plan.size.y &&
        position.z >= plan.origin.z && position.z < plan.origin.z + plan.size.z;
}

function sameSnapshot(left, right) {
    const leftKeys = Object.keys(left.properties).sort();
    const rightKeys = Object.keys(right.properties).sort();
    return left.name === right.name && left.stateId === right.stateId && left.attached === right.attached &&
        left.diggable === right.diggable && left.boundingBox === right.boundingBox && left.hardness === right.hardness &&
        JSON.stringify(left.tags) === JSON.stringify(right.tags) &&
        leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] &&
            typeof left.properties[key] === typeof right.properties[key] && left.properties[key] === right.properties[key]);
}

function defaultCleanup(bot) {
    bot.stopDigging?.();
    if (typeof bot.pathfinder?.setGoal === 'function') bot.pathfinder.setGoal(null);
    else bot.pathfinder?.stop?.();
}

function requestStop(operation) {
    try { operation.stop(); } catch (error) { operation.stopErrors.push(error); }
}

function aggregate(primary, cleanup) {
    if (primary !== undefined && cleanup !== undefined) {
        return new AggregateError([primary, cleanup], 'Schematic operation and cleanup both failed');
    }
    return primary ?? cleanup;
}

function validateRecovery(handle, { bot, sourceIdentity, options }) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record || record.bot !== bot || record.invalidated || !record.eligible) {
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery is missing, cancelled, or no longer eligible');
    }
    let suppliedOptions;
    try { suppliedOptions = snapshotSchematicRecoveryOptions(options); }
    catch {
        invalidateSchematicRecovery(handle, 'replacement');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery options are invalid');
    }
    if (record.sourceIdentity !== sourceIdentity || JSON.stringify(record.options) !== JSON.stringify(suppliedOptions)) {
        invalidateSchematicRecovery(handle, 'replacement');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic source or placement options changed; recovery was invalidated');
    }
    if (record.world !== record.identity.world || !isSchematicAttemptIdentityCurrent(bot, record.identity)) {
        invalidateSchematicRecovery(handle, 'world-transition');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery cannot cross a world, dimension, connection, or entity transition');
    }
    return record;
}

/**
 * Execute one transformed plan. The caller supplies the single-cell placement
 * adapter; this module never performs inventory writes or digs obstructions.
 * World edits are restricted to the exact plan cell passed to placeCell.
 */
async function executeSchematicMode(bot, schematic, {
    sourceIdentity = schematic,
    options = {},
    recovery = null,
    clearSite = false,
    requestClearConsent = () => false,
    isClearSiteCurrent = () => true,
    destructiveIntent = false,
    requestDestructiveConsent = () => false,
    isDestructiveConsentCurrent = () => true,
    validateDigTool = null,
    digObstruction = null,
    Vec3Class,
    placeCell,
    settle = async () => {},
    cleanup = defaultCleanup,
    stop = () => {},
    plan = null,
    planOptions = {},
    isInterrupted = () => Boolean(bot?.interrupt_code),
    isTemporaryInterruption = () => false,
    continuationCandidate = null,
    validateContinuationSupport = null,
    onSiteSelected = null,
    now,
    yieldControl,
    maxWorldReads,
    maxDurationMs,
} = {}, mode = 'balanced', includeModeMetadata = false) {
    if (!bot || (typeof bot !== 'object' && typeof bot !== 'function')) throw new TypeError('connected bot required');
    if (typeof Vec3Class !== 'function' || typeof placeCell !== 'function') {
        throw new TypeError('vector implementation and one-cell placement adapter are required');
    }
    if (typeof clearSite !== 'boolean' || typeof requestClearConsent !== 'function' || typeof isClearSiteCurrent !== 'function' ||
        typeof destructiveIntent !== 'boolean' || typeof requestDestructiveConsent !== 'function' ||
        typeof isDestructiveConsentCurrent !== 'function' || (validateDigTool !== null && typeof validateDigTool !== 'function') ||
        (digObstruction !== null && typeof digObstruction !== 'function')) {
        throw new TypeError('site-clear consent callbacks and boolean intent are invalid');
    }
    if (typeof settle !== 'function' || typeof cleanup !== 'function' || typeof stop !== 'function' ||
        (plan !== null && typeof plan !== 'function') ||
        (validateContinuationSupport !== null && typeof validateContinuationSupport !== 'function') ||
        (onSiteSelected !== null && typeof onSiteSelected !== 'function') ||
        typeof isInterrupted !== 'function' || typeof isTemporaryInterruption !== 'function') {
        throw new TypeError('execution lifecycle callbacks must be functions');
    }
    if (activeOperations.has(bot)) {
        const active = activeOperations.get(bot);
        active.cancelled = true;
        active.reason = 'replacement';
        requestStop(active);
        invalidateBotSchematicRecoveries(bot, 'replacement');
        throw executionError('SCHEMATIC_OPERATION_BUSY', 'A schematic operation is already active for this bot; the previous request was cancelled');
    }

    let record;
    if (recovery) {
        record = validateRecovery(recovery, { bot, sourceIdentity, options });
    } else {
        // A new request is a replacement, not an implicit continuation.
        invalidateBotSchematicRecoveries(bot, 'replacement');
    }

    const operation = { bot, stop, stopErrors: [], cancelled: false, reason: null, uncertainEdit: false, cleanupStarted: false };
    activeOperations.set(bot, operation);
    let handle = recovery;
    let candidate = record?.candidate ?? null;
    let identity = record?.identity ?? null;
    let continuationMissing = null;
    let primaryError;
    let outcome;

    const check = () => {
        if (operation.cancelled) throw executionError('SCHEMATIC_CLEAR_CANCELLED', `Schematic operation cancelled: ${operation.reason ?? 'cancelled'}`);
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        if (record?.invalidated) throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery was invalidated');
    };
    const clean = async () => {
        if (operation.cleanupStarted) return;
        operation.cleanupStarted = true;
        requestStop(operation);
        const failures = [];
        try { await cleanup({ bot, recovery: handle, reason: operation.reason ?? outcome?.status ?? primaryError?.code ?? 'finished' }); }
        catch (error) { failures.push(error); }
        failures.unshift(...operation.stopErrors);
        if (failures.length > 1) throw new AggregateError(failures, 'Schematic cleanup failed');
        if (failures.length === 1) throw failures[0];
    };

    try {
        if (recovery && continuationCandidate) {
            throw executionError('SCHEMATIC_CONTINUATION_INVALID', 'A remembered continuation cannot revive a live recovery handle');
        } else if (recovery) {
            // Reuse the retained operation and its exact transformed plan only.
            const origin = selectedOrigin(candidate);
            if (record.candidate !== candidate || record.origin.x !== origin.x ||
                record.origin.y !== origin.y || record.origin.z !== origin.z) {
                throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Retained schematic origin or plan identity changed');
            }
        } else if (continuationCandidate) {
            if (mode !== 'delicate' || continuationCandidate.complete !== true ||
                continuationCandidate.site?.complete !== true || !continuationCandidate.site?.plan ||
                !continuationCandidate.site?.attemptIdentity || continuationCandidate.dx !== 0 || continuationCandidate.dz !== 0) {
                throw executionError('SCHEMATIC_CONTINUATION_INVALID', 'A complete fixed-origin continuation analysis is required');
            }
            candidate = continuationCandidate;
            identity = candidate.site.attemptIdentity;
            check();
            handle = createSchematicRecovery({ bot, sourceIdentity, candidate, identity, options });
            record = getSchematicRecoveryRecord(handle);
        } else {
            identity = captureSchematicAttemptIdentity(bot);
            const selectedPlan = mode === 'raise' ? planRaiseSchematicSite : mode === 'destructive' ? planDestructiveSite :
                mode === 'grading' ? planTerrainGradingSite :
                    plan ?? (mode === 'delicate' ? planDelicateSchematicSite : planBalancedSchematicSite);
            candidate = await selectedPlan(bot, schematic, { ...planOptions, Vec3Class, attemptIdentity: identity,
                isInterrupted, ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
                ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) });
            if (!candidate?.complete || candidate.site?.attemptIdentity !== identity || candidate.site?.complete !== true ||
                ((mode === 'delicate' || mode === 'raise' || mode === 'destructive' || mode === 'grading') && (candidate.dx !== 0 || candidate.dz !== 0)) ||
                (mode === 'raise' && (!Number.isSafeInteger(candidate.dy) || candidate.dy < 0 || candidate.dy > 32))) {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Only a complete candidate at the selected mode origin can be executed');
            }
            handle = createSchematicRecovery({ bot, sourceIdentity, candidate, identity, options });
            record = getSchematicRecoveryRecord(handle);
        }

        if (recovery && (mode === 'destructive' || mode === 'grading')) {
            invalidateSchematicRecovery(handle, 'fresh-preflight-required');
            throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID',
                `${mode === 'grading' ? 'Grading' : 'Destructive'} continuation requires a new full preflight; repeat the build without a recovery handle`);
        }

        check();
        const validationOptions = { Vec3Class, isInterrupted, ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
            ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) };
        const revalidate = mode === 'delicate' ? revalidateDelicateSchematicSite : revalidateBalancedSchematicSite;
        const fresh = mode === 'raise' ? await revalidateRaiseSchematicSite(bot, candidate, validationOptions) :
            (mode === 'destructive' || mode === 'grading') ? Object.freeze({ snapshots: candidate.site.snapshots }) :
                await revalidate(bot, candidate, validationOptions);
        check();
        let authorizedSnapshots = record.siteClearSnapshots;
        if (authorizedSnapshots && authorizedSnapshots.some((snapshot, index) => snapshot &&
            !record.completed.has(index) && !sameSnapshot(fresh.snapshots[index], snapshot))) {
            throw executionError('SCHEMATIC_SITE_CHANGED', 'A reviewed obstruction changed since site-clear confirmation');
        }
        const clearable = [];
        if (continuationCandidate) {
            continuationMissing = [];
            const exact = [];
            for (let index = 0; index < candidate.site.plan.cells.length; index++) {
                const cell = candidate.site.plan.cells[index];
                const observed = fresh.snapshots[index];
                if (schematicCellSatisfied(observed, cell)) {
                    exact.push(index);
                } else if (!schematicAirNames.has(cell.name) && schematicAirNames.has(observed.name)) {
                    continuationMissing.push(index);
                } else {
                    throw executionError('SCHEMATIC_SITE_UNSAFE',
                        `Continuation found a conflicting cell at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
            }
            if (continuationMissing.length && typeof validateContinuationSupport !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Continuation requires a verifier for every missing cell support');
            }
            for (const index of continuationMissing) {
                const cell = candidate.site.plan.cells[index];
                if (await validateContinuationSupport({ bot, cell, candidate, snapshots: fresh.snapshots,
                    identity, phase: 'preflight' }) !== true) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE',
                        `Continuation cannot verify placement support at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
            }
            for (const index of exact) record.completed.add(index);
        }
        for (let index = 0; index < candidate.site.plan.cells.length; index++) {
            const cell = candidate.site.plan.cells[index];
            const existing = fresh.snapshots[index];
            if (mode === 'destructive' || mode === 'grading') continue;
            if (mode === 'raise') {
                if (!schematicCellMatches(existing, cell) && !schematicAirNames.has(existing.name)) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE',
                        `Raise requires air or the exact target state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                continue;
            }
            if (mode === 'delicate') {
                if (!schematicCellSatisfied(existing, cell) &&
                    (schematicAirNames.has(cell.name) || !schematicAirNames.has(existing.name))) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE',
                        `Delicate placement requires air or the exact target state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                continue;
            }
            const placeIntoAir = !schematicAirNames.has(cell.name) && schematicAirNames.has(existing.name);
            if (schematicCellMatches(existing, cell) || placeIntoAir) continue;
            if (isClearableSiteObstruction(existing)) {
                clearable.push(Object.freeze({ index, position: existing.position, name: existing.name }));
                continue;
            }
            {
                throw executionError('SCHEMATIC_SITE_UNSAFE',
                    `Preflight rejected an unavailable, protected, unclassified, or non-allowlisted obstruction at ${existing.position.x},${existing.position.y},${existing.position.z}`);
            }
        }
        if (clearable.length > 0) {
            if (mode !== 'balanced') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Only balanced mode may clear reviewed site obstructions');
            }
            if (digObstruction === null) {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Reviewed site obstructions cannot be cleared by this execution adapter');
            }
            if (authorizedSnapshots && clearable.some(({ index }) => !authorizedSnapshots[index] ||
                !sameSnapshot(fresh.snapshots[index], authorizedSnapshots[index]))) {
                throw executionError('SCHEMATIC_SITE_CHANGED', 'A reviewed obstruction changed since site-clear confirmation');
            }
            let authorized = clearSite || Boolean(authorizedSnapshots);
            if (!authorized) {
                authorized = await requestClearConsent(Object.freeze({ bot, obstructions: Object.freeze(clearable),
                    sourceIdentity, identity }));
            }
            if (authorized !== true || !isClearSiteCurrent()) {
                if (!operation.cancelled) {
                    operation.cancelled = true;
                    operation.reason = 'site-clear-consent-invalidated';
                }
                throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Site-clear confirmation was declined, cancelled, expired, or invalidated');
            }
            check();
            const afterConsent = await revalidateBalancedSchematicSite(bot, candidate, validationOptions);
            check();
            if (afterConsent.snapshots.some((snapshot, index) => !sameSnapshot(snapshot, fresh.snapshots[index]))) {
                throw executionError('SCHEMATIC_SITE_CHANGED', 'The source site changed after site-clear confirmation');
            }
            if (!authorizedSnapshots) {
                const snapshots = Array(candidate.site.plan.cells.length).fill(null);
                for (const { index } of clearable) snapshots[index] = fresh.snapshots[index];
                authorizedSnapshots = record.siteClearSnapshots = Object.freeze(snapshots);
            }
            candidate = Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site, snapshots: afterConsent.snapshots }) });
        } else {
            candidate = Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site, snapshots: fresh.snapshots }) });
        }
        if (mode === 'delicate') {
            await validateDelicatePlacementSupport(bot, candidate, fresh.snapshots, validationOptions);
            check();
        }
        if (onSiteSelected && !recovery && !continuationCandidate) {
            check();
            await onSiteSelected(Object.freeze({ candidate, mode, origin: selectedOrigin(candidate), options: record.options }));
            check();
        }
        let gradingExpected = null;
        let gradingReadExact = null;
        let validateGradingPlacementSupport = null;
        if (mode === 'grading') {
            const grading = candidate.site.grading;
            const plan = candidate.site.plan;
            if (!grading || typeof digObstruction !== 'function' || typeof validateDigTool !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Terrain grading requires its accepted plan and the existing safe dig/tool adapters');
            }
            const keyPosition = (position) => `${position.x},${position.y},${position.z}`;
            gradingExpected = new Map(candidate.site.inspection.map((snapshot) => [keyPosition(snapshot.position), snapshot]));
            const liveFooting = () => {
                const feet = bot.entity?.position;
                if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live bot footing became unverifiable during terrain grading');
                }
                const position = { x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) };
                if (keyPosition(position) !== keyPosition(candidate.site.footingPosition)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Bot moved from its validated grading footing');
                }
                let block;
                try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
                catch { block = null; }
                const snapshot = captureSchematicBlockState(bot, block, position);
                if (!sameSnapshot(snapshot, candidate.site.footing)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live bot footing changed after grading preflight');
                }
            };
            gradingReadExact = (position, phase) => {
                check();
                liveFooting();
                let block;
                try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
                catch { block = null; }
                const snapshot = captureSchematicBlockState(bot, block, position);
                const expected = gradingExpected.get(keyPosition(position));
                if (!expected || !sameSnapshot(snapshot, expected)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Terrain grading ${phase} target or support changed at ${position.x},${position.y},${position.z}`);
                }
                return { block, snapshot };
            };
            validateGradingPlacementSupport = (cell) => {
                let supported = false;
                for (const [dx, dy, dz] of [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]]) {
                    const position = { x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz };
                    const expected = gradingExpected.get(keyPosition(position));
                    if (!expected) throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Grading placement support was not included in preflight at ${keyPosition(position)}`);
                    let block;
                    try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
                    catch { block = null; }
                    const observed = captureSchematicBlockState(bot, block, position);
                    if (!sameSnapshot(observed, expected)) throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Grading placement support changed at ${keyPosition(position)}`);
                    if (observed.boundingBox === 'block') supported = true;
                }
                if (!supported) throw executionError('SCHEMATIC_SITE_CHANGED',
                    `Grading placement has no verified stable adjacent support at ${keyPosition(cell.position)}`);
            };
            const gradeCuts = grading.cuts;
            const gradeFills = grading.fills;
            for (const edit of gradeCuts) {
                const { position } = edit;
                const { block: toolTarget } = gradingReadExact(position, 'cut');
                for (const dependency of edit.dependencies ?? []) {
                    gradingReadExact(dependency, 'gravity dependency');
                }
                if (typeof validateDigTool !== 'function' ||
                    await validateDigTool({ bot, cell: { position }, position, block: toolTarget, sourceIdentity, options: record.options }) !== true) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Grading dig tool became unavailable at ${keyPosition(position)}`);
                }
                for (const dependency of edit.dependencies ?? []) {
                    gradingReadExact(dependency, 'gravity dependency');
                }
                const { block, snapshot } = gradingReadExact(position, 'cut');
                const journalIndex = recordSchematicEdit(handle, { position, kind: 'dig', expectedBefore: snapshot,
                    expectedAfter: Object.freeze({ kind: 'air' }) });
                operation.uncertainEdit = true;
                await digObstruction(Object.freeze({ bot, cell: { position }, position, block, sourceIdentity,
                    options: record.options, recovery: handle, grading: true }));
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Terrain-grading cut was interrupted or the world identity changed');
                }
                let after;
                try { after = captureSchematicBlockState(bot, bot.blockAt(new Vec3Class(position.x, position.y, position.z)), position); }
                catch { after = null; }
                if (!after || !schematicAirNames.has(after.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Terrain-grading cut postcondition was not air at ${keyPosition(position)}`);
                }
                completeSchematicEdit(handle, journalIndex, after);
                gradingExpected.set(keyPosition(position), after);
                const planIndex = plan.cells.findIndex((cell) => keyPosition(cell.position) === keyPosition(position));
                if (planIndex >= 0) candidate = updateCandidateSnapshot(candidate, planIndex, after);
                operation.uncertainEdit = false;
            }
            for (const edit of gradeFills) {
                const { position, cell } = edit;
                const { snapshot: before } = gradingReadExact(position, 'fill');
                const below = { x: position.x, y: position.y - 1, z: position.z };
                gradingReadExact(below, 'fill support');
                const journalIndex = recordSchematicEdit(handle, { position, kind: 'place', expectedBefore: before,
                    expectedAfter: Object.freeze({ kind: 'cell', name: cell.name, stateId: cell.stateId, properties: cell.properties }) });
                operation.uncertainEdit = true;
                await placeCell(Object.freeze({ bot, cell, position, Vec3Class, sourceIdentity,
                    options: record.options, recovery: handle, grading: true }));
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Terrain-grading fill was interrupted or the world identity changed');
                }
                await settle({ bot, cell, position, recovery: handle });
                check();
                let after;
                try { after = captureSchematicBlockState(bot, bot.blockAt(new Vec3Class(position.x, position.y, position.z)), position); }
                catch { after = null; }
                if (!after || after.name !== cell.name || after.stateId !== cell.stateId ||
                    JSON.stringify(after.properties) !== JSON.stringify(cell.properties)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Terrain-grading fill postcondition failed at ${keyPosition(position)}`);
                }
                completeSchematicEdit(handle, journalIndex, after);
                gradingExpected.set(keyPosition(position), after);
                operation.uncertainEdit = false;
            }
            candidate = Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site,
                snapshots: Object.freeze(candidate.site.snapshots) }) });
            record.candidate = candidate;
        }
        if (mode === 'destructive') {
            const plan = candidate.site.plan;
            const expected = [...fresh.snapshots];
            const occupied = [];
            for (let index = 0; index < plan.cells.length; index++) {
                check();
                const cell = plan.cells[index];
                const snapshot = fresh.snapshots[index];
                if (!schematicAirNames.has(snapshot.name)) {
                    if (!isSafeDestructiveSiteCell(snapshot, { bot, position: cell.position })) {
                        throw executionError('SCHEMATIC_SITE_UNSAFE',
                            `Destructive preflight found an unsafe, protected, or bot-support block at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                    if (typeof validateDigTool !== 'function' ||
                        await validateDigTool({ bot, cell, position: cell.position, block: bot.blockAt(new Vec3Class(
                            cell.position.x, cell.position.y, cell.position.z)), sourceIdentity, options: record.options }) !== true) {
                        throw executionError('SCHEMATIC_SITE_UNSAFE',
                            `Required harvesting tool is unavailable for ${snapshot.name} at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                    check();
                    occupied.push(Object.freeze({ cell, snapshot }));
                }
            }
            if (occupied.length > 0 && typeof digObstruction !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Destructive edits require the existing safe dig adapter; no world changes were made');
            }
            let authorized = destructiveIntent === true;
            if (!authorized) {
                authorized = await requestDestructiveConsent(Object.freeze({ bot, sourceIdentity, identity,
                    footprint: Object.freeze({ origin: plan.origin, size: plan.size }), occupied: occupied.length }));
            }
            if (authorized !== true || !isDestructiveConsentCurrent()) {
                operation.cancelled = true;
                operation.reason = 'destructive-consent-invalidated';
                throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Destructive rebuild consent was declined, cancelled, expired, or invalidated');
            }
            check();
            const ordered = [...occupied].sort((left, right) => right.cell.position.y - left.cell.position.y ||
                left.cell.position.z - right.cell.position.z || left.cell.position.x - right.cell.position.x);
            const liveFooting = (position) => {
                const feet = bot.entity?.position;
                if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live bot footing became unverifiable during destructive execution');
                }
                const footingPosition = { x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) };
                if (position.x === footingPosition.x && position.y === footingPosition.y && position.z === footingPosition.z) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Destructive edit would remove the bot support block');
                }
                let block;
                try { block = bot.blockAt(new Vec3Class(footingPosition.x, footingPosition.y, footingPosition.z)); }
                catch { block = null; }
                const snapshot = captureSchematicBlockState(bot, block, footingPosition);
                if (snapshot.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(snapshot)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live bot footing is no longer a verified safe solid support');
                }
                const planned = candidate.site.footingPosition && keyPosition(candidate.site.footingPosition) === keyPosition(footingPosition)
                    ? candidate.site.footing : null;
                if (planned && !sameSnapshot(snapshot, planned)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live bot footing changed after destructive preflight');
                }
                return footingPosition;
            };
            const keyPosition = (position) => `${position.x},${position.y},${position.z}`;
            const readExact = async (cell, expectedSnapshot, phase) => {
                check();
                if (!isInsideDestructiveBounds(cell.position, plan)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Destructive edit escaped its validated schematic bounds');
                }
                await liveFooting(cell.position);
                if (cell.position.y === plan.origin.y + plan.size.y - 1) {
                    const above = { x: cell.position.x, y: plan.origin.y + plan.size.y, z: cell.position.z };
                    let aboveBlock;
                    try { aboveBlock = bot.blockAt(new Vec3Class(above.x, above.y, above.z)); }
                    catch { aboveBlock = null; }
                    const aboveSnapshot = captureSchematicBlockState(bot, aboveBlock, above);
                    if (!schematicAirNames.has(aboveSnapshot.name)) {
                        throw executionError('SCHEMATIC_SITE_CHANGED', 'Occupied outside top boundary could fall or enter the destructive footprint');
                    }
                }
                let block;
                try { block = bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z)); }
                catch { block = null; }
                const snapshot = captureSchematicBlockState(bot, block, cell.position);
                if (!sameSnapshot(snapshot, expectedSnapshot)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Destructive ${phase} target changed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                return { block, snapshot };
            };
            const airAfter = (snapshot) => schematicAirNames.has(snapshot.name);
            for (const { cell } of ordered) {
                const before = expected[cell.index];
                const { block, snapshot } = await readExact(cell, before, 'dig');
                if (!isSafeDestructiveSiteCell(snapshot, { bot, position: cell.position }) ||
                    typeof validateDigTool !== 'function' ||
                    await validateDigTool({ bot, cell, position: cell.position, block, sourceIdentity, options: record.options }) !== true) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive dig safety or tool availability changed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const journalIndex = recordSchematicEdit(handle, { position: cell.position, kind: 'dig', expectedBefore: snapshot,
                    expectedAfter: Object.freeze({ kind: 'air' }) });
                operation.uncertainEdit = true;
                await digObstruction(Object.freeze({ bot, cell, position: cell.position, block, sourceIdentity,
                    options: record.options, recovery: handle, destructive: true }));
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive dig was interrupted or the world identity changed');
                }
                let after;
                try { after = captureSchematicBlockState(bot, bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z)), cell.position); }
                catch { after = null; }
                if (!after || !airAfter(after)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Destructive dig postcondition was not air at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                completeSchematicEdit(handle, journalIndex, after);
                expected[cell.index] = after;
                operation.uncertainEdit = false;
                if (schematicAirNames.has(cell.name)) addCompletedSchematicWork(handle, cell.index);
            }
            for (const cell of plan.cells) {
                if (!schematicAirNames.has(cell.name)) continue;
                const { snapshot } = await readExact(cell, expected[cell.index], 'authored-air verification');
                if (!schematicAirNames.has(snapshot.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Authored air changed before reconstruction at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
            }
            const placementOrder = [...plan.cells].sort((left, right) => left.position.y - right.position.y ||
                left.position.z - right.position.z || left.position.x - right.position.x);
            for (const cell of placementOrder) {
                if (schematicAirNames.has(cell.name)) continue;
                const { snapshot } = await readExact(cell, expected[cell.index], 'placement');
                if (!schematicAirNames.has(snapshot.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive rebuild expected verified air at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const journalIndex = recordSchematicEdit(handle, { position: cell.position, kind: 'place', expectedBefore: snapshot,
                    expectedAfter: Object.freeze({ kind: 'cell', name: cell.name, stateId: cell.stateId, properties: cell.properties }) });
                operation.uncertainEdit = true;
                await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class,
                    sourceIdentity, options: record.options, recovery: handle, destructive: true }));
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive placement was interrupted or the world identity changed');
                }
                await settle({ bot, cell, position: cell.position, recovery: handle });
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive placement could not be confirmed after settling');
                }
                let placedSnapshot;
                try { placedSnapshot = captureSchematicBlockState(bot,
                    bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z)), cell.position); }
                catch { placedSnapshot = null; }
                if (!placedSnapshot || !schematicCellMatches(placedSnapshot, cell) ||
                    placedSnapshot.attached !== '[null,null,null,null]') {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Destructive placement postcondition failed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                completeSchematicEdit(handle, journalIndex, placedSnapshot);
                expected[cell.index] = placedSnapshot;
                candidate = updateCandidateSnapshot(candidate, cell.index, placedSnapshot);
                record.candidate = candidate;
                addCompletedSchematicWork(handle, cell.index);
                operation.uncertainEdit = false;
            }
            for (let index = 0; index < plan.cells.length; index++) {
                const cell = plan.cells[index];
                const observed = expected[index];
                if (schematicAirNames.has(cell.name) ? !schematicAirNames.has(observed.name) : !schematicCellMatches(observed, cell)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive final state is not verified at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
            }
            const journal = describeSchematicRecovery(handle).journal;
            outcome = Object.freeze({ status: 'completed', mode, origin: selectedOrigin(candidate), recovery: null,
                completedWork: Object.freeze([...record.completed].sort((a, b) => a - b)),
                editSummary: Object.freeze({ completed: journal.filter((entry) => entry.outcome === 'completed').length,
                    uncertain: journal.filter((entry) => entry.outcome === 'uncertain').length }) });
            await clean();
            check();
            consumeSchematicRecovery(handle);
            return outcome;
        }
        if (mode === 'raise') {
            for (const cell of candidate.site.foundation) {
                check();
                await revalidateRaiseEdit(bot, candidate, { kind: 'foundation', cell, position: cell.position }, validationOptions);
                check();
                operation.uncertainEdit = true;
                await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class,
                    sourceIdentity, options: record.options, recovery: handle }));
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Raise foundation edit was interrupted or the world identity changed');
                }
                await settle({ bot, cell, position: cell.position, recovery: handle });
                check();
                const placedBlock = bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z));
                const placedSnapshot = captureSchematicBlockState(bot, placedBlock, cell.position);
                if (!schematicCellMatches(placedSnapshot, cell)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Dirt foundation was not confirmed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                operation.uncertainEdit = false;
            }
        }
        record.candidate = candidate;

        // Stable x-fastest plan order already visits lower layers before upper layers.
        for (const plannedCell of candidate.site.plan.cells) {
            const cell = candidate.dx === 0 && candidate.dz === 0 ? plannedCell : Object.freeze({ ...plannedCell,
                position: selectedSchematicPosition(plannedCell.position, candidate) });
            check();
            if (record.completed.has(cell.index)) continue;

            const current = mode === 'raise' || mode === 'grading' ? null : await revalidate(bot, candidate, validationOptions);
            const raiseTarget = mode === 'raise' ? await revalidateRaiseEdit(bot, candidate,
                { kind: 'schematic', cell, position: cell.position }, validationOptions) : null;
            check();
            for (let index = 0; mode !== 'raise' && mode !== 'grading' && index < candidate.site.plan.cells.length; index++) {
                const expected = candidate.site.plan.cells[index];
                const observed = current.snapshots[index];
                const authorizedSnapshot = authorizedSnapshots?.[index];
                if (authorizedSnapshot && !record.completed.has(index) && !sameSnapshot(observed, authorizedSnapshot)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'A reviewed obstruction changed since site-clear confirmation');
                }
                const placeIntoAir = !schematicAirNames.has(expected.name) && schematicAirNames.has(observed.name);
                const satisfied = mode === 'delicate' ? schematicCellSatisfied(observed, expected) : schematicCellMatches(observed, expected);
                if (!satisfied && !placeIntoAir &&
                    !(authorizedSnapshot && sameSnapshot(observed, authorizedSnapshot) && isClearableSiteObstruction(observed))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'The build volume changed; execution stopped without clearing uncertain content');
                }
            }
            if (mode === 'raise' && schematicCellMatches(raiseTarget, cell)) {
                addCompletedSchematicWork(handle, cell.index);
                continue;
            }
            let currentSnapshot = mode === 'raise' ? raiseTarget : mode === 'grading' ?
                gradingReadExact(cell.position, 'schematic placement').snapshot : current.snapshots[cell.index];
            if (mode === 'delicate' ? schematicCellSatisfied(currentSnapshot, cell) :
                mode === 'raise' ? false : schematicCellMatches(currentSnapshot, cell)) {
                addCompletedSchematicWork(handle, cell.index);
                continue;
            }

            if (!schematicAirNames.has(currentSnapshot.name) && !schematicCellMatches(currentSnapshot, cell)) {
                const authorizedSnapshot = authorizedSnapshots?.[cell.index];
                if (!authorizedSnapshot || !sameSnapshot(currentSnapshot, authorizedSnapshot) ||
                    !isClearableSiteObstruction(currentSnapshot) || !isClearSiteCurrent()) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Site-clear authorization or reviewed obstruction became invalid');
                }
                const position = cell.position;
                let obstructionBlock;
                try { obstructionBlock = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
                catch { obstructionBlock = null; }
                check();
                const obstructionSnapshot = captureSchematicBlockState(bot, obstructionBlock, position);
                if (!sameSnapshot(obstructionSnapshot, authorizedSnapshot) || !isClearableSiteObstruction(obstructionSnapshot)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Reviewed obstruction changed immediately before digging');
                }
                check();
                operation.uncertainEdit = true;
                await digObstruction({ bot, cell, position, block: obstructionBlock, sourceIdentity, options, recovery: handle });
                if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Site clearing was cancelled or the world changed during the dig');
                }
                const afterDig = captureSchematicBlockState(bot,
                    bot.blockAt(new Vec3Class(position.x, position.y, position.z)), position);
                if (!schematicAirNames.has(afterDig.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Clearing was not verified as air at ${position.x},${position.y},${position.z}`);
                }
                candidate = updateCandidateSnapshot(candidate, cell.index, afterDig);
                record.candidate = candidate;
                currentSnapshot = afterDig;
                operation.uncertainEdit = false;
            }
            if (schematicAirNames.has(cell.name) && schematicAirNames.has(currentSnapshot.name)) {
                addCompletedSchematicWork(handle, cell.index);
                continue;
            }

            if (continuationCandidate && await validateContinuationSupport({ bot, cell, candidate,
                snapshots: current.snapshots, identity, phase: 'before-place' }) !== true) {
                throw executionError('SCHEMATIC_SITE_CHANGED',
                    `Continuation support changed before placement at ${cell.position.x},${cell.position.y},${cell.position.z}`);
            }
            if (mode === 'delicate') {
                await validateDelicatePlacementSupport(bot, candidate, current.snapshots, { ...validationOptions, cellIndex: cell.index });
                check();
            }
            if (mode === 'grading') validateGradingPlacementSupport(cell);

            operation.uncertainEdit = true;
            await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class,
                sourceIdentity, options: record.options, recovery: handle }));
            if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Schematic edit was cancelled or world identity changed before confirmation');
            }
            await settle({ bot, cell, position: cell.position, recovery: handle });
            if (operation.cancelled || record.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Schematic edit could not be confirmed after settling');
            }
            const placedBlock = bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z));
            const placedSnapshot = captureSchematicBlockState(bot, placedBlock, cell.position);
            if (!schematicCellMatches(placedSnapshot, cell)) {
                throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Placement was not confirmed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
            }
            candidate = updateCandidateSnapshot(candidate, cell.index, placedSnapshot);
            if (mode === 'grading') gradingExpected.set(`${cell.position.x},${cell.position.y},${cell.position.z}`, placedSnapshot);
            record.candidate = candidate;
            addCompletedSchematicWork(handle, cell.index);
            operation.uncertainEdit = false;
        }

        const finalValidation = mode === 'raise' ? revalidateRaiseCompletedSite(bot, candidate, validationOptions) :
            mode === 'grading' ? Object.freeze({ snapshots: candidate.site.snapshots }) :
                await revalidate(bot, candidate, validationOptions);
        check();
        if (finalValidation.snapshots.some((snapshot, index) => !(mode === 'delicate' || mode === 'raise' ?
            schematicCellSatisfied(snapshot, candidate.site.plan.cells[index]) :
            schematicCellMatches(snapshot, candidate.site.plan.cells[index])))) {
            throw executionError('SCHEMATIC_SITE_CHANGED', 'Final build-volume validation found an unexpected state');
        }
        outcome = Object.freeze({ status: continuationCandidate && continuationMissing.length === 0 ? 'already-complete' : 'completed',
            ...(continuationCandidate ? { firstMissingIndex: continuationMissing[0] ?? null } : {}),
            ...(includeModeMetadata ? { mode, origin: selectedOrigin(candidate) } : {}), recovery: null,
            completedWork: Object.freeze([...record.completed].sort((a, b) => a - b)) });
        await clean();
        check();
        consumeSchematicRecovery(handle);
        return outcome;
    } catch (error) {
        primaryError = error;
        if ((mode === 'destructive' || mode === 'grading') && error instanceof Error && record?.journal?.length) {
            const completed = record.journal.filter((entry) => entry.outcome === 'completed').length;
            const uncertain = record.journal.filter((entry) => entry.outcome === 'uncertain').length;
            error.editSummary = Object.freeze({ completed, uncertain });
            const label = mode === 'grading' ? 'terrain-grading edit journal' : 'destructive edit journal';
            if (!String(error.message).includes(label)) {
                error.message = `${error.message} (${label}: ${completed} verified, ${uncertain} uncertain)`;
            }
        }
        const interrupted = mode !== 'raise' && error?.code === 'SCHEMATIC_CLEAR_CANCELLED' && !operation.cancelled &&
            !record?.invalidated && !operation.uncertainEdit && isSchematicAttemptIdentityCurrent(bot, identity);
        if (interrupted) {
            let temporary = false;
            try { temporary = isTemporaryInterruption({ bot, error, recovery: handle, completedWork: record?.completed.size ?? 0 }) === true; }
            catch (classificationError) { primaryError = new AggregateError([error, classificationError], 'Interruption classification failed'); }
            if (temporary && primaryError === error) {
                try {
                    await clean();
                    if (operation.cancelled || record?.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery was invalidated during cleanup');
                    }
                    if (mode === 'destructive' || mode === 'grading') {
                        const journal = describeSchematicRecovery(handle)?.journal ?? [];
                        invalidateSchematicRecovery(handle, 'fresh-preflight-required');
                        outcome = Object.freeze({ status: 'interrupted', mode, origin: selectedOrigin(candidate), recovery: null,
                            completedWork: Object.freeze([...record.completed].sort((a, b) => a - b)),
                            editSummary: Object.freeze({ completed: journal.filter((entry) => entry.outcome === 'completed').length,
                                uncertain: journal.filter((entry) => entry.outcome === 'uncertain').length }) });
                        return outcome;
                    }
                    if (!setSchematicRecoveryEligible(handle, true)) throw new Error('World lifecycle events are not sufficiently observable for safe recovery');
                    outcome = Object.freeze({ status: 'interrupted', ...(includeModeMetadata ? { mode,
                        origin: selectedOrigin(candidate) } : {}), recovery: handle,
                        completedWork: Object.freeze([...record.completed].sort((a, b) => a - b)) });
                    return outcome;
                } catch (cleanupError) {
                    primaryError = aggregate(error, cleanupError);
                }
            }
        }
        if (handle) invalidateSchematicRecovery(handle, operation.cancelled ? operation.reason ?? 'cancelled' : 'failed');
        try { await clean(); } catch (cleanupError) { primaryError = aggregate(primaryError, cleanupError); }
        throw primaryError;
    } finally {
        if (activeOperations.get(bot) === operation) activeOperations.delete(bot);
    }
}

/** Backward-compatible entry point for the existing balanced execution contract. */
export function executeBalancedSchematic(bot, schematic, options = {}) {
    return executeSchematicMode(bot, schematic, options, 'balanced');
}

/** Resolve placement mode before starting any world operation. */
export function executeSchematic(bot, schematic, {
    placementOptions = {}, config, ...executionOptions
} = {}) {
    const resolved = resolveSchematicPlacementOptions(placementOptions, config);
    if (resolved.mode === 'raise') verifiedSchematicDimensionBounds(bot);
    const recoveryOptions = { ...(executionOptions.options ?? {}), placement: resolved };
    if (resolved.mode === 'destructive') {
        return executeSchematicMode(bot, schematic, {
            ...executionOptions,
            options: recoveryOptions,
            clearSite: false,
            destructiveIntent: executionOptions.destructiveIntent ?? resolved.modeSource !== 'default',
            plan: planDestructiveSite,
        }, 'destructive', true);
    }
    if (resolved.mode === 'grading') {
        if (executionOptions.recovery) invalidateSchematicRecovery(executionOptions.recovery, 'fresh-preflight-required');
        return executeSchematicMode(bot, schematic, {
            ...executionOptions,
            recovery: null,
            options: recoveryOptions,
            clearSite: false,
            planOptions: { ...executionOptions.planOptions,
                gradingMaxCut: resolved.gradingMaxCut, gradingMaxFill: resolved.gradingMaxFill,
                gradingMaxReads: resolved.gradingMaxReads, gradingMaxEdits: resolved.gradingMaxEdits,
                validateDigTool: executionOptions.validateDigTool },
        }, 'grading', true);
    }
    if (resolved.mode === 'delicate') {
        return executeSchematicMode(bot, schematic, {
            ...executionOptions,
            options: recoveryOptions,
            clearSite: false,
            digObstruction: null,
            plan: planDelicateSchematicSite,
        }, 'delicate', true);
    }

    if (resolved.mode === 'raise') {
        return executeSchematicMode(bot, schematic, {
            ...executionOptions,
            options: recoveryOptions,
            clearSite: false,
            digObstruction: null,
            plan: planRaiseSchematicSite,
            planOptions: { ...executionOptions.planOptions },
        }, 'raise', true);
    }

    return executeSchematicMode(bot, schematic, {
        ...executionOptions,
        options: recoveryOptions,
        clearSite: resolved.allowsReviewedVegetationClearing,
        planOptions: { ...executionOptions.planOptions, radius: resolved.radius, threshold: resolved.threshold,
            strategy: resolved.strategy, step: resolved.step, selection: resolved.selection, bisectDepth: resolved.bisectDepth },
    }, 'balanced', true);
}

/** Execute only the cells proven missing by a complete fixed-site continuation analysis. */
export function executeSchematicContinuation(bot, candidate, options = {}) {
    if (!candidate?.site?.plan) {
        return Promise.reject(executionError('SCHEMATIC_CONTINUATION_INVALID', 'A complete continuation analysis is required'));
    }
    return executeSchematicMode(bot, candidate.site.plan, {
        ...options,
        continuationCandidate: candidate,
        recovery: null,
        clearSite: false,
        digObstruction: null,
    }, 'delicate', true).then((result) => {
        if (result.status !== 'interrupted' || !result.recovery) return result;
        // A later explicit continue must re-analyze the world; never expose/revive a live handle.
        invalidateSchematicRecovery(result.recovery, 'continuation-interrupted');
        return Object.freeze({ ...result, recovery: null });
    });
}

/** Explicitly cancel an active or pending operation; cancellation is never resumable. */
export function cancelSchematicExecution(bot, recovery = null, reason = 'explicit-stop') {
    const operation = activeOperations.get(bot);
    if (operation) {
        operation.cancelled = true;
        operation.reason = reason;
        requestStop(operation);
    }
    if (recovery) invalidateSchematicRecovery(recovery, reason);
    else invalidateBotSchematicRecoveries(bot, reason);
    return Boolean(operation || recovery || describeSchematicRecovery(recovery));
}

export { describeSchematicRecovery } from './recovery.js';
