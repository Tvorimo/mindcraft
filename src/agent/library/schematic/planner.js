import { performance } from 'node:perf_hooks';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS } from './placement-options.js';
import { captureSchematicAttemptIdentity, assertSchematicAttemptCurrent,
    captureSchematicBlockState, isSafeClearingSiteMismatch, schematicCellMatches,
    selectedSchematicPosition, snapshotSchematicPlan } from './site-validation.js';

const MAX_WORLD_READS = 250_000;
const MAX_DURATION_MS = 2_000;
const MAX_RADIUS = 16;
const MAX_THRESHOLD = 4_097;
const MAX_VOLUME = 1_000_000;
const compareOffsets = (left, right) => left.distanceSquared - right.distanceSquared || left.dx - right.dx || left.dz - right.dz;
const planningError = (code, message) => Object.assign(new Error(message), { code });
const defaultYield = () => new Promise((resolve) => setImmediate(resolve));

function assertGenerationOptions({ radius, step, strategy, bisectDepth }) {
    if (!Number.isSafeInteger(radius) || radius < 0 || radius > MAX_RADIUS) {
        throw new RangeError(`clearing radius must be an integer from 0 to ${MAX_RADIUS}`);
    }
    if (!Number.isSafeInteger(step) || step < 1 || step > MAX_RADIUS) {
        throw new RangeError(`clearing step must be an integer from 1 to ${MAX_RADIUS}`);
    }
    if (!['all', 'stepped', 'bisect'].includes(strategy)) {
        throw new RangeError('clearing strategy must be all, stepped, or bisect');
    }
    if (!Number.isSafeInteger(bisectDepth) || bisectDepth < 0 || bisectDepth > 3) {
        throw new RangeError('clearing bisect depth must be an integer from 0 to 3');
    }
}

const offset = (dx, dz) => {
    const normalizedX = dx === 0 ? 0 : dx;
    const normalizedZ = dz === 0 ? 0 : dz;
    return Object.freeze({ dx: normalizedX, dz: normalizedZ,
        distanceSquared: normalizedX * normalizedX + normalizedZ * normalizedZ });
};

function allOffsets(radius) {
    const offsets = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            if (dx * dx + dz * dz <= radius * radius) offsets.push(offset(dx, dz));
        }
    }
    offsets.sort(compareOffsets);
    return offsets;
}

function steppedOffsets(radius, step) {
    return allOffsets(radius).filter(({ dx, dz }) => dx % step === 0 && dz % step === 0);
}

function rectangleIntersectsDisk(rectangle, radiusSquared) {
    const nearestX = Math.max(rectangle.minX, Math.min(0, rectangle.maxX));
    const nearestZ = Math.max(rectangle.minZ, Math.min(0, rectangle.maxZ));
    return nearestX * nearestX + nearestZ * nearestZ <= radiusSquared;
}

function rectangleRepresentative(rectangle, radiusSquared) {
    const midpointX2 = rectangle.minX + rectangle.maxX;
    const midpointZ2 = rectangle.minZ + rectangle.maxZ;
    let best = null;
    for (let dx = rectangle.minX; dx <= rectangle.maxX; dx++) {
        for (let dz = rectangle.minZ; dz <= rectangle.maxZ; dz++) {
            const distanceSquared = dx * dx + dz * dz;
            if (distanceSquared > radiusSquared) continue;
            const midpointDistanceSquared = (2 * dx - midpointX2) ** 2 + (2 * dz - midpointZ2) ** 2;
            if (!best || midpointDistanceSquared < best.midpointDistanceSquared ||
                (midpointDistanceSquared === best.midpointDistanceSquared && (dx < best.dx || (dx === best.dx && dz < best.dz)))) {
                best = { dx, dz, distanceSquared, midpointDistanceSquared };
            }
        }
    }
    return best && offset(best.dx, best.dz);
}

function splitRange(min, max, step) {
    if (max - min + 1 <= step) return [[min, max]];
    const midpoint = Math.floor((min + max) / 2);
    return [[min, midpoint], [midpoint + 1, max]];
}

function bisectOffsets(radius, step, bisectDepth) {
    const radiusSquared = radius * radius;
    let level = [{ minX: -radius, maxX: radius, minZ: -radius, maxZ: radius, depth: 0 }];
    const generated = [];
    const seen = new Set();
    while (level.length > 0) {
        const representatives = [];
        const next = [];
        for (const rectangle of level) {
            if (!rectangleIntersectsDisk(rectangle, radiusSquared)) continue;
            const representative = rectangleRepresentative(rectangle, radiusSquared);
            if (representative) representatives.push(representative);

            const spanX = rectangle.maxX - rectangle.minX + 1;
            const spanZ = rectangle.maxZ - rectangle.minZ + 1;
            if (rectangle.depth >= bisectDepth || (spanX <= step && spanZ <= step)) continue;
            const xRanges = splitRange(rectangle.minX, rectangle.maxX, step);
            const zRanges = splitRange(rectangle.minZ, rectangle.maxZ, step);
            for (const [minX, maxX] of xRanges) {
                for (const [minZ, maxZ] of zRanges) {
                    const child = { minX, maxX, minZ, maxZ, depth: rectangle.depth + 1 };
                    if (rectangleIntersectsDisk(child, radiusSquared)) next.push(child);
                }
            }
        }
        representatives.sort(compareOffsets);
        for (const candidate of representatives) {
            const key = `${candidate.dx},${candidate.dz}`;
            if (!seen.has(key)) {
                seen.add(key);
                generated.push(candidate);
            }
        }
        level = next;
    }
    return generated;
}

