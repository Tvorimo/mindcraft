import { captureSchematicAttemptIdentity, captureSchematicBlockState, isSchematicAttemptIdentityCurrent,
    isClearableSiteObstruction, schematicAirNames, schematicCellMatches, assertSchematicAttemptCurrent,
    planDelicateSchematicSite, revalidateBalancedSchematicSite, revalidateDelicateSchematicSite,
    schematicCellSatisfied, selectedSchematicPosition, validateDelicatePlacementSupport } from './site-validation.js';
import { verifiedSchematicDimensionBounds } from './site-validation.js';
import { planBalancedSchematicSite } from './planner.js';
import { planRaiseSchematicSite, revalidateRaiseCompletedSite, revalidateRaiseEdit,
    revalidateRaiseSchematicSite } from './raise-planner.js';
import { resolveSchematicPlacementOptions } from './placement-options.js';
import { addCompletedSchematicWork, consumeSchematicRecovery, createSchematicRecovery,
    describeSchematicRecovery, getSchematicRecoveryRecord, invalidateBotSchematicRecoveries,
    invalidateSchematicRecovery, schematicRecoveryError, setSchematicRecoveryEligible,
    snapshotSchematicRecoveryOptions } from './recovery.js';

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
            const selectedPlan = mode === 'raise' ? planRaiseSchematicSite :
                plan ?? (mode === 'delicate' ? planDelicateSchematicSite : planBalancedSchematicSite);
            candidate = await selectedPlan(bot, schematic, { ...planOptions, Vec3Class, attemptIdentity: identity,
                isInterrupted, ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
                ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) });
            if (!candidate?.complete || candidate.site?.attemptIdentity !== identity || candidate.site?.complete !== true ||
                ((mode === 'delicate' || mode === 'raise') && (candidate.dx !== 0 || candidate.dz !== 0)) ||
                (mode === 'raise' && (!Number.isSafeInteger(candidate.dy) || candidate.dy < 0 || candidate.dy > 32))) {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Only a complete candidate at the selected mode origin can be executed');
            }
            handle = createSchematicRecovery({ bot, sourceIdentity, candidate, identity, options });
            record = getSchematicRecoveryRecord(handle);
        }

        check();
        const validationOptions = { Vec3Class, isInterrupted, ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
            ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) };
        const revalidate = mode === 'delicate' ? revalidateDelicateSchematicSite : revalidateBalancedSchematicSite;
        const fresh = mode === 'raise' ? await revalidateRaiseSchematicSite(bot, candidate, validationOptions) :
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

            const current = mode === 'raise' ? null : await revalidate(bot, candidate, validationOptions);
            const raiseTarget = mode === 'raise' ? await revalidateRaiseEdit(bot, candidate,
                { kind: 'schematic', cell, position: cell.position }, validationOptions) : null;
            check();
            for (let index = 0; mode !== 'raise' && index < candidate.site.plan.cells.length; index++) {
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
            if (mode === 'delicate' ? schematicCellSatisfied(current.snapshots[cell.index], cell) :
                mode === 'raise' ? false :
                schematicCellMatches(current.snapshots[cell.index], cell)) {
                addCompletedSchematicWork(handle, cell.index);
                continue;
            }

            let currentSnapshot = mode === 'raise' ? raiseTarget : current.snapshots[cell.index];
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
            record.candidate = candidate;
            addCompletedSchematicWork(handle, cell.index);
            operation.uncertainEdit = false;
        }

        const finalValidation = mode === 'raise' ? revalidateRaiseCompletedSite(bot, candidate, validationOptions) :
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
    if (resolved.mode === 'destructive') {
        throw executionError('SCHEMATIC_DESTRUCTIVE_NOT_ENABLED',
            'Destructive schematic execution is not enabled yet; no build, clearing, or world inspection was started.');
    }
    if (resolved.mode === 'grading') {
        throw executionError('SCHEMATIC_GRADING_NOT_ENABLED',
            'Terrain-grading execution is not enabled yet; no build, grading, or world inspection was started.');
    }
    if (resolved.mode === 'raise') verifiedSchematicDimensionBounds(bot);
    const recoveryOptions = { ...(executionOptions.options ?? {}), placement: resolved };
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
