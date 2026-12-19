import { performance } from 'node:perf_hooks';
import { captureSchematicAttemptIdentity, assertSchematicAttemptCurrent,
    captureSchematicBlockState, isProtectedSiteObstruction, schematicCellMatches,
    snapshotSchematicPlan } from './site-validation.js';

const MAX_WORLD_READS = 250_000;
const MAX_DURATION_MS = 2_000;
const MAX_RADIUS = 16;
const MAX_THRESHOLD = 4_097;
const MAX_VOLUME = 1_000_000;
const compareOffsets = (left, right) => left.distanceSquared - right.distanceSquared || left.dx - right.dx || left.dz - right.dz;
const planningError = (code, message) => Object.assign(new Error(message), { code });
const defaultYield = () => new Promise((resolve) => setImmediate(resolve));

/** Deterministic circular offsets, ordered nearest-first with stable coordinate ties. */
export function balancedCandidateOffsets({ radius = 4, step = 2 } = {}) {
    if (!Number.isSafeInteger(radius) || radius < 0 || radius > MAX_RADIUS) {
        throw new RangeError(`balanced radius must be an integer from 0 to ${MAX_RADIUS}`);
    }
    if (!Number.isSafeInteger(step) || step < 1 || step > MAX_RADIUS) {
        throw new RangeError(`balanced step must be an integer from 1 to ${MAX_RADIUS}`);
    }
    const offsets = [];
    for (let dx = -radius; dx <= radius; dx++) {
        if (dx % step !== 0) continue;
        for (let dz = -radius; dz <= radius; dz++) {
            if (dz % step !== 0 || dx * dx + dz * dz > radius * radius) continue;
            offsets.push(Object.freeze({ dx, dz, distanceSquared: dx * dx + dz * dz }));
        }
    }
    offsets.sort(compareOffsets);
    return Object.freeze(offsets);
}

function limits(maxWorldReads, maxDurationMs) {
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_WORLD_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('planning budgets may only be reduced from the runtime maximums');
    }
}

/** Read-only, first-valid balanced site search. No block edits are exposed or performed here. */
export async function planBalancedSchematicSite(bot, schematic, {
    Vec3Class, radius = 4, threshold = 9, step = 2, selection = 'first_valid',
    attemptIdentity = null, isInterrupted = () => Boolean(bot?.interrupt_code),
    now = () => performance.now(), yieldControl = defaultYield,
    maxWorldReads = MAX_WORLD_READS, maxDurationMs = MAX_DURATION_MS,
} = {}) {
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_THRESHOLD) {
        throw new RangeError(`balanced threshold must be an integer from 1 to ${MAX_THRESHOLD}`);
    }
    if (!['first_valid', 'best'].includes(selection)) throw new RangeError('balanced selection must be first_valid or best');
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function') {
        throw new TypeError('balanced planning requires read-only block inspection and a vector implementation');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    limits(maxWorldReads, maxDurationMs);
    const plan = snapshotSchematicPlan(schematic);
    if (plan.cells.length > MAX_VOLUME) throw new RangeError('balanced plan volume exceeds runtime maximum');
    const identity = attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const offsets = balancedCandidateOffsets({ radius, step });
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
            throw planningError('SCHEMATIC_SITE_BUDGET', 'Balanced search exceeded its time budget; no site was selected');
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
                throw planningError('SCHEMATIC_SITE_BUDGET', 'Balanced search exceeded its world-read budget; no site was selected');
            }
            const cell = plan.cells[index];
            const position = { x: cell.position.x + offset.dx, y: cell.position.y, z: cell.position.z + offset.dz };
            if (![position.x, position.y, position.z].every(Number.isSafeInteger)) {
                throw planningError('SCHEMATIC_SITE_UNSAFE', 'Balanced candidate coordinates exceed safe integer bounds');
            }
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
                if (isProtectedSiteObstruction(observed)) {
                    firstUnsafe ??= `Protected or unsafe obstruction at ${position.x},${position.y},${position.z}`;
                    rejected = true;
                    break;
                }
                // A partial score can only be pruned if the strict threshold or incumbent is unreachable.
                if (obstructions >= threshold || (incumbent && obstructions >= incumbent.obstructions)) {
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
            if (selection === 'first_valid' || candidate.obstructions === 0) {
                return Object.freeze({ ...candidate, search: Object.freeze({ reads, candidatesVisited,
                    candidatesTotal: offsets.length, strategy: 'stepped', step, selection }) });
            }
        }
        if (candidatesVisited < offsets.length) {
            await yieldControl();
            check();
        }
    }

    if (incumbent) return Object.freeze({ ...incumbent, search: Object.freeze({ reads, candidatesVisited,
        candidatesTotal: offsets.length, strategy: 'stepped', step, selection }) });
    if (firstUnsafe) throw planningError('SCHEMATIC_SITE_UNSAFE', `No threshold-eligible balanced candidate passed site inspection: ${firstUnsafe}`);
    throw planningError('SCHEMATIC_NO_SITE', 'No fully inspected balanced candidate met the strict obstruction threshold');
}

export const balancedPlannerLimits = Object.freeze({ maxWorldReads: MAX_WORLD_READS, maxDurationMs: MAX_DURATION_MS });