/** Deterministic circular offsets for the selected strategy, with stable distance/X/Z ties. */
export function clearingCandidateOffsets({
    radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
} = {}) {
    assertGenerationOptions({ radius, step, strategy, bisectDepth });
    if (strategy === 'all') return Object.freeze(allOffsets(radius));
    if (strategy === 'stepped') return Object.freeze(steppedOffsets(radius, step));
    return Object.freeze(bisectOffsets(radius, step, bisectDepth));
}

function limits(maxWorldReads, maxDurationMs) {
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_WORLD_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('planning budgets may only be reduced from the runtime maximums');
    }
}

/** Read-only clearing site search. No block edits are exposed or performed here. */
export async function planClearingSchematicSite(bot, schematic, {
    Vec3Class,
    radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    threshold = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.threshold,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy,
    step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
    selection = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.selection,
    attemptIdentity = null, isInterrupted = () => Boolean(bot?.interrupt_code),
    now = () => performance.now(), yieldControl = defaultYield,
    maxWorldReads = MAX_WORLD_READS, maxDurationMs = MAX_DURATION_MS,
} = {}) {
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_THRESHOLD) {
        throw new RangeError(`clearing threshold must be an integer from 1 to ${MAX_THRESHOLD}`);
    }
    if (!['first_valid', 'exhaustive', 'best'].includes(selection)) {
        throw new RangeError('clearing selection must be first_valid or exhaustive');
    }
    const effectiveSelection = selection === 'best' ? 'exhaustive' : selection;
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function') {
        throw new TypeError('clearing planning requires read-only block inspection and a vector implementation');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    limits(maxWorldReads, maxDurationMs);
    const plan = snapshotSchematicPlan(schematic);
    if (plan.cells.length > MAX_VOLUME) throw new RangeError('clearing plan volume exceeds runtime maximum');
    const identity = attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const offsets = clearingCandidateOffsets({ radius, step, strategy, bisectDepth });
    const started = now();
    if (!Number.isFinite(started)) throw new TypeError('monotonic clock must return a finite number');
    let reads = 0;
    let candidatesVisited = 0;
    let firstUnsafe;
    let incumbent = null;

    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const current = now();
        if (!Number.isFinite(current)) throw new TypeError('monotonic clock must return a finite number');
        if (current - started >= maxDurationMs) {
            throw planningError('SCHEMATIC_SITE_BUDGET', 'Clearing search exceeded its time budget; no site was selected');
        }
    };

    for (const offset of offsets) {
        check();
        candidatesVisited++;
        const snapshots = [];
        let obstructions = 0;
        let rejected = false;

        for (let index = 0; index < plan.cells.length; index++) {
            check();
            if (reads >= maxWorldReads) {
                throw planningError('SCHEMATIC_SITE_BUDGET', 'Clearing search exceeded its world-read budget; no site was selected');
            }
            const cell = plan.cells[index];
            const position = selectedSchematicPosition(cell.position, offset);
            let block;
            reads++;
            try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
            catch { block = null; }
            check();

            let observed;
            try { observed = captureSchematicBlockState(bot, block, position); }
            catch (error) {
                if (error?.code !== 'SCHEMATIC_SITE_UNSAFE') throw error;
                firstUnsafe ??= error.message;
                rejected = true;
                break;
            }
            snapshots.push(observed);
            if (!schematicCellMatches(observed, cell)) {
                obstructions++;
                if (!isSafeClearingSiteMismatch(observed, cell)) {
                    firstUnsafe ??= `Unclassified, protected, or non-clearable obstruction at ${position.x},${position.y},${position.z}`;
                    rejected = true;
                    break;
                }
                // A partial score can only be pruned if the strict threshold or incumbent is unreachable.
                if (obstructions >= threshold || (effectiveSelection === 'exhaustive' && incumbent &&
                    obstructions >= incumbent.obstructions)) {
                    rejected = true;
                    break;
                }
            }
            if ((index + 1) % 128 === 0) {
                await yieldControl();
                check();
            }
        }

        // Partial, rejected or otherwise incomplete evidence is never returned as a site.
        if (!rejected && snapshots.length === plan.cells.length && obstructions < threshold) {
            check();
            const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), complete: true });
            const candidate = { dx: offset.dx, dz: offset.dz, obstructions, complete: true, site };
            if (!incumbent || candidate.obstructions < incumbent.obstructions) incumbent = candidate;
            if (effectiveSelection === 'first_valid' || candidate.obstructions === 0) {
                return Object.freeze({ ...candidate, search: Object.freeze({ reads, candidatesVisited,
                    candidatesTotal: offsets.length, strategy, step, bisectDepth, selection: effectiveSelection }) });
            }
        }
        if (candidatesVisited < offsets.length) {
            await yieldControl();
            check();
        }
    }

    if (incumbent) return Object.freeze({ ...incumbent, search: Object.freeze({ reads, candidatesVisited,
        candidatesTotal: offsets.length, strategy, step, bisectDepth, selection: effectiveSelection }) });
    if (firstUnsafe) throw planningError('SCHEMATIC_SITE_UNSAFE', `No threshold-eligible clearing candidate passed site inspection: ${firstUnsafe}`);
    throw planningError('SCHEMATIC_NO_SITE', 'No fully inspected clearing candidate met the strict obstruction threshold');
}

export const clearingPlannerLimits = Object.freeze({ maxWorldReads: MAX_WORLD_READS, maxDurationMs: MAX_DURATION_MS });
